import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectSystemMetric, SystemMetricHistory } from "../src/system-metrics";

describe("system metrics", () => {
  test("collects load, temperature, memory, and GPU data without inventing sensors", async () => {
    const metric = await collectSystemMetric({
      now: () => 123,
      cpuLoad: async () => 12.34,
      memory: () => ({ total: 1000, free: 250 }),
      hwmon: async () => new Map([
        ["coretemp", [70]],
        ["spd5118", [44, 46]],
      ]),
      gpu: async () => ({ utilization: 81.2, temperature: 67 }),
    });
    expect(metric).toEqual({
      capturedAtMs: 123,
      cpuLoadPct: 12.3,
      cpuTempC: 70,
      ramUsedPct: 75,
      ramTempC: 46,
      gpuUtilPct: 81.2,
      gpuTempC: 67,
    });
  });

  test("keeps a bounded 24-hour history and coalesces concurrent probes", async () => {
    let calls = 0;
    let now = 25 * 60 * 60_000;
    const history = new SystemMetricHistory(async () => {
      calls++;
      await Promise.resolve();
      return { capturedAtMs: now, cpuLoadPct: 1, cpuTempC: null, ramUsedPct: 2,
        ramTempC: null, gpuUtilPct: null, gpuTempC: null };
    }, () => now);
    const [first, same] = await Promise.all([history.sample(), history.sample()]);
    expect(first).toBe(same);
    expect(calls).toBe(1);
    now += 25 * 60 * 60_000;
    await history.sample();
    expect((await history.since(0)).every((sample) => sample.capturedAtMs >= now - 24 * 60 * 60_000)).toBe(true);
  });
});

describe("sleeping NVIDIA GPUs", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const A = "0000:01:00.0";
  const B = "0000:41:00.0";
  const status = (address: string, value: string) =>
    ({ [`bus/pci/drivers/nvidia/${address}/power/runtime_status`]: `${value}\n` });
  const integrated = {
    "class/drm/card2/device/gpu_busy_percent": "37\n",
    "class/hwmon/hwmon4/name": "amdgpu\n",
    "class/hwmon/hwmon4/temp1_input": "51000\n",
  };

  /** One sample over a fake sysfs, with the nvidia-smi calls it made. */
  async function sample(files: Record<string, string>, options: { os?: NodeJS.Platform; smi?: string | null; busy?: number[] } = {}) {
    const sysfs = mkdtempSync(join(tmpdir(), "burn-sysfs-"));
    roots.push(sysfs);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(sysfs, path)), { recursive: true });
      writeFileSync(join(sysfs, path), content);
    }
    const calls: string[][] = [];
    const busy = [...(options.busy ?? [])];
    const metric = await collectSystemMetric({
      cpuLoad: async () => 1,
      platform: options.os ?? "linux",
      sysfs,
      gpuReadPause: async () => {
        const next = busy.shift();
        if (next !== undefined) writeFileSync(join(sysfs, "class/drm/card2/device/gpu_busy_percent"), `${next}\n`);
      },
      nvidiaSmi: async (args) => {
        calls.push(args);
        if (options.smi === null) throw new Error("nvidia-smi failed");
        return options.smi ?? "12, 70\n";
      },
    });
    return { calls, gpu: [metric.gpuUtilPct, metric.gpuTempC] };
  }
  const QUERY = ["--query-gpu=utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"];

  test.each(["suspended", "suspending"])("a %s GPU is reported idle without running nvidia-smi", async (value) => {
    expect(await sample(status(A, value))).toEqual({ calls: [], gpu: [0, null] });
    expect(await sample({ ...status(A, value), ...status(B, "suspended") })).toEqual({ calls: [], gpu: [0, null] });
  });

  test("the integrated GPU's own load and temperature show while the discrete one sleeps", async () => {
    expect(await sample({ ...status(A, "suspended"), ...integrated })).toEqual({ calls: [], gpu: [37, 51] });
    expect(await sample({ ...status(A, "active"), ...integrated })).toEqual({ calls: [QUERY], gpu: [12, 70] });
  });

  test("a momentary spike of the integrated GPU is averaged out", async () => {
    const files = { ...status(A, "suspended"), ...integrated, "class/drm/card2/device/gpu_busy_percent": "100\n" };
    expect((await sample(files, { busy: [0, 0, 0, 0, 0, 0, 0, 0, 0] })).gpu).toEqual([10, 51]);
  });

  test.each(["active", "resuming", "unsupported", "error", ""])("status '%s' is queried exactly as before", async (value) => {
    expect(await sample(status(A, value))).toEqual({ calls: [QUERY], gpu: [12, 70] });
  });

  test("a missing status file is queried exactly as before", async () => {
    expect(await sample({ [`bus/pci/drivers/nvidia/${A}/class`]: "0x030000\n" })).toEqual({ calls: [QUERY], gpu: [12, 70] });
  });

  test("only the awake GPUs are queried when others sleep", async () => {
    const mixed = { ...status(A, "suspended"), ...status(B, "active"), ...integrated };
    expect(await sample(mixed)).toEqual({ calls: [["-i", B, ...QUERY]], gpu: [12, 70] });
    const unknown = { ...status(A, "suspended"), [`bus/pci/drivers/nvidia/${B}/class`]: "0x030000\n" };
    expect((await sample(unknown)).calls).toEqual([["-i", B, ...QUERY]]);
    // A failed query is not a sleeping GPU: fall back to sysfs as before.
    expect((await sample(mixed, { smi: null })).gpu).toEqual([37, 51]);
  });

  test("machines without the NVIDIA PCI driver still try nvidia-smi", async () => {
    expect(await sample(integrated, { smi: null })).toEqual({ calls: [QUERY], gpu: [37, 51] });
    expect(await sample({})).toEqual({ calls: [QUERY], gpu: [12, 70] });
    // Driver loaded with nothing bound to it (control files only).
    expect((await sample({ "bus/pci/drivers/nvidia/bind": "" })).calls).toEqual([QUERY]);
  });

  test.each(["win32", "darwin"] as const)("%s never consults sysfs", async (os) => {
    expect(await sample({ ...status(A, "suspended"), ...integrated }, { os })).toEqual({ calls: [QUERY], gpu: [12, 70] });
  });
});
