/**
 * Reconciliations that download only the days whose digest changed, over the
 * real reporter handler, the real phone driver and SQLite.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLiveFetch } from "../../reporter/src/serve";
import { configSchema } from "../../reporter/src/config";
import { httpLiveApiFor, liveEventId } from "@burn/sync-api";
import { addDirectMachine, pullDirectFromMachines, type DirectPullOptions } from "../src/lib/direct";
import { mirrorFixture } from "./mirror-fixture";

const base = JSON.parse(
  readFileSync(join(import.meta.dir, "../../reporter/fixtures/tokscale-events.jsonl"), "utf8").split("\n")[0]!,
);
const DAY = 86_400_000;
const KEYS = { digests: "direct_digests_direct-sim", hash: "direct_full_hash_direct-sim", fullAt: "direct_full_at_direct-sim", progress: "direct_backfill_direct-sim" };

/** 30 days of 40 rows, pages of 50, reconciled once. */
async function setup() {
  const config = configSchema.parse({ environmentSlug: "sim", environmentName: "Sim" });
  const start = Date.UTC(2026, 5, 1);
  const state = { clock: start + 30 * DAY + 1000, lines: [] as Record<string, any>[], down: false, reject: 0, after: async (_: URL) => {} };
  for (let day = 0; day < 30; day++)
    for (let i = 0; i < 40; i++)
      state.lines.push({ ...base, dedup_key: `d${day}-${i}`, session_id: `s${day % 7}`, timestamp: start + day * DAY + i * 60_000, cost: 1 });
  const handler = createLiveFetch({
    config, now: () => state.clock, exporterCheck: async () => config.tokscalePin,
    exporterScan: async () => state.lines.map((row) => JSON.stringify(row)).join("\n"), usage: async () => [],
  });
  const requests: URL[] = [];
  const api = httpLiveApiFor("http://sim:8787", (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    headers.delete("accept-encoding");
    if (url.pathname === "/live/events") {
      if (state.down) throw new Error("connection dropped");
      requests.push(url);
      if (state.reject && url.searchParams.get("cursor"))
        return new Response(JSON.stringify({ error: "invalid page cursor" }), { status: state.reject });
    }
    const response = await handler(new Request(url, { ...init, headers }));
    if (url.pathname === "/live/events" || url.pathname === "/live/digests") await state.after(url);
    return response;
  }) as unknown as typeof fetch);
  const fx = mirrorFixture();
  const pull = async (options: DirectPullOptions = {}) =>
    (await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => state.clock, pageRows: 50, maxPages: 100, ...options }))[0]!;
  const kv = (key: string) => (fx.native.query("select value from kv where key=?").get(key) as { value: string } | null)?.value ?? null;
  await addDirectMachine(fx.db, "http://sim:8787", { apiFor: () => api, now: () => state.clock });
  expect(await pull()).toMatchObject({ state: "live", hasMore: false });
  requests.length = 0;
  const reprice = (day: number, cost: number) => {
    state.lines = state.lines.map((row) => (row["timestamp"] >= start + day * DAY && row["timestamp"] < start + (day + 1) * DAY ? { ...row, cost } : row));
  };
  const addToday = (count: number) => {
    for (let i = 0; i < count; i++) state.lines.push({ ...base, dedup_key: `t${state.clock}-${i}`, timestamp: state.clock - 1000 + i, cost: 1 });
  };
  /** Rows the phone lacks or holds with another cost. */
  const wrong = () => {
    const held = new Map((fx.native.query("select event_id, cost from usage_events").all() as { event_id: string; cost: string }[]).map((r) => [r.event_id, Number(r.cost)]));
    return state.lines.filter((row) => held.get(liveEventId("sim", row["client"], row["dedup_key"])) !== row["cost"]).length;
  };
  const machineDigests = async () =>
    Object.fromEntries(((await (await handler(new Request("http://sim:8787/live/digests"))).json()) as { days: [number, string][] }).days);
  const windows = () => requests.map((url) => (Number(url.searchParams.get("since")) - start) / DAY);
  const rescan = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      state.clock += 31_000;
      addToday(1);
      await handler(new Request("http://sim:8787/live/events?limit=1&force=1"));
    }
  };
  return { state, start, fx, pull, kv, requests, reprice, addToday, wrong, machineDigests, windows, rescan };
}

