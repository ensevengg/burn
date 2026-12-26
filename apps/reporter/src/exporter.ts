/**
 * burn-events runner (D2 seam): resolves the exporter binary, runs it, and
 * hands the raw JSONL to events.ts for validation. Resolution order:
 * BURN_EVENTS_BIN env → PATH probe (`burn-events` / `burn-events.exe`).
 *
 * The exporter embeds tokscale-core (its crate version tracks the tokscale
 * pin, enforced by a drift-guard test), so a version mismatch means the
 * records were produced by a different parser than the pinned CLI — rejected
 * loudly rather than served with mixed parser provenance.
 */
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { configDir } from "./config.js";
import { spawnRunner, spawnRunnerChunks, TokscaleError, type Runner } from "./tokscale.js";

export class ExporterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExporterError";
  }
}

let cachedExporter: { override: string | undefined; runner: Runner } | null = null;
let exporterVersionProbe: Promise<string | null> | null = null;
let capabilitiesProbe: Promise<ExporterCapabilities | null> | null = null;

export interface ExporterCapabilities {
  protocol: number;
  tokscaleVersion: string;
  capabilities: string[];
}

export function parseExporterCapabilities(stdout: string): ExporterCapabilities | null {
  try {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    if (typeof value["protocol"] !== "number" || typeof value["tokscale_version"] !== "string" || !Array.isArray(value["capabilities"]) || !value["capabilities"].every((item) => typeof item === "string")) return null;
    return { protocol: value["protocol"], tokscaleVersion: value["tokscale_version"], capabilities: value["capabilities"] as string[] };
  } catch {
    return null;
  }
}

export function assertExporterCapabilities(value: ExporterCapabilities | null, pin: string): void {
  if (value === null || value.tokscaleVersion !== pin || !value.capabilities.includes("fingerprint-v1")) {
    throw new ExporterError(`burn-events ${pin} is missing the fingerprint-v1 capability — rebuild it: cargo install --path crates/burn-events`);
  }
}

/** Runs the binary each time (only concurrent callers share a probe): the
 * snapshot store rechecks every five minutes precisely to notice an exporter
 * rebuilt under a running daemon. */
export function exporterCapabilities(): Promise<ExporterCapabilities | null> {
  if (capabilitiesProbe !== null) return capabilitiesProbe;
  const pending = (async () => {
    try {
      const runner = await resolveExporter();
      const { stdout } = await spawnRunner(runner, ["--capabilities"], 60_000);
      return parseExporterCapabilities(stdout);
    } catch {
      return null;
    }
  })();
  capabilitiesProbe = pending;
  void pending.finally(() => { if (capabilitiesProbe === pending) capabilitiesProbe = null; });
  return pending;
}

export async function resolveExporter(): Promise<Runner> {
  const override = process.env["BURN_EVENTS_BIN"];
  if (cachedExporter !== null && cachedExporter.override === override) return cachedExporter.runner;
  const candidates: Runner[] = [];
  if (override) candidates.push({ command: override, prefix: [] });
  // A downloaded release sits next to burn-report (or in burn's config
  // directory); neither needs a PATH entry or an environment variable.
  const binary = platform() === "win32" ? "burn-events.exe" : "burn-events";
  for (const directory of [dirname(process.execPath), join(configDir(), "bin")])
    candidates.push({ command: join(directory, binary), prefix: [] });
  candidates.push({ command: "burn-events", prefix: [] });
  if (platform() === "win32") candidates.push({ command: "burn-events.exe", prefix: [] });

  for (const candidate of candidates) {
    try {
      await spawnRunner(candidate, ["--version"], 60_000);
      cachedExporter = { override, runner: candidate };
      return candidate;
    } catch {
      /* probe the next location */
    }
  }
  const tried = override ? `${override}, burn-events` : "next to burn-report, in burn's config directory and on PATH";
  throw new ExporterError(
    `burn-events exporter not found (tried ${tried}). ` +
      `Put the release binary next to burn-report, or build it: cargo install --path crates/burn-events ` +
      `(BURN_EVENTS_BIN points at any other location).`,
  );
}

