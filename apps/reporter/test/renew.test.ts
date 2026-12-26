/** Refreshes of a warm snapshot: who gets a new scan, and how many there are. */
import { expect, test } from "bun:test";
import { configSchema } from "../src/config.js";
import { createLiveFetch } from "../src/serve.js";
import { MachineSnapshots } from "../src/snapshots.js";

const PIN = "0.0.1-renew";
const config = configSchema.parse({ environmentSlug: "renew", environmentName: "renew", osKind: "wsl", tokscalePin: PIN });

/** A warm store with its request handler. Its timer never fires, so every scan
 * was asked for. Scan n returns row kn. */
async function warm(options: { realClock?: boolean; scanMs?: number } = {}) {
  const state = { time: 1_000_000_000, scans: 0, fail: false, hold: null as Promise<void> | null };
  const now = options.realClock ? Date.now : () => state.time;
  const snapshots = new MachineSnapshots(PIN, {
    now, check: async () => PIN,
    scan: async () => {
      const n = ++state.scans;
      if (options.scanMs) await Bun.sleep(options.scanMs);
      if (state.hold) await state.hold;
      if (state.fail) throw new Error("exporter crashed");
      return JSON.stringify({
        client: "codex", provider_id: "openai", model_id: "m", session_id: "s", timestamp: 1_725_599_000_000,
        date: "2024-09-06", tokens: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0 },
        cost: 0, cost_source: "estimated", dedup_key: `k${n}`,
      });
    },
  });
  const stop = snapshots.keepWarm(1_000_000);
  await snapshots.get();
  const handler = createLiveFetch({ config, snapshots, now });
  const ask = async (path: string) => {
    const response = await handler(new Request(`http://m${path}`));
    const body = (await response.json()) as { serverNowMs: number; error?: string; events?: { dedupKey: string }[] };
    return { status: response.status, aged: response.headers.has("x-burn-aged"), key: body.events?.[0]?.dedupKey, body };
  };
  /** Ping, then events as the phone asks for them. */
  const refresh = async () => {
    const after = (await ask("/ping")).body.serverNowMs;
    return { after, ...(await ask(`/live/events?since=0&limit=10&aged=ok&after=${after}`)) };
  };
  const followUp = (after: number) => ask(`/live/events?since=0&limit=1&after=${after}`);
  const hold = () => {
    let release = () => {};
    state.hold = new Promise((resolve) => (release = () => { state.hold = null; resolve(); }));
    return release;
  };
  return { state, snapshots, stop, ask, refresh, followUp, hold };
}
const settled = (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => true, () => true), Bun.sleep(20).then(() => false)]);

test("a refresh is answered at once and starts the scan its follow-up waits for", async () => {
  const w = await warm();
  w.state.time += 2_000;
  const release = w.hold();
  const first = await w.refresh();
  expect(first).toMatchObject({ aged: true, key: "k1" });
  const followUp = w.followUp(first.after);
  expect(await settled(followUp)).toBe(false);
  expect(w.state.scans).toBe(2);
  // Everyone else is served as before, while it runs and without waiting.
  expect(await w.ask("/live/events?since=0&limit=10")).toMatchObject({ aged: false, key: "k1" });
  release();
  expect(await followUp).toMatchObject({ aged: false, key: "k2" });
  // Neither the follow-up, its pull, nor pings ask for more.
  await w.followUp(first.after);
  await w.ask("/live/events?since=0&limit=10");
  for (let i = 0; i < 5; i++) await w.ask("/ping");
  expect(w.state.scans).toBe(2);
  w.stop();
});

test("requests without the marks start nothing, and digests are marked like events", async () => {
  const w = await warm();
  w.state.time += 20_000;
  for (const path of ["/ping", "/live/events?since=0", "/live/events?since=0&aged=ok", "/live/digests", "/live/digests?aged=ok"])
    expect((await w.ask(path)).aged).toBe(false);
  expect(w.state.scans).toBe(1);
  expect((await w.ask(`/live/digests?aged=ok&after=${w.state.time}`)).aged).toBe(true);
  expect(w.state.scans).toBe(2);
  expect((await w.ask("/live/events?aged=ok&after=soon")).status).toBe(400);
  w.stop();
});

test("a scan already running when the refresh began does not satisfy its follow-up", async () => {
  const w = await warm();
  w.state.time += 2_000;
  const release = w.hold();
  await w.refresh();
  w.state.time += 200;
  const second = await w.refresh();
  expect(second).toMatchObject({ aged: true, key: "k1" });
  const followUp = w.followUp(second.after);
  release();
  expect(await followUp).toMatchObject({ key: "k3" });
  expect(w.state.scans).toBe(3);
  w.stop();
});

test("constant refreshing by several phones leaves the exporter mostly idle and ends with them", async () => {
  const w = await warm({ realClock: true, scanMs: 50 });
  const until = Date.now() + 2_500;
  let refreshes = 0;
  const phone = async () => {
    while (Date.now() < until) {
      refreshes++;
      const { after } = await w.refresh();
      void w.followUp(after).catch(() => {});
      await Bun.sleep(20);
    }
    return w.refresh();
  };
  const last = await Promise.all([phone(), phone(), phone()]);
  expect(refreshes).toBeGreaterThan(100);
  // One a second at most, and one more for the last refreshes.
  expect(w.state.scans).toBeLessThanOrEqual(5);
  const { key } = await w.followUp(Math.max(...last.map(({ after }) => after)));
  expect(key).toBe(`k${w.state.scans}`);
  const { scans } = w.state;
  await Bun.sleep(1_200);
  expect(w.state.scans).toBe(scans);
  w.stop();
});

test("a scan that fails behind a refresh reaches the follow-up and is not repeated by itself", async () => {
  const w = await warm();
  w.state.time += 2_000;
  const release = w.hold();
  w.state.fail = true;
  const { after } = await w.refresh();
  const followUp = w.followUp(after);
  release();
  expect(await followUp).toMatchObject({ status: 500, body: { error: "exporter crashed" } });
  await Bun.sleep(20);
  expect(w.state.scans).toBe(2);
  expect((await w.refresh()).status).toBe(500);
  w.state.fail = false;
  expect(await w.refresh()).toMatchObject({ aged: false, key: "k4" });
  w.stop();
});

test("a clock set back neither serves the old snapshot nor strands a follow-up", async () => {
  const w = await warm();
  w.state.time += 2_000;
  const { after } = await w.refresh();
  await w.followUp(after);
  w.state.time -= 3_600_000;
  // Its `after` now lies an hour ahead.
  expect(await w.followUp(after)).toMatchObject({ key: "k3" });
  w.state.time += 2_000;
  const next = await w.refresh();
  expect(next.aged).toBe(true);
  expect(await w.followUp(next.after)).toMatchObject({ key: "k4" });
  w.stop();
});

test("stopping the daemon releases a follow-up waiting for a due scan", async () => {
  const w = await warm();
  w.state.time += 100;
  const { after } = await w.refresh();
  const followUp = w.followUp(after);
  expect(await settled(followUp)).toBe(false);
  w.stop();
  expect((await followUp).status).toBe(200);
});
