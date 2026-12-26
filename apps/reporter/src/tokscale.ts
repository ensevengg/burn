/**
 * Tokscale adapter (D2): shell out to the pinned tokscale CLI, validate every
 * payload against a schema, fail loudly on drift. Raw per-message events come
 * from the `burn-events` exporter seam (deferred post-demo); quota snapshots
 * already work against the real CLI.
 */
import { spawn } from "node:child_process";
import { platform } from "node:os";
import { z } from "zod";
import {
  nullableResetTime,
  quotaAccountKey,
  quotaMetricLabel,
  type MachineQuotaInput,
} from "@burn/sync-api";

export class TokscaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokscaleError";
  }
}

// tokscale usage --json — crates/tokscale-cli/src/commands/usage/mod.rs (UsageOutput)
export const usageOutputSchema = z.object({
  provider: z.string(),
  account: z
    .object({
      id: z.string(),
      label: z.string().nullable().optional(),
      is_active: z.boolean().default(false),
    })
    .nullable()
    .optional(),
  credential_source: z.string().nullable().optional(),
  plan: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  metrics: z
    .array(
      z.object({
        label: z.string(),
        used_percent: z.number(),
        remaining_percent: z.number(),
        remaining_label: z.string().nullable().optional(),
        resets_at: z.string().nullable().optional(),
      }),
    )
    .default([]),
  credit_status: z.record(z.string(), z.unknown()).nullable().optional(),
  spend_control: z.record(z.string(), z.unknown()).nullable().optional(),
  /** Present when tokscale answered from its own cache (rate-limit cooldown,
   * another tokscale process holding the request lock). Epoch seconds. */
  freshness: z
    .object({ fetched_at: z.number().nonnegative(), stale: z.boolean().optional() })
    .nullable()
    .optional(),
});
export type TokscaleUsageOutput = z.infer<typeof usageOutputSchema>;

export const usageReportSchema = z.array(usageOutputSchema);
export type TokscaleUsageReport = z.infer<typeof usageReportSchema>;

/** Reporter release; lives here so the live server and commands share it. */
export const REPORTER_VERSION = "0.1.0";

export function currentUtcOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

/**
 * tokscale usage rows → scoped ingest snapshots (D6: account-level; identical
 * from any machine sharing the subscription). Shared by `usage` and
 * the live server's /live/quotas.
 */
/** Providers pass reset text through verbatim; some of it is prose ("June 22,
 * 2026 at 9:58 AM"). The wire accepts instants and calendar dates only, and
 * one unparseable row must not cost the phone every other quota, so anything
 * else is reported as unknown rather than guessed at. */
export function quotaResetTime(raw: string | null | undefined): string | null {
  try {
    return nullableResetTime(raw?.trim() || null, "resets_at");
  } catch {
    return null;
  }
}

export function tokscaleQuotaInputs(
  outputs: TokscaleUsageReport,
): MachineQuotaInput[] {
  const offset = currentUtcOffsetMinutes();
  const inputs: MachineQuotaInput[] = [];
  for (const out of outputs) {
    const accountKey = quotaAccountKey(out.account?.id);
    const fetchedMs = out.freshness ? out.freshness.fetched_at * 1000 : NaN;
    const fetchedAt =
      Number.isFinite(fetchedMs) && fetchedMs > 0 && fetchedMs < 8.64e15
        ? new Date(fetchedMs).toISOString()
        : null;
    for (const metric of out.metrics) {
      inputs.push({
        provider: out.provider,
        accountKey,
        accountLabel: out.account?.label ?? null,
        plan: out.plan ?? null,
        metric: quotaMetricLabel(metric.label),
        usedPercent: metric.used_percent,
        remainingPercent: metric.remaining_percent,
        remainingLabel: metric.remaining_label ?? null,
        resetsAt: quotaResetTime(metric.resets_at),
        creditStatus: out.credit_status ?? null,
        spendControl: out.spend_control ?? null,
        status: "ok",
        error: null,
        sourceOffsetMinutes: offset,
        ...(fetchedAt === null ? {} : { fetchedAt }),
      });
    }
  }
  return inputs;
}

const npxBin = platform() === "win32" ? "npx.cmd" : "npx";

/**
 * Runner resolution probes once and caches (on machines
 * where npx/npm resolve to wrapper shims — e.g. AppImage profiles — the npx
 * spawn rejects flags, while `bun x` works). Order: bun x → npx → bare binary.
 */
export interface Runner {
  command: string;
  prefix: string[];
}

const cachedVersions = new Map<string, string>();
const versionProbes = new Map<string, Promise<string | null>>();
const cachedRunners = new Map<string, Runner>();
const runnerInFlight = new Map<string, Promise<Runner>>();