async function expectProven(s: Awaited<ReturnType<typeof setup>>) {
  expect(s.wrong()).toBe(0);
  expect(JSON.parse(s.kv(KEYS.digests)!)).toEqual(await s.machineDigests());
  expect(s.kv(KEYS.hash)).not.toBeNull();
  expect(s.kv(KEYS.fullAt)).toBe(String(s.state.clock));
  expect(s.kv(KEYS.progress)).toBeNull();
}

test("a reconciliation downloads only the days that changed, newest first, and proves the whole history", async () => {
  const s = await setup();
  s.state.clock += DAY;
  s.reprice(3, 2);
  s.reprice(4, 2);
  s.reprice(20, 2);
  s.addToday(5);
  const status = await s.pull();
  expect(status).toMatchObject({ state: "live", pulledEvents: 125, hasMore: false });
  // Today, day 20 alone, then days 3 and 4 as one range; 40 rows a day.
  expect(s.windows()).toEqual([31, 20, 3, 3]);
  await expectProven(s);
  // The proof is good for a 304.
  s.state.clock += DAY;
  s.requests.length = 0;
  await s.pull();
  expect(s.requests).toHaveLength(1);
  expect(s.kv(KEYS.fullAt)).toBe(String(s.state.clock));
});

test("a day the machine pruned opens no download, and its rows stay on the phone", async () => {
  const s = await setup();
  s.state.clock += DAY;
  const pruned = s.state.lines.filter((row) => row["timestamp"] < s.start + DAY).length;
  s.state.lines = s.state.lines.filter((row) => row["timestamp"] >= s.start + DAY);
  s.addToday(5);
  const before = s.fx.native.query("select count(*) as n from usage_events").get() as { n: number };
  await s.pull();
  expect(pruned).toBe(40);
  expect(s.windows()).toEqual([31]);
  expect(s.fx.native.query("select count(*) as n from usage_events").get()).toEqual({ n: before.n + 5 });
  await expectProven(s);
});

test("a row that moved to another day is followed there", async () => {
  const s = await setup();
  s.state.clock += DAY;
  s.state.lines = s.state.lines.map((row) => (row["dedup_key"] === "d5-3" ? { ...row, timestamp: s.start + 15 * DAY + 5 } : row));
  await s.pull();
  expect(s.windows()).toEqual([15, 5]);
  const id = liveEventId("sim", base.client, "d5-3");
  expect(s.fx.native.query("select occurred_at_ms as at from usage_events where event_id=?").get(id)).toEqual({ at: s.start + 15 * DAY + 5 });
  await expectProven(s);
});

test("a dropped connection resumes in the range it stopped in, and proves nothing before the end", async () => {
  const s = await setup();
  const held = s.kv(KEYS.digests);
  s.state.clock += DAY;
  for (const day of [3, 12, 20]) s.reprice(day, 2);
  const fullAt = s.kv(KEYS.fullAt);
  expect(await s.pull({ maxPages: 2 })).toMatchObject({ hasMore: true });
  expect(s.windows()).toEqual([20, 12]);
  s.state.down = true;
  expect(await s.pull({ pingRetryWindowMs: 0 })).toMatchObject({ state: "offline" });
  s.state.down = false;
  expect(s.kv(KEYS.fullAt)).toBe(fullAt);
  expect(Object.keys(JSON.parse(s.kv(KEYS.digests)!)).length).toBeLessThan(Object.keys(JSON.parse(held!)).length);
  expect(await s.pull({ continuation: true })).toMatchObject({ state: "live", hasMore: false });
  expect(s.windows()).toEqual([20, 12, 3]);
  await expectProven(s);
});

