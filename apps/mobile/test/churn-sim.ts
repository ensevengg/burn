/**
 * Randomized history churn against the changed-days reconciliation: the real
 * reporter handler and phone driver over SQLite. On top of new usage and
 * repricing, whole days are pruned, rows move between days, a price outage
 * zeroes days and is undone, connections drop, passes are killed mid-way,
 * snapshots expire, the machine clock jumps, rows sit on day boundaries or go
 * back where they came from, and saved progress is read by the previous app.
 * Several times per seed a day passes, a daily reconciliation completes, and
 * the mirror must hold every machine row exactly, plus only pruned ones.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLiveFetch } from "../../reporter/src/serve";
import { configSchema } from "../../reporter/src/config";
import { SystemMetricHistory } from "../../reporter/src/system-metrics";
import { httpLiveApiFor, liveEventId } from "@burn/sync-api";
import { addDirectMachine, pullDirectFromMachines, type DirectPullOptions } from "../src/lib/direct";
import { mirrorFixture } from "./mirror-fixture";

const base = JSON.parse(
  readFileSync(join(import.meta.dir, "../../reporter/fixtures/tokscale-events.jsonl"), "utf8").split("\n")[0]!,
);
const DAY = 86_400_000;
type Row = Record<string, unknown> & { timestamp: number };

/** What the run exercised; a green result with zeros here proves nothing. */
export interface ChurnCounts {
  plannedRanges: number;
  resumedPlans: number;
  completedPlans: number;
  expiredPlans: number;
  downgradedPlans: number;
  drops: number;
  kills: number;
  checks: number;
}

export interface ChurnOptions {
  pageRows: number;
  /** Another version of the phone driver to alternate with (local fuzzing). */
  other?: { pull: typeof pullDirectFromMachines; httpLiveApiFor: typeof httpLiveApiFor };
  otherShare?: number;
  /** Several machines can share one mirror. */
  slug?: string;
  mirror?: ReturnType<typeof mirrorFixture>;
  /** Whether outages end with the old prices back. Apps that keep vouching
   * for days they have since overwritten do not survive that. */
  reverts?: boolean;
  /** Whether the machine clock jumps. Reporters without the pageable-after-
   * rollback fix answer 410 to every second page then. */
  clockJumps?: boolean;
  /** Another version of the reporter handler to serve with. */
  serve?: typeof createLiveFetch;
}