export async function spawnRunner(
  runner: Runner,
  args: string[],
  timeoutMs: number,
  options: { env?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<{ stdout: string; stderr: string }> {
  const { chunks, stderr } = await spawnRunnerChunks(runner, args, timeoutMs, options);
  // Decoded as a whole: a multibyte character may be split across chunks.
  return { stdout: Buffer.concat(chunks).toString("utf8"), stderr };
}

/** `spawnRunner` with stdout left as the byte chunks the pipe delivered, for
 * output large enough that joining and decoding it costs. */
export function spawnRunnerChunks(
  runner: Runner,
  args: string[],
  timeoutMs: number,
  options: { env?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<{ chunks: Buffer[]; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(runner.command, [...runner.prefix, ...args], {
      shell: false,
      env: { ...process.env, NPM_CONFIG_YES: "true", ...options.env },
      ...(options.signal ? { signal: options.signal, killSignal: "SIGKILL" as const } : {}),
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new TokscaleError(
          `tokscale ${args.join(" ")} timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    // The stream decoder holds a multibyte character split across pipe chunks;
    // decoding each chunk alone turns both halves into U+FFFD.
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(
        new TokscaleError(`failed to launch ${runner.command}: ${err.message}`),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ chunks, stderr });
      else
        reject(
          new TokscaleError(
            `tokscale ${args.join(" ")} exited ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 400)}` : ""}`,
          ),
        );
    });
  });
}

async function resolveRunner(pin: string): Promise<Runner> {
  const cached = cachedRunners.get(pin);
  if (cached) return cached;
  const pending = runnerInFlight.get(pin);
  if (pending) return pending;
  const scan = findRunner(pin).finally(() => runnerInFlight.delete(pin));
  runnerInFlight.set(pin, scan);
  return scan;
}
/** Find the tokscale CLI ahead of the first quota request, which otherwise
 * waits for `bun x` to download it. Runs `--version` only, so no provider is
 * asked anything. A failure (offline) is silent: requests look again. */
export function prepareTokscale(pin: string): void {
  resolveRunner(pin).catch(() => {});
}

async function findRunner(pin: string): Promise<Runner> {
  const candidates: Runner[] = [
    { command: "bun", prefix: ["x", `tokscale@${pin}`] },
    { command: npxBin, prefix: ["-y", `tokscale@${pin}`] },
    { command: "tokscale", prefix: [] },
  ];
  for (const candidate of candidates) {
    try {
      const { stdout } = await spawnRunner(candidate, ["--version"], 60_000);
      if (stdout.match(/\b(\d+\.\d+\.\d+)\b/)?.[1] !== pin) continue;
      cachedRunners.set(pin, candidate);
      return candidate;
    } catch {
      /* probe the next strategy */
    }
  }
  throw new TokscaleError(
    `could not run tokscale (pin ${pin}) via bun x, npx, or PATH — install tokscale or bun`,
  );
}

export function tokscaleVersion(pin: string): Promise<string | null> {
  const cached = cachedVersions.get(pin);
  if (cached !== undefined) return Promise.resolve(cached);
  const inFlight = versionProbes.get(pin);
  if (inFlight !== undefined) return inFlight;
  const pending = (async () => {
    try {
      const runner = await resolveRunner(pin);
      const { stdout } = await spawnRunner(runner, ["--version"], 60_000);
      const version = stdout.trim() || null;
      if (version !== null) cachedVersions.set(pin, version);
      return version;
    } catch {
      return null;
    }
  })();
  versionProbes.set(pin, pending);
  void pending.finally(() => {
    if (versionProbes.get(pin) === pending) versionProbes.delete(pin);
  });
  return pending;
}

function extractJsonArray(text: string): unknown {
  // tokscale may print warnings on stderr only, but be lenient about leading noise.
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) {
    throw new TokscaleError(
      `tokscale output contained no JSON array: ${text.slice(0, 200)}`,
    );
  }
  return JSON.parse(text.slice(start, end + 1));
}

export async function fetchUsage(pin: string): Promise<TokscaleUsageReport> {
  const runner = await resolveRunner(pin);
  const { stdout } = await spawnRunner(runner, ["usage", "--json"], 120_000);
  const parsed = usageReportSchema.safeParse(extractJsonArray(stdout));
  if (!parsed.success) {
    // D2: fail loudly on schema drift — never serve unvalidated payloads.
    const issue = parsed.error.issues[0];
    if (issue !== undefined) {
      throw new TokscaleError(
        `tokscale usage --json schema drift at ${issue.path.join(".")}: ${issue.message} (pinned ${pin})`,
      );
    }
    throw new TokscaleError(
      `tokscale usage --json failed schema validation (pinned ${pin})`,
    );
  }
  return parsed.data;
}