test("saved progress reads as the whole window to an app that does not know the ranges", async () => {
  const s = await setup();
  s.state.clock += DAY;
  for (const day of [3, 12, 20]) s.reprice(day, 2);
  await s.pull({ maxPages: 1 });
  const saved = JSON.parse(s.kv(KEYS.progress)!);
  expect(saved.days.ranges).toHaveLength(2);
  // The previous version ignores `days` and continues from `since`/`cursor`.
  delete saved.days;
  s.fx.native.query("update kv set value=? where key=?").run(JSON.stringify(saved), KEYS.progress);
  s.requests.length = 0;
  await s.pull();
  expect(new Set(s.windows())).toEqual(new Set([3]));
  expect(s.requests).toHaveLength(Math.ceil((27 * 40) / 50));
  await expectProven(s);
});

test("an expired snapshot, one that moved and a rejected cursor fall back to the single window", async () => {
  // Expired while a plan was half done.
  let s = await setup();
  s.state.clock += DAY;
  for (const day of [3, 20]) s.reprice(day, 2);
  await s.pull({ maxPages: 1 });
  await s.rescan(4);
  s.requests.length = 0;
  await s.pull();
  expect(new Set(s.windows().slice(1))).toEqual(new Set([3]));
  expect(s.wrong()).toBe(0);
  // Pages from another snapshot than the digests: the digests are not kept.
  expect(JSON.parse(s.kv(KEYS.digests)!)).not.toEqual(await s.machineDigests());
  expect(s.kv(KEYS.hash)).toBeNull();

  // Rescanned between the digest list and the first page: the pages still
  // come from the snapshot the digests describe, so the proof holds for it.
  s = await setup();
  s.state.clock += DAY;
  for (const day of [3, 20]) s.reprice(day, 2);
  const at = s.state.clock;
  const digests = await s.machineDigests();
  s.state.after = async (url) => {
    if (url.pathname === "/live/digests") await s.rescan();
  };
  await s.pull();
  s.state.after = async () => {};
  expect(s.windows()).toEqual([20, 3]);
  expect(JSON.parse(s.kv(KEYS.digests)!)).toEqual(digests);
  expect(Number(s.kv("direct_since_v3_direct-sim"))).toBe(at);

  // A reporter whose cursors look different.
  s = await setup();
  s.state.clock += DAY;
  for (const day of [3, 20]) s.reprice(day, 2);
  s.state.reject = 400;
  const first = await s.pull({ maxPages: 1 });
  expect(first).toMatchObject({ state: "live", hasMore: true });
  expect(s.windows()).toEqual([20, 3]);
  s.state.reject = 0;
  await s.pull();
  await expectProven(s);
});

test("days rewritten since the last completed reconciliation are downloaded even when the machine goes back", async () => {
  const s = await setup();
  s.state.clock += DAY;
  s.addToday(5);
  for (const day of [3, 20]) s.reprice(day, 0);
  // The snapshot expires mid-way, so the outage prices land on the phone
  // while the digests from before the outage stay.
  await s.pull({ maxPages: 1 });
  await s.rescan(4);
  await s.pull();
  expect(s.wrong()).toBe(0);
  expect(s.kv(KEYS.progress)).toBeNull();
  for (const day of [3, 20]) s.reprice(day, 1);
  s.state.clock += DAY;
  await s.pull();
  expect(s.wrong()).toBe(0);
});

test("a row that moves to another day and back is followed both ways", async () => {
  const s = await setup();
  const moveTo = (at: number) => {
    s.state.lines = s.state.lines.map((row) => (row["dedup_key"] === "d5-3" ? { ...row, timestamp: at } : row));
  };
  const at = () => (s.fx.native.query("select occurred_at_ms as at from usage_events where event_id=?").get(liveEventId("sim", base.client, "d5-3")) as { at: number }).at;
  const home = s.state.lines.find((row) => row["dedup_key"] === "d5-3")!["timestamp"];
  s.state.clock += DAY;
  s.addToday(5);
  moveTo(s.start + 15 * DAY + 5);
  s.reprice(20, 2);
  // Reaches the phone, but the snapshot expires before anything is proven.
  await s.pull({ maxPages: 1 });
  await s.rescan(4);
  await s.pull();
  expect(at()).toBe(s.start + 15 * DAY + 5);
  moveTo(home);
  s.state.clock += DAY;
  await s.pull();
  expect(at()).toBe(home);
  expect(s.wrong()).toBe(0);
});

