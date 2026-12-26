/** Pulls answered from a snapshot older than themselves: the real reporter handler over a warm
 * store on a fake clock, the real phone driver and SQLite. */
import { afterEach, expect, test } from "bun:test";
import { httpLiveApiFor, liveEventId } from "@burn/sync-api";
import { configSchema } from "../../reporter/src/config";
import { createLiveFetch } from "../../reporter/src/serve";
import { MachineSnapshots } from "../../reporter/src/snapshots";
import type { SystemMetricHistory } from "../../reporter/src/system-metrics";
import { addDirectMachine, cancelDirectPull, followUpDirectPull, pullDirectFromMachines, type DirectPullOptions } from "../src/lib/direct";
import { advanceSyncGeneration, subscribePullProgress } from "../src/lib/sync-state";
import { mirrorFixture } from "./mirror-fixture";

const MINUTE = 60_000;
const DAY = 86_400_000;
const config = configSchema.parse({ environmentSlug: "idle", environmentName: "Idle" });
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function world(options: { oldReporter?: boolean } = {}) {
  const state = {
    clock: Date.UTC(2026, 5, 1), scans: 0, failScan: false, offline: false,
    hold: null as Promise<void> | null, urls: [] as string[], rows: new Map<string, Record<string, unknown>>(),
  };
  const add = (key: string, at = state.clock, cost = 1) =>
    state.rows.set(key, {
      client: "codex", provider_id: "openai", model_id: "m", session_id: "s", timestamp: at,
      date: new Date(at).toISOString().slice(0, 10), cost, cost_source: "estimated", dedup_key: key,
      tokens: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0 },
    });
  const snapshots = new MachineSnapshots(config.tokscalePin, {
    now: () => state.clock, check: async () => config.tokscalePin,
    scan: async () => {
      state.scans++;
      const text = [...state.rows.values()].map((row) => JSON.stringify(row)).join("\n");
      if (state.hold) await state.hold;
      if (state.failScan) throw new Error("exporter crashed");
      return text;
    },
  });
  // Long enough that the timer never fires within a test: only requests scan.
  cleanups.push(snapshots.keepWarm(31_000));
  await snapshots.get();
  // Without its own metrics, every pull would sample this computer (~120 ms).
  const metrics = { since: async () => [] } as unknown as SystemMetricHistory;
  const handler = createLiveFetch({ config, snapshots, metrics, now: () => state.clock, usage: async () => [] });
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (state.offline) throw new Error("connection dropped");
    const { pathname, search } = new URL(url);
    if (pathname.startsWith("/live/events") || pathname === "/live/digests") state.urls.push(pathname + search);
    const headers = new Headers(init.headers);
    headers.delete("accept-encoding");
    // A reporter from before `aged` ignores it.
    const target = options.oldReporter ? url.replace(/([?&])aged=ok/, "$1") : url;
    const answer = handler(new Request(target, { ...init, headers }));
    const signal = init.signal;
    if (!signal) return answer;
    return Promise.race([answer, new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })]);
  }) as unknown as typeof fetch;
  const api = httpLiveApiFor("http://idle:8787", fetchImpl);
  const base = { apiFor: () => api, now: () => state.clock, pingRetryWindowMs: 0 };
  const fx = mirrorFixture();
  cleanups.push(() => fx.native.close());
  const machine = await addDirectMachine(fx.db, "http://idle:8787", base);
  const pull = async (extra: DirectPullOptions = {}) =>
    (await pullDirectFromMachines(fx.db, { ...base, acceptAged: true, ...extra }))[0]!;
  const followUp = (extra: { active?: () => boolean; after?: number } = {}) => followUpDirectPull(fx.db, machine.id, { ...base, ...extra });
  const holds = (key: string) =>
    fx.native.query("select 1 from usage_events where event_id=?").get(liveEventId("idle", "codex", key)) !== null;
  const kv = async (name: string) =>
    (await fx.db.getFirstAsync<{ value: string }>("select value from kv where key=?", [`${name}_${machine.id}`]))?.value ?? null;
  const hold = () => {
    let release = () => {};
    state.hold = new Promise((resolve) => (release = () => { state.hold = null; resolve(); }));
    return release;
  };
  const settled = (promise: Promise<unknown>) =>
    Promise.race([promise.then(() => true, () => true), Bun.sleep(20).then(() => false)]);
  return { state, add, snapshots, fx, machine, pull, followUp, holds, kv, hold, settled };
}
type World = Awaited<ReturnType<typeof world>>;
/** A phone holding everything, a row written since, and 20 idle minutes. */
async function idle(options?: Parameters<typeof world>[0]): Promise<World> {
  const w = await world(options);
  w.add("old", w.state.clock - 3 * MINUTE);
  w.state.clock += MINUTE;
  await w.snapshots.get(true);
  await w.pull();
  expect(w.holds("old")).toBe(true);
  w.state.clock += 20 * MINUTE;
  w.add("new", w.state.clock - MINUTE);
  w.state.urls.length = 0;
  return w;
}