/** Semver from `burn-events --version` ("burn-events 4.15.1"), or null.
 * Never cached across calls, for the same reason as the capabilities probe. */
export function exporterVersion(): Promise<string | null> {
  if (exporterVersionProbe !== null) return exporterVersionProbe;
  const pending = (async () => {
    try {
      const runner = await resolveExporter();
      const { stdout } = await spawnRunner(runner, ["--version"], 60_000);
      return /^burn-events\s+(\S+)/m.exec(stdout)?.[1] ?? null;
    } catch {
      return null;
    }
  })();
  exporterVersionProbe = pending;
  void pending.finally(() => {
    if (exporterVersionProbe === pending) exporterVersionProbe = null;
  });
  return pending;
}

export function assertExporterMatchesPin(version: string, pin: string): void {
  if (version !== pin) {
    throw new ExporterError(
      `burn-events ${version} does not match the tokscale pin ${pin} — the exporter embeds ` +
        `tokscale-core, so rebuild it: cargo install --path crates/burn-events`,
    );
  }
}

export const SCAN_GROUPS_CAPABILITY = "scan-groups-v1";

const sourceStateSchema = z.object({
  /** Prices, settings, timezone and parser version, shared by all rows. */
  common: z.string().min(1),
  /** Sources that belong to no group. */
  other: z.string().min(1),
  groups: z.array(z.object({
    name: z.string().min(1),
    /** `client` values of the group's rows; a trailing `*` matches any rest. */
    clients: z.array(z.string().min(1)).min(1),
    fingerprint: z.string().min(1),
  })),
});
/** Source fingerprints per scan group: tools the exporter can re-read alone. */
export type SourceState = z.infer<typeof sourceStateSchema>;
export type ScanGroup = SourceState["groups"][number];

/** Needs the `scan-groups-v1` capability; null scans without groups. */
export async function exporterSourceState(): Promise<SourceState | null> {
  try {
    const runner = await resolveExporter();
    const { stdout } = await spawnRunner(runner, ["--fingerprints"], 60_000);
    return sourceStateSchema.parse(JSON.parse(stdout));
  } catch {
    return null;
  }
}

/** Limits a scan to some groups. The exporter refuses if `common` no longer
 * holds, because the rows kept from earlier would not agree with new ones. */
export interface GroupScan {
  groups: ScanGroup[];
  common: string;
}

/** Cheap source-generation probe; null falls back to an uncached scan. */
export async function exporterFingerprint(): Promise<string | null> {
  try {
    const runner = await resolveExporter();
    const { stdout } = await spawnRunner(runner, ["--fingerprint"], 60_000);
    const fingerprint = stdout.trim();
    return /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : null;
  } catch {
    // Older same-pin development binaries do not have this command. Serving
    // uncached remains correct until they are rebuilt.
    return null;
  }
}

/** Download the expired price lists, outside any scan. Needs the
 * `pricing-refresh-v1` capability; rejects when a list could not be fetched. */
export async function refreshExporterPrices(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const runner = await resolveExporter();
  await spawnRunner(runner, ["--refresh-pricing"], timeoutMs, signal ? { signal } : {});
}

let cachedPrices = false;
/** While something refreshes prices beside the scans, tell the exporter to use
 * its price lists at any age instead of downloading them first. An environment
 * variable rather than a flag, because an older exporter ignores it. */
export function scanWithCachedPrices(active: boolean): void {
  cachedPrices = active;
}

/** Scan through the exporter; returns its raw JSONL stdout as byte chunks. */
export async function fetchEventsJsonl(sinceMs: number, timeoutMs = 300_000, only?: GroupScan): Promise<Buffer[]> {
  const runner = await resolveExporter();
  const args = sinceMs > 0 ? ["--since-ms", String(sinceMs)] : [];
  if (only) args.push("--groups", only.groups.map((group) => group.name).join(","), "--expect-common", only.common);
  try {
    return (await spawnRunnerChunks(runner, args, timeoutMs, cachedPrices ? { env: { BURN_PRICING: "cached" } } : {})).chunks;
  } catch (err) {
    if (err instanceof TokscaleError) throw new ExporterError(err.message);
    throw err;
  }
}