test("the epoch's first day is a day like any other", async () => {
  const s = await setup();
  for (const [key, timestamp] of [["e0", 1], ["e1", DAY - 1], ["e2", DAY]] as const)
    s.state.lines.unshift({ ...base, dedup_key: key, timestamp, cost: 1 });
  s.state.clock += DAY;
  await s.pull();
  await expectProven(s);
  s.state.clock += DAY;
  s.state.lines = s.state.lines.map((row) => (row["dedup_key"] === "e0" ? { ...row, cost: 3 } : row));
  s.addToday(5);
  s.requests.length = 0;
  await s.pull();
  expect(s.requests.map((url) => url.searchParams.get("since"))).toEqual([String(s.start + 32 * DAY), "0"]);
  await expectProven(s);
});

test("a changed day that disappears between the digests and its page", async () => {
  // Still on the snapshot the digests describe: the page has the rows.
  let s = await setup();
  const drop = (day: number) => {
    s.state.lines = s.state.lines.filter((row) => row["timestamp"] < s.start + day * DAY || row["timestamp"] >= s.start + (day + 1) * DAY);
  };
  s.state.clock += DAY;
  s.reprice(3, 2);
  s.reprice(20, 2);
  s.state.after = async (url) => {
    if (url.pathname !== "/live/digests") return;
    drop(3);
    await s.rescan();
  };
  expect(await s.pull()).toMatchObject({ state: "live", hasMore: false });
  s.state.after = async () => {};
  expect(s.windows()).toEqual([20, 3]);
  s.state.clock += DAY;
  await s.pull();
  await expectProven(s);

  // Snapshot gone too, and with it every row since: the window comes back
  // empty, which proves nothing, so the reconciliation stays due.
  s = await setup();
  s.state.clock += DAY;
  s.reprice(3, 2);
  s.reprice(29, 2);
  const fullAt = s.kv(KEYS.fullAt);
  await s.pull({ maxPages: 1 });
  s.state.lines = s.state.lines.filter((row) => row["timestamp"] < s.start + 3 * DAY);
  for (let i = 0; i < 4; i++) {
    s.state.clock += 31_000;
    s.state.lines[0] = { ...s.state.lines[0]!, cost: 5 + i };
    s.state.after = async () => {};
    await s.machineDigests();
  }
  await s.pull();
  expect(s.kv(KEYS.fullAt)).toBe(fullAt);
  await s.pull();
  await expectProven(s);
});

test("a page cut by its size instead of its row limit continues the range", async () => {
  const s = await setup();
  s.state.clock += DAY;
  // 40 rows of 300 KB: about 13 fit the reporter's 4 MB, inside and exactly at a range's end.
  s.state.lines = s.state.lines.map((row) => (String(row["dedup_key"]).startsWith("d3-") ? { ...row, cost: 2, session_title: "x".repeat(300_000) } : row));
  s.reprice(20, 2);
  await s.pull({ maxPages: 2 });
  await s.pull();
  expect(s.windows()[0]).toBe(20);
  expect(s.windows().slice(1).length).toBeGreaterThanOrEqual(4);
  expect(new Set(s.windows().slice(1))).toEqual(new Set([3]));
  await expectProven(s);
});

test("an explicit full refresh starts from zero in the middle of a plan", async () => {
  const s = await setup();
  s.state.clock += DAY;
  for (const day of [3, 20]) s.reprice(day, 2);
  await s.pull({ maxPages: 1 });
  s.requests.length = 0;
  await s.pull({ full: true });
  expect(new Set(s.requests.map((url) => url.searchParams.get("since")))).toEqual(new Set(["0"]));
  expect(s.requests).toHaveLength(24);
  await expectProven(s);
});