test("the first pull after an idle spell does not wait, and its follow-up brings the new rows", async () => {
  const w = await idle();
  const release = w.hold();
  const servedAt = w.snapshots.peek()!.startedAtMs;
  const first = await w.pull();
  expect(first).toMatchObject({ state: "live", aged: expect.any(Number), hasMore: false });
  expect(w.holds("new")).toBe(false);
  // The checkpoint is the served snapshot's, not the running scan's.
  expect(await w.kv("direct_since_v3")).toBe(String(servedAt));

  const begins: string[] = [];
  cleanups.push(subscribePullProgress((_, event) => { if (event.kind === "begin") begins.push("begin"); }));
  const superseded = w.followUp();
  expect(await w.settled(superseded)).toBe(false);
  // Waiting holds no queue: a refresh meanwhile finishes, at once.
  expect((await w.pull()).aged).toBeNumber();
  expect(begins).toEqual(["begin"]);
  // One wait per machine, however many pulls were aged: the newest.
  const followUp = w.followUp();
  expect(await superseded).toEqual([]);
  release();
  const [status] = await followUp;
  expect(status).toMatchObject({ state: "live", pulledEvents: 1 });
  expect(status!.aged).toBeUndefined();
  expect(w.holds("new")).toBe(true);
  expect(begins).toEqual(["begin"]);
  expect(await w.kv("direct_since_v3")).toBe(String(w.snapshots.peek()!.startedAtMs));
  expect(w.state.scans).toBe(3);
});

test("a follow-up on an unchanged machine ends at a 304", async () => {
  const w = await idle();
  w.state.rows.delete("new");
  const release = w.hold();
  expect((await w.pull()).aged).toBeNumber();
  w.state.urls.length = 0;
  const followUp = w.followUp();
  release();
  expect(await followUp).toEqual([]);
  expect(w.state.urls).toEqual(["/live/events?since=0&limit=1&order=desc"]);
});

test("rows written just before a refresh show up through its follow-up, without a second refresh", async () => {
  const w = await idle();
  await w.pull({ acceptAged: false });
  // The phone was here seconds ago: the snapshot is warm, not idle.
  w.state.clock += 3_000;
  w.add("just now");
  w.state.clock += 500;
  const { scans } = w.state;
  const status = await w.pull();
  expect(status).toMatchObject({ state: "live", aged: w.state.clock });
  expect(w.holds("just now")).toBe(false);
  expect(await w.followUp({ after: status.aged! })).toMatchObject([{ state: "live", pulledEvents: 1 }]);
  expect(w.holds("just now")).toBe(true);
  expect(w.state.scans).toBe(scans + 1);
  // A phone from before this asks without the marks and sees what it saw then.
  w.state.clock += 3_000;
  w.add("later");
  expect((await w.pull({ acceptAged: false })).aged).toBeUndefined();
  expect(w.holds("later")).toBe(false);
  expect(w.state.scans).toBe(scans + 1);
});

test("a refresh of an unchanged machine costs one more request, a 304", async () => {
  const w = await idle();
  await w.pull({ acceptAged: false });
  w.state.clock += 10_000;
  w.state.urls.length = 0;
  const status = await w.pull();
  expect(await w.followUp({ after: status.aged! })).toEqual([]);
  expect(w.state.urls).toHaveLength(2);
  expect(w.state.urls[1]).toBe(`/live/events?since=0&limit=1&order=desc&after=${status.aged}`);
});

test("an old phone waits for the scan and gets the new rows in the same pull", async () => {
  const w = await idle();
  const release = w.hold();
  const pull = w.pull({ acceptAged: false });
  expect(await w.settled(pull)).toBe(false);
  expect(w.state.urls.some((url) => url.includes("aged"))).toBe(false);
  release();
  expect((await pull).aged).toBeUndefined();
  expect(w.holds("new")).toBe(true);
});