export async function simulateChurn(seed: number, options: ChurnOptions): Promise<ChurnCounts> {
  const slug = options.slug ?? "sim";
  const url = `http://${slug}:8787`;
  const environmentId = `direct-${slug}`;
  const PROGRESS = `direct_backfill_${environmentId}`;
  let state = seed;
  const r = () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const counts: ChurnCounts = { plannedRanges: 0, resumedPlans: 0, completedPlans: 0, expiredPlans: 0, downgradedPlans: 0, drops: 0, kills: 0, checks: 0 };
  const config = configSchema.parse({ environmentSlug: slug, environmentName: slug });
  let clock = Date.UTC(2026, 5, 1);
  /** How far the machine clock is off: a clock set wrong, local time taken for UTC. */
  let skew = 0;
  const machineNow = () => clock + skew;
  let pin = config.tokscalePin;
  const rows = new Map<string, Row>();
  const pruned = new Set<string>();
  let next = 0;
  const price = () => Number((r() * 2).toFixed(6));
  const add = (at: number) => {
    const key = `k${next++}`;
    // Distinct token counts tell a re-keyed row from its pruned neighbours.
    rows.set(key, {
      ...base, tokens: { ...base.tokens, input: next }, dedup_key: key, session_id: `s${Math.floor(r() * 5)}`,
      timestamp: Math.floor(at), date: new Date(at).toISOString().slice(0, 10), cost: price(),
    });
  };
  for (let i = 0; i < 500; i++) add(clock - r() * 40 * DAY);
  const dayOf = (row: Row) => Math.floor(row.timestamp / DAY);
  const someDay = () => Math.floor(clock / DAY) - Math.floor(r() * 45);

  const metrics = new SystemMetricHistory(async () => ({
    capturedAtMs: machineNow(), cpuLoadPct: 10, cpuTempC: null, ramUsedPct: 50, ramTempC: null, gpuUtilPct: null, gpuTempC: null,
  }), machineNow);
  const handlerFor = () =>
    (options.serve ?? createLiveFetch)({
      config: { ...config, tokscalePin: pin }, now: machineNow, metrics, exporterCheck: async () => pin,
      exporterScan: async () => [...rows.values()].map((row) => JSON.stringify(row)).join("\n"), usage: async () => [],
    });
  let handler = handlerFor();
  /** Event requests until the connection drops or the app is killed. */
  let fuse: { left: number; blow: () => void } | null = null;
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const planned = /^[^:]+:\d+:0(:desc)?$/.test(url.searchParams.get("cursor") ?? "");
    if (fuse && url.pathname === "/live/events" && fuse.left-- <= 0) {
      fuse.blow();
      throw new Error("connection dropped");
    }
    const headers = new Headers(init.headers);
    headers.delete("accept-encoding");
    const response = await handler(new Request(url, { ...init, headers }));
    if (planned && response.status === 200) counts.plannedRanges++;
    if (response.status === 410 && progress()?.days) counts.expiredPlans++;
    return response;
  }) as unknown as typeof fetch;
  const api = httpLiveApiFor(url, fetchImpl);
  const otherApi = options.other?.httpLiveApiFor(url, fetchImpl);
  const fx = options.mirror ?? mirrorFixture();
  const progress = () => {
    const row = fx.native.query("select value from kv where key=?").get(PROGRESS) as { value: string } | null;
    return row ? JSON.parse(row.value) : null;
  };
  const rescan = async () => {
    // Snapshots age out of the reporter's pageable history: saved cursors 410.
    for (let i = 0; i < 4; i++) {
      add(clock - r() * 60_000);
      clock += 31_000;
      await handler(new Request(`${url}/live/events?limit=1&force=1`));
    }
  };
  await addDirectMachine(fx.db, url, { apiFor: () => api, now: () => clock });

  /** One pass that may fail the ways passes fail; anything else throws. */
  const pass = async (extra: DirectPullOptions, risky: boolean): Promise<boolean> => {
    const before = progress();
    if (before?.days && r() < 0.15) {
      // The previous app version ignores the field and reads the rest.
      delete before.days;
      fx.native.query("update kv set value=? where key=?").run(JSON.stringify(before), PROGRESS);
      counts.downgradedPlans++;
    }
    const abort = new AbortController();
    const roll = r();
    let expected = false;
    if (risky && roll < 0.3)
      fuse = {
        left: Math.floor(r() * 4),
        blow: () => {
          expected = true;
          if (roll < 0.15) abort.abort();
          counts[roll < 0.15 ? "kills" : "drops"]++;
        },
      };
    const other = options.other !== undefined && r() < (options.otherShare ?? 0.4);
    const pull = other ? options.other!.pull : pullDirectFromMachines;
    const had = progress();
    const rangesBefore = counts.plannedRanges;
    try {
      const [status] = await pull(fx.db, {
        apiFor: () => (other ? otherApi! : api), now: () => clock, pageRows: options.pageRows, pingRetryWindowMs: 0, environmentId, signal: abort.signal, ...extra,
      });
      if (!status) return true;
      if (status.state !== "live" && !expected) throw new Error(`seed ${seed}: ${status.state} ${status.error}`);
      if (had?.days) counts.resumedPlans++;
      if ((had?.days || counts.plannedRanges > rangesBefore) && status.state === "live" && !status.hasMore) counts.completedPlans++;
      return status.state === "live" && !status.hasMore;
    } catch (err) {
      if (!expected) throw err;
      return false;
    } finally {
      fuse = null;
    }
  };

  const outages: { day: number; costs: Map<string, unknown> }[] = [];
  const moves: [key: string, home: number][] = [];
  const bumpAt = 28 + Math.floor(r() * 10);
  while (!(await pass({}, true)));
  for (let step = 0; step < 40; step++) {
    if (r() < 0.5) for (let i = Math.floor(r() * 15); i >= 0; i--) add(clock - r() * (r() < 0.2 ? 50 * 60_000 : 60_000));
    // Scattered old days change: a correction, an outage or its end, a prune, a move.
    for (let n = r() < 0.5 ? Math.floor(r() * 4) : 0; n > 0; n--) {
      const day = someDay();
      const inDay = [...rows].filter(([, row]) => dayOf(row) === day);
      const roll = r();
      if (roll < 0.4) for (const [key, row] of inDay.slice(0, 1 + Math.floor(r() * 5))) rows.set(key, { ...row, cost: price() });
      else if (roll < 0.6) {
        outages.push({ day, costs: new Map(inDay.map(([key, row]) => [key, row["cost"]])) });
        for (const [key, row] of inDay) rows.set(key, { ...row, cost: 0 });
      } else if (roll < 0.8) {
        for (const [key, cost] of outages.shift()?.costs ?? []) if (rows.has(key) && options.reverts !== false) rows.set(key, { ...rows.get(key)!, cost });
      } else if (roll < 0.9) {
        for (const [key] of r() < 0.5 ? inDay : inDay.slice(0, 3)) {
          rows.delete(key);
          pruned.add(key);
          // Pruned before the phone saw its new key: the old one is history.
          if (key.startsWith("re-")) pruned.add(key.slice(3));
        }
      } else
        for (const [key, row] of inDay.slice(0, 3)) {
          moves.push([key, row.timestamp]);
          const to = Math.floor(clock - 1000 - r() * 30 * DAY);
          // Sometimes the first or last instant of a UTC day.
          const midnight = Math.floor(to / DAY) * DAY;
          rows.set(key, { ...row, timestamp: r() < 0.5 ? to : midnight - (r() < 0.5 ? 1 : 0) });
        }
    }
    if (r() < 0.2 && options.reverts !== false)
      for (const [key, home] of moves.splice(0, 3)) if (rows.has(key)) rows.set(key, { ...rows.get(key)!, timestamp: home });
    if (options.clockJumps !== false && r() < 0.06) skew = [0, 3_600_000, -3_600_000, 5.5 * 3_600_000, -30 * 3_600_000][Math.floor(r() * 5)]!;
    if (r() < 0.12) await rescan();
    if (step === bumpAt) {
      pin = "9.0.0";
      for (const [key, row] of [...rows])
        if (r() < 0.1) {
          rows.delete(key);
          rows.set(`re-${key}`, { ...row, dedup_key: `re-${key}` });
        }
      handler = handlerFor();
    }
    clock += Math.floor(r() * (r() < 0.4 ? 40 * 3_600_000 : 20 * 60_000));
    await pass(
      { maxPages: 1 + Math.floor(r() * 4), ...(r() < 0.03 ? { full: true } : {}), ...(r() < 0.3 ? { continuation: true } : {}) },
      true,
    );
    if (step % 10 !== 9) continue;

    skew = 0;
    // Finish what is open, then let one daily reconciliation run start to end.
    for (const wait of [0, 25 * 3_600_000]) {
      clock += wait;
      for (let n = 0; !(await pass({ maxPages: 3 }, n < 3)); n++) {
        if (n > 500) throw new Error(`seed ${seed}: never settles`);
        if (n < 6 && r() < 0.1) await rescan();
      }
    }
    // Rows recorded by a rescan during that last reconciliation.
    clock += 60_000;
    while (!(await pass({}, false)));
    counts.checks++;
    const mirror = new Map(
      (fx.native.query("select event_id, cost, occurred_at_ms as at from usage_events where environment_id=?").all(environmentId) as { event_id: string; cost: string; at: number }[])
        .map((row) => [row.event_id, row]),
    );
    const id = (key: string) => liveEventId(slug, String(base.client), key);
    for (const [key, row] of rows) {
      const held = mirror.get(id(key));
      if (!held || Number(held.cost) !== row["cost"] || held.at !== row.timestamp)
        throw new Error(`seed ${seed} step ${step}: ${key} is ${row["cost"]}@${row.timestamp}, phone has ${held?.cost}@${held?.at}`);
      mirror.delete(id(key));
    }
    for (const key of pruned) mirror.delete(id(key));
    if (mirror.size) throw new Error(`seed ${seed} step ${step}: ${mirror.size} rows the machine never pruned`);
  }
  if (!options.mirror) fx.native.close();
  return counts;
}
