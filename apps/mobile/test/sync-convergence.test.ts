/**
 * Randomized end-to-end convergence: the real reporter request handler and the
 * real phone driver over SQLite, through a history that keeps changing. New
 * usage lands (some of it completed up to 50 minutes late), old rows are
 * repriced, the machine rescans between pages so saved cursors expire, the
 * parser pin is bumped once with some rows re-keyed, and passes are regular,
 * continuation or full, with hours or days between them. After a final
 * day-later reconciliation the mirror must hold exactly the machine's rows.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLiveFetch } from "../../reporter/src/serve";
import { configSchema } from "../../reporter/src/config";
import { SystemMetricHistory } from "../../reporter/src/system-metrics";
import { httpLiveApiFor, liveEventId, type MachineMetricInput } from "@burn/sync-api";
import { addDirectMachine, pullDirectFromMachines } from "../src/lib/direct";
import { simulateChurn, type ChurnCounts } from "./churn-sim";
import { mirrorFixture } from "./mirror-fixture";

const base = JSON.parse(
  readFileSync(join(import.meta.dir, "../../reporter/fixtures/tokscale-events.jsonl"), "utf8").split("\n")[0]!,
);
const DAY = 86_400_000;

function random(seed: number): () => number {
  return () => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed / 2 ** 32;
  };
}

async function simulate(seed: number): Promise<{ missing: number; stale: number; extra: number; log: string[] }> {
  const r = random(seed);
  const config = configSchema.parse({ environmentSlug: "sim", environmentName: "Sim" });
  let clock = Date.UTC(2026, 5, 1);
  let pin = config.tokscalePin;
  const rows = new Map<string, Record<string, unknown>>();
  let next = 0;
  const add = (at: number) => {
    const key = `k${next++}`;
    const timestamp = Math.floor(at);
    rows.set(key, {
      ...base,
      dedup_key: key,
      session_id: `s${Math.floor(r() * 5)}`,
      timestamp,
      date: new Date(timestamp).toISOString().slice(0, 10),
      cost: Number((r() * 2).toFixed(6)),
    });
  };
  for (let i = 0; i < 600; i++) add(clock - r() * 40 * DAY);

  const sample = async (): Promise<MachineMetricInput> => ({
    capturedAtMs: clock, cpuLoadPct: 10, cpuTempC: null, ramUsedPct: 50, ramTempC: null, gpuUtilPct: null, gpuTempC: null,
  });
  const metrics = new SystemMetricHistory(sample, () => clock);
  const handlerFor = () =>
    createLiveFetch({
      config: { ...config, tokscalePin: pin },
      now: () => clock,
      metrics,
      exporterCheck: async () => pin,
      exporterScan: async () => [...rows.values()].map((row) => JSON.stringify(row)).join("\n"),
      usage: async () => [],
    });
  let handler = handlerFor();
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.delete("accept-encoding");
    return handler(new Request(url, { ...init, headers }));
  }) as unknown as typeof fetch;
  const api = httpLiveApiFor("http://sim:8787", fetchImpl);
  const fx = mirrorFixture();
  const options = () => ({ apiFor: () => api, now: () => clock });
  await addDirectMachine(fx.db, "http://sim:8787", options());

  const log: string[] = [];
  let bumped = false;
  for (let step = 0; step < 80; step++) {
    const roll = r();
    if (roll < 0.4) {
      const count = 1 + Math.floor(r() * 40);
      for (let i = 0; i < count; i++) add(clock - r() * (r() < 0.2 ? 50 * 60_000 : 60_000));
    } else if (roll < 0.5) {
      const keys = [...rows.keys()];
      const key = keys[Math.floor(r() * keys.length)]!;
      rows.set(key, { ...rows.get(key), cost: Number((r() * 2).toFixed(6)) });
    }
    if (r() < 0.15) {
      // Other readers force fresh scans: the phone's snapshot ages out of the
      // reporter's pageable history and its saved cursor answers 410.
      for (let i = 0; i < 4; i++) {
        add(clock - r() * 60_000);
        clock += 31_000;
        await handler(new Request("http://sim:8787/live/events?limit=1&force=1"));
      }
    }
    if (!bumped && step > 25 && r() < 0.1) {
      bumped = true;
      pin = "9.0.0";
      for (const [key, row] of [...rows]) {
        if (r() < 0.1) {
          rows.delete(key);
          rows.set(`re-${key}`, { ...row, dedup_key: `re-${key}` });
        }
      }
      handler = handlerFor();
      log.push(`${step} pin bump`);
    }
    clock += Math.floor(r() * (r() < 0.1 ? 30 * 3_600_000 : 20 * 60_000));
    const full = r() < 0.05;
    const continuation = r() < 0.3;
    const statuses = await pullDirectFromMachines(fx.db, {
      ...options(),
      maxPages: 1 + Math.floor(r() * 3),
      ...(full ? { full } : {}),
      ...(continuation ? { continuation } : {}),
    });
    for (const status of statuses) {
      log.push(`${step} ${status.state} pulled=${status.pulledEvents} more=${status.hasMore} full=${full} cont=${continuation}`);
      if (status.state !== "live") throw new Error(`seed ${seed} step ${step}: ${status.state} ${status.error}\n${log.join("\n")}`);
    }
  }

  clock += 25 * 3_600_000;
  for (let pass = 0; pass < 100; pass++) {
    const [status] = await pullDirectFromMachines(fx.db, options());
    if (!status!.hasMore) break;
  }
  const mirror = new Map(
    (fx.native.query("select event_id, cost from usage_events").all() as { event_id: string; cost: string }[]).map(
      (row) => [row.event_id, row.cost],
    ),
  );
  let missing = 0;
  let stale = 0;
  for (const row of rows.values()) {
    const cost = mirror.get(liveEventId("sim", String(row["client"]), String(row["dedup_key"])));
    if (cost === undefined) missing++;
    else if (Number(cost) !== Number(row["cost"])) stale++;
  }
  return { missing, stale, extra: mirror.size - rows.size, log };
}

test("the mirror converges on a changing machine history through expired cursors and a pin bump", async () => {
  for (let seed = 1; seed <= 4; seed++) {
    const result = await simulate(seed);
    expect({ seed, missing: result.missing, stale: result.stale, extra: result.extra }).toEqual({
      seed, missing: 0, stale: 0, extra: 0,
    });
  }
}, 120_000);

test("reconciling only changed days converges through prunes, moves, outages, drops, kills and downgrades", async () => {
  const total: Partial<ChurnCounts> = {};
  for (const [seed, pageRows] of [[1, 25], [2, 60], [3, 25], [4, 60]] as const) {
    const counts = await simulateChurn(seed, { pageRows });
    for (const [name, count] of Object.entries(counts)) total[name as keyof ChurnCounts] = (total[name as keyof ChurnCounts] ?? 0) + count;
  }
  // The path under test really ran, in every shape.
  expect(total.checks).toBe(16);
  expect(total.plannedRanges).toBeGreaterThan(20);
  for (const name of ["resumedPlans", "completedPlans", "expiredPlans", "downgradedPlans", "drops", "kills"] as const)
    expect({ name, ran: total[name]! > 0 }).toEqual({ name, ran: true });
}, 120_000);

test("two machines reconcile changed days on one mirror without touching each other", async () => {
  const mirror = mirrorFixture();
  const runs = await Promise.all([
    simulateChurn(11, { pageRows: 25, slug: "one", mirror }),
    simulateChurn(12, { pageRows: 25, slug: "two", mirror }),
  ]);
  for (const counts of runs) expect(counts).toMatchObject({ checks: 4 });
  expect(runs[0]!.plannedRanges * runs[1]!.plannedRanges).toBeGreaterThan(0);
  mirror.native.close();
}, 120_000);