test("a new phone gets the new rows in the same pull from an old reporter", async () => {
  const w = await idle({ oldReporter: true });
  const status = await w.pull();
  expect(status.aged).toBeUndefined();
  expect(w.holds("new")).toBe(true);
});

test("a dropped connection before the follow-up is recorded and the next pull catches up", async () => {
  const w = await idle();
  const release = w.hold();
  await w.pull();
  w.state.offline = true;
  release();
  expect((await w.followUp())[0]).toMatchObject({ state: "offline" });
  expect(w.holds("old")).toBe(true);
  w.state.offline = false;
  expect((await w.pull()).state).toBe("live");
  expect(w.holds("new")).toBe(true);
});

test("a follow-up lost altogether (app killed) leaves the new rows to the next pull", async () => {
  const w = await idle();
  const release = w.hold();
  await w.pull();
  release();
  await Bun.sleep(5);
  const next = await w.pull();
  expect(next.aged).toBeUndefined();
  expect(w.holds("new")).toBe(true);
});

test("a failing scan reaches the phone through the follow-up, and recovers", async () => {
  const w = await idle();
  const release = w.hold();
  w.state.failScan = true;
  expect((await w.pull()).aged).toBeNumber();
  const followUp = w.followUp();
  release();
  expect((await followUp)[0]).toMatchObject({ state: "error", error: expect.stringContaining("exporter crashed") });
  // Still failing: the aged snapshot is not offered again.
  expect(await w.pull()).toMatchObject({ state: "error" });
  w.state.failScan = false;
  expect((await w.pull()).state).toBe("live");
  expect(w.holds("new")).toBe(true);
});

test("a scan failing behind a refresh of a warm snapshot is recorded too", async () => {
  const w = await idle();
  await w.pull({ acceptAged: false });
  w.state.clock += 3_000;
  w.state.failScan = true;
  const { aged } = await w.pull();
  expect(aged).toBeNumber();
  expect((await w.followUp({ after: aged! }))[0]).toMatchObject({ state: "error", error: expect.stringContaining("exporter crashed") });
  w.state.failScan = false;
  expect((await w.pull()).state).toBe("live");
});

test("reset, disconnect and backgrounding cancel a waiting follow-up", async () => {
  const cancels: ((w: World) => { active?: () => boolean } | void)[] = [
    (w) => { setTimeout(() => cancelDirectPull(w.fx.db), 5); },
    (w) => { setTimeout(() => advanceSyncGeneration(w.fx.db), 5); },
    () => { let checks = 0; return { active: () => ++checks < 2 }; },
  ];
  for (const cancel of cancels) {
    const w = await idle();
    const release = w.hold();
    await w.pull();
    const followUp = w.followUp(cancel(w) ?? {});
    await Bun.sleep(15);
    release();
    expect(await followUp).toEqual([]);
    expect(w.holds("new")).toBe(false);
  }
});

test("a clock set back is never answered from the aged snapshot", async () => {
  const w = await idle();
  w.state.clock -= 3 * 60 * MINUTE;
  const status = await w.pull();
  expect(status.aged).toBeUndefined();
  expect(w.holds("new")).toBe(true);
});

test("an aged backfill is followed up only once it is complete", async () => {
  const w = await world();
  for (let i = 0; i < 2_500; i++) w.add(`h${i}`, w.state.clock - DAY - i * 1_000);
  w.state.clock += MINUTE;
  await w.snapshots.get(true);
  w.state.clock += 20 * MINUTE;
  w.add("new", w.state.clock - MINUTE);
  const release = w.hold();
  const first = await w.pull({ maxPages: 1 });
  // The mark waits with the saved progress; following up now would only resume it.
  expect(first).toMatchObject({ hasMore: true });
  expect(first.aged).toBeUndefined();
  // Its later pages stay available after the scan replaced it.
  release();
  const second = await w.pull({ maxPages: 1, continuation: true });
  expect(second.aged).toBeUndefined();
  expect(await w.pull({ maxPages: 1, continuation: true })).toMatchObject({ hasMore: false, aged: expect.any(Number) });
  expect(w.holds("new")).toBe(false);
  await w.followUp();
  expect(w.holds("new")).toBe(true);
});

