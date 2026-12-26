import type { MachineMetricInput } from "@burn/sync-api";
import { cpus, freemem, platform, totalmem } from "node:os";
import { readdir, readFile, realpath } from "node:fs/promises";
import { spawnRunner } from "./tokscale.js";

const HOUR_MS = 60 * 60_000;

interface CpuTick {
  idle: number;
  total: number;
}

function cpuTick(): CpuTick {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0);
  }
  return { idle, total };
}

async function cpuLoadPct(waitMs = 120): Promise<number> {
  const before = cpuTick();
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  const after = cpuTick();
  const elapsed = after.total - before.total;
  return elapsed <= 0 ? 0 : Math.min(100, Math.max(0, (1 - (after.idle - before.idle) / elapsed) * 100));
}

async function text(path: string): Promise<string | null> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return null;
  }
}

async function linuxHwmonTemperatures(sysfs: string): Promise<Map<string, number[]>> {
  const found = new Map<string, number[]>();
  let entries;
  try {
    entries = await readdir(`${sysfs}/class/hwmon`, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const link = `${sysfs}/class/hwmon/${entry.name}`;
    let root = link;
    try {
      root = await realpath(link);
    } catch {
      // Reading through the symlink still works on ordinary sysfs mounts.
    }
    const name = (await text(`${root}/name`))?.toLowerCase() ?? "unknown";
    let sensors;
    try {
      sensors = await readdir(root);
    } catch {
      continue;
    }
    for (const file of sensors.filter((value) => /^temp\d+_input$/.test(value))) {
      const reading = await text(`${root}/${file}`);
      if (reading === null || reading === "") continue;
      const raw = Number(reading);
      const value = raw / 1000;
      if (!Number.isFinite(value) || value < -50 || value > 200) continue;
      const values = found.get(name) ?? [];
      values.push(value);
      found.set(name, values);
    }
  }
  return found;
}

function hottest(map: Map<string, number[]>, names: RegExp): number | null {
  const values = [...map.entries()].flatMap(([name, readings]) => names.test(name) ? readings : []);
  return values.length === 0 ? null : Math.max(...values);
}

interface GpuReading {
  utilization: number;
  temperature: number | null;
  /** Every discrete GPU is powered down, so another GPU is driving the machine. */
  asleep?: boolean;
}

/** PCI addresses of the GPUs bound to the NVIDIA driver, split by whether they
 * are powered down. Reading these files never wakes a device. Only GPUs known
 * to be asleep count as such: an unreadable or unsupported status is awake. */
async function linuxNvidiaPower(sysfs: string): Promise<{ awake: string[]; asleep: string[] }> {
  const driver = `${sysfs}/bus/pci/drivers/nvidia`;
  const found = { awake: [] as string[], asleep: [] as string[] };
  let entries: string[];
  try {
    entries = await readdir(driver);
  } catch {
    return found;
  }
  await Promise.all(entries.filter((name) => /^[0-9a-f]+:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/i.test(name)).map(async (address) => {
    // A suspending GPU is already idle; querying it would only power it back up.
    const status = await text(`${driver}/${address}/power/runtime_status`);
    (status === "suspended" || status === "suspending" ? found.asleep : found.awake).push(address);
  }));
  return found;
}

function nvidiaSmi(args: string[]): Promise<string> {
  const command = platform() === "win32" ? "nvidia-smi.exe" : "nvidia-smi";
  return spawnRunner({ command, prefix: [] }, args, 2_000).then(({ stdout }) => stdout);
}

/** nvidia-smi powers up a sleeping GPU, which costs far more than the reading
 * and keeps a laptop's discrete GPU awake, so sleeping ones are left alone.
 * Without a visible NVIDIA PCI driver it still runs: absence there does not
 * prove absence (WSL, containers and Tegra boards have no such entry). */
async function nvidiaGpu(sysfs: string | null, smi: (args: string[]) => Promise<string>): Promise<GpuReading | null> {
  const { awake, asleep } = sysfs === null ? { awake: [], asleep: [] } : await linuxNvidiaPower(sysfs);
  if (asleep.length > 0 && awake.length === 0) return { utilization: 0, temperature: null, asleep: true };
  try {
    const stdout = await smi([
      ...(asleep.length > 0 ? ["-i", awake.sort().join(",")] : []),
      "--query-gpu=utilization.gpu,temperature.gpu",
      "--format=csv,noheader,nounits",
    ]);
    const rows = stdout.trim().split(/\r?\n/).map((row) => row.split(",").map((part) => Number(part.trim())));
    const valid = rows.filter((row) => Number.isFinite(row[0]));
    if (valid.length === 0) return null;
    return {
      utilization: Math.max(...valid.map((row) => Math.min(100, Math.max(0, row[0]!)))),
      temperature: valid.some((row) => Number.isFinite(row[1]))
        ? Math.max(...valid.flatMap((row) => Number.isFinite(row[1]) ? [row[1]!] : []))
        : null,
    };
  } catch {
    return null;
  }
}

// Together about as long as the CPU reading takes, so a sample is no slower.
const GPU_READS = 24;
const GPU_READ_GAP_MS = 5;

/** The kernel's figure is one instant, not an average: an idle integrated GPU
 * reads anything from 0 to 100. Average several reads per card. */
async function linuxGpuBusy(sysfs: string, pause: () => Promise<void>): Promise<number | null> {
  let cards;
  try {
    cards = await readdir(`${sysfs}/class/drm`, { withFileTypes: true });
  } catch {
    return null;
  }
  const names = cards.filter((entry) => /^card\d+$/.test(entry.name)).map((entry) => entry.name);
  const reads = new Map<string, number[]>();
  for (let round = 0; round < GPU_READS; round++) {
    if (round > 0) await pause();
    for (const name of names) {
      const reading = await text(`${sysfs}/class/drm/${name}/device/gpu_busy_percent`);
      if (reading === null || reading === "") continue;
      const value = Number(reading);
      if (Number.isFinite(value) && value >= 0 && value <= 100) reads.set(name, [...(reads.get(name) ?? []), value]);
    }
    // No card reports a load here, so there is nothing to wait for.
    if (reads.size === 0) return null;
  }
  const averages = [...reads.values()].map((values) => values.reduce((sum, value) => sum + value, 0) / values.length);
  return Number(Math.max(...averages).toFixed(1));
}

export interface SystemMetricDeps {
  now?: () => number;
  cpuLoad?: () => Promise<number>;
  memory?: () => { total: number; free: number };
  hwmon?: () => Promise<Map<string, number[]>>;
  gpu?: () => Promise<GpuReading | null>;
  platform?: NodeJS.Platform;
  /** Mount point of sysfs, for tests. */
  sysfs?: string;
  nvidiaSmi?: (args: string[]) => Promise<string>;
  /** Wait between GPU load reads, for tests. */
  gpuReadPause?: () => Promise<void>;
}

/** Best-effort sensors: unsupported temperatures stay null; values are never invented. */
export async function collectSystemMetric(deps: SystemMetricDeps = {}): Promise<MachineMetricInput> {
  const sysfs = (deps.platform ?? platform()) === "linux" ? deps.sysfs ?? "/sys" : null;
  const memory = (deps.memory ?? (() => ({ total: totalmem(), free: freemem() })))();
  const [load, sensors, discreteGpu, sysfsGpuBusy] = await Promise.all([
    (deps.cpuLoad ?? cpuLoadPct)(),
    sysfs === null ? new Map<string, number[]>() : deps.hwmon?.() ?? linuxHwmonTemperatures(sysfs),
    deps.gpu?.() ?? nvidiaGpu(sysfs, deps.nvidiaSmi ?? nvidiaSmi),
    sysfs === null ? null : linuxGpuBusy(sysfs, deps.gpuReadPause ?? (() => new Promise((resolve) => setTimeout(resolve, GPU_READ_GAP_MS)))),
  ]);
  const ramUsed = memory.total <= 0 ? 0 : ((memory.total - memory.free) / memory.total) * 100;
  const sysfsGpuTemp = hottest(sensors, /amdgpu|nouveau|i915/);
  return {
    capturedAtMs: (deps.now ?? Date.now)(),
    cpuLoadPct: Number(load.toFixed(1)),
    cpuTempC: hottest(sensors, /coretemp|k10temp|zenpower|cpu_thermal|acpitz/),
    ramUsedPct: Number(Math.min(100, Math.max(0, ramUsed)).toFixed(1)),
    ramTempC: hottest(sensors, /spd5118|jc42|dimm|dram|memory/),
    // While the discrete GPU sleeps, the integrated one does all the work: show
    // its load beside its temperature, not a 0% that hides it.
    gpuUtilPct: discreteGpu === null || (discreteGpu.asleep && sysfsGpuBusy !== null)
      ? sysfsGpuBusy
      : Number(discreteGpu.utilization.toFixed(1)),
    gpuTempC: discreteGpu?.temperature ?? sysfsGpuTemp,
  };
}

/** Process-local trailing history for /live/metrics; the phone persists samples in its mirror. */
export class SystemMetricHistory {
  private samples: MachineMetricInput[] = [];
  private active: Promise<MachineMetricInput> | null = null;

  constructor(
    private readonly collect: () => Promise<MachineMetricInput> = collectSystemMetric,
    private readonly now: () => number = Date.now,
  ) {}

  sample(): Promise<MachineMetricInput> {
    if (this.active !== null) return this.active;
    const pending = this.collect().then((sample) => {
      this.samples.push(sample);
      // Readings stamped after "now" were taken before the clock was set
      // back; they would stay the newest sample for as long as the skew.
      this.samples = this.samples.filter(
        (item) => item.capturedAtMs >= this.now() - 24 * HOUR_MS && item.capturedAtMs <= this.now(),
      );
      return sample;
    });
    this.active = pending;
    void pending.finally(() => {
      if (this.active === pending) this.active = null;
    }).catch(() => {});
    return pending;
  }

  /** The resident sampler runs every 30 seconds, so a request only waits for
   * a reading of its own when the newest one is older than that cadence. */
  async since(sinceMs: number): Promise<MachineMetricInput[]> {
    const newest = this.samples.at(-1)?.capturedAtMs;
    const age = newest === undefined ? Infinity : this.now() - newest;
    if (age < 0 || age > 35_000) await this.sample();
    const now = this.now();
    return this.samples.filter((sample) => sample.capturedAtMs >= sinceMs && sample.capturedAtMs <= now);
  }
}