test("a daily reconciliation keeps proofs of the aged snapshot it downloaded", async () => {
  const w = await idle();
  w.state.clock += 26 * 60 * MINUTE;
  const served = w.snapshots.peek()!;
  const release = w.hold();
  expect((await w.pull()).aged).toBeNumber();
  expect(w.state.urls).toContain(`/live/digests?aged=ok&after=${w.state.clock}`);
  expect(await w.kv("direct_full_hash")).toBe(served.contentHash);
  expect(await w.kv("direct_full_at")).toBe(String(w.state.clock));
  release();
  await w.followUp();
  expect(w.holds("new")).toBe(true);
  // The follow-up is incremental: it proves nothing about the whole history.
  expect(await w.kv("direct_full_hash")).not.toBe(w.snapshots.peek()!.contentHash);
});

test("a daily reconciliation that skips unchanged days from the aged digests is followed up too", async () => {
  const w = await world();
  for (let i = 0; i < 6_000; i++) w.add(`h${i}`, w.state.clock - Math.floor(i / 300) * DAY - i);
  w.state.clock += MINUTE;
  await w.snapshots.get(true);
  while ((await w.pull()).hasMore);
  // One day deep in history changed before the idle spell, one row since.
  w.state.rows.get("h5500")!["cost"] = 7;
  w.state.clock += 25 * 60 * MINUTE;
  await w.snapshots.get(true);
  w.state.clock += 20 * MINUTE;
  w.add("new", w.state.clock - MINUTE);
  const release = w.hold();
  let status = await w.pull();
  while (status.hasMore) status = await w.pull({ continuation: true });
  expect(status.aged).toBeNumber();
  const cost = w.fx.native.query("select cost from usage_events where event_id=?").get(liveEventId("idle", "codex", "h5500")) as { cost: string };
  expect(Number(cost.cost)).toBe(7);
  expect(w.holds("new")).toBe(false);
  release();
  await w.followUp();
  expect(w.holds("new")).toBe(true);
});

test("a forced full refresh never takes the aged snapshot", async () => {
  const w = await idle();
  const status = await w.pull({ full: true });
  expect(status.aged).toBeUndefined();
  expect(w.state.urls.some((url) => url.includes("aged"))).toBe(false);
  expect(w.holds("new")).toBe(true);
});

test("the mirror converges when most pulls are aged and many follow-ups are lost", async () => {
  for (let seed = 1; seed <= 3; seed++) {
    let n = seed;
    const r = () => (n = (n * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32;
    const w = await world();
    let key = 0;
    let agedPulls = 0;
    for (let i = 0; i < 1_500; i++) w.add(`k${key++}`, Math.floor(w.state.clock - r() * 30 * DAY));
    for (let step = 0; step < 60; step++) {
      for (let i = 0; i < r() * 20; i++) w.add(`k${key++}`, Math.floor(w.state.clock - r() * (r() < 0.2 ? 50 : 1) * MINUTE));
      if (r() < 0.2) {
        const changed = [...w.state.rows][Math.floor(r() * w.state.rows.size)]!;
        w.state.rows.set(changed[0], { ...changed[1], cost: 1 + Math.floor(r() * 9) });
      }
      w.state.clock += Math.floor(r() * (r() < 0.15 ? 30 * 60 : 40) * MINUTE);
      const release = w.hold();
      const pull = w.pull({
        maxPages: 1 + Math.floor(r() * 3), ...(r() < 0.3 ? { continuation: true } : {}), ...(r() < 0.1 ? { acceptAged: false } : {}),
      });
      if (r() < 0.5) await Promise.race([pull, Bun.sleep(3)]);
      release();
      const status = await pull;
      if (status && status.state !== "live") throw new Error(`seed ${seed} step ${step}: ${status.error}`);
      if (status?.aged !== undefined) {
        agedPulls++;
        if (r() < 0.6) for (const next of await w.followUp({ after: status.aged })) expect(next.state).toBe("live");
      }
    }
    expect(agedPulls).toBeGreaterThan(5);
    w.state.clock += 25 * 60 * MINUTE;
    for (let pass = 0; pass < 20; pass++) {
      const status = await w.pull();
      if (status.aged) await w.followUp();
      if (!status.hasMore) break;
    }
    const mirror = Object.fromEntries((w.fx.native.query("select event_id, cost from usage_events").all() as { event_id: string; cost: string }[])
      .map((row) => [row.event_id, Number(row.cost)]));
    const machine = Object.fromEntries([...w.state.rows].map(([id, row]) => [liveEventId("idle", "codex", id), row["cost"]]));
    expect(mirror).toEqual(machine as Record<string, number>);
  }
}, 60_000);
