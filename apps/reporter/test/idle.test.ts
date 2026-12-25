import { expect, spyOn, test } from "bun:test";
import { configSchema } from "../src/config.js";
import { PeerDirectory, PROBE_HEADERS } from "../src/peers.js";
import { createLiveFetch, superviseLiveServer } from "../src/serve.js";
import { DEMAND_WINDOW_MS, IDLE_REFRESH_MS, MachineSnapshots, snapshotsFor } from "../src/snapshots.js";

const PIN = "0.0.1-idle";
const row = (key: string) =>
  JSON.stringify({
    client: "codex", provider_id: "openai", model_id: "m", session_id: "s", timestamp: 1_725_599_000_000,
    date: "2024-09-06", tokens: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0 },
    cost: 0, cost_source: "estimated", dedup_key: key,
  });

/** A warm store on a fake clock. Its timer ticks every 5 ms of real time;
 * `advance` moves the clock and lets the timer notice. Scan n returns row kn. */
async function warmStore() {
  const state = { time: 1_000_000_000, scans: 0, fail: false, hold: null as Promise<void> | null };
  const snapshots = new MachineSnapshots(PIN, {
    now: () => state.time, check: async () => PIN,
    scan: async () => {
      const n = ++state.scans;
      if (state.hold) await state.hold;
      if (state.fail) throw new Error("exporter crashed");
      return row(`k${n}`);
    },
  });
  const stop = snapshots.keepWarm(5);
  await Bun.sleep(5);
  const advance = async (ms: number) => { state.time += ms; await Bun.sleep(15); };
  const key = async (read: Promise<{ events: { dedupKey: string }[] }>) => (await read).events[0]!.dedupKey;
  /** Holds scans until the returned function is called. */
  const hold = () => {
    let release = () => {};
    state.hold = new Promise((resolve) => (release = () => { state.hold = null; resolve(); }));
    return release;
  };
  return { state, snapshots, stop, advance, key, hold };
}
const settled = async (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => true, () => true), Bun.sleep(10).then(() => false)]);

test("scans every TTL while a phone asks, then every five minutes", async () => {
  const { state, snapshots, stop, advance } = await warmStore();
  expect(state.scans).toBe(1);
  snapshots.wake();
  for (let t = 0; t < DEMAND_WINDOW_MS; t += 31_000) await advance(31_000);
  // The last step lands past the window, so it does not scan.
  expect(state.scans).toBe(1 + Math.floor(DEMAND_WINDOW_MS / 31_000));
  const active = state.scans;
  for (let i = 0; i < 8; i++) await advance(31_000);
  expect(state.scans).toBe(active);
  await advance(IDLE_REFRESH_MS - 8 * 31_000);
  expect(state.scans).toBe(active + 1);
  stop();
});

test("the first pull after an idle spell gets a new scan, started by its ping", async () => {
  const { state, snapshots, stop, advance, key, hold } = await warmStore();
  await advance(IDLE_REFRESH_MS - 1);
  expect(state.scans).toBe(1);
  const release = hold();
  snapshots.wake();
  snapshots.wake();
  await Bun.sleep(1);
  expect(state.scans).toBe(2);
  const [events, digests] = [snapshots.get(), snapshots.get()];
  expect(await settled(events)).toBe(false);
  release();
  expect(await key(events)).toBe("k2");
  expect(await key(digests)).toBe("k2");
  expect(state.scans).toBe(2);
  // From here on the normal cadence: answers are immediate again.
  const next = hold();
  await advance(31_000);
  expect(state.scans).toBe(3);
  expect(await key(snapshots.get())).toBe("k2");
  next();
  stop();
});

test("an idle snapshot within the normal cadence's age is still answered at once", async () => {
  const { state, snapshots, stop, advance, key, hold } = await warmStore();
  await advance(30_004);
  expect(state.scans).toBe(1);
  const release = hold();
  snapshots.wake();
  expect(await key(snapshots.get())).toBe("k1");
  release();
  stop();
});

test("a pull dropped after its ping leaves the new snapshot for the next one", async () => {
  const { state, snapshots, stop, advance, key } = await warmStore();
  await advance(200_000);
  snapshots.wake();
  await Bun.sleep(5);
  // No event request came. The retry finds the finished scan.
  expect(state.scans).toBe(2);
  await advance(5_000);
  snapshots.wake();
  expect(await key(snapshots.get())).toBe("k2");
  expect(state.scans).toBe(2);
  stop();
});

test("an event request without a ping before it does not get idle data either", async () => {
  const { snapshots, stop, advance, key } = await warmStore();
  await advance(200_000);
  expect(await key(snapshots.get())).toBe("k2");
  stop();
});

test("a scan failing on wake-up or while idle reaches the phone, and recovers", async () => {
  const { state, snapshots, stop, advance, key } = await warmStore();
  state.fail = true;
  await advance(200_000);
  snapshots.wake();
  await expect(snapshots.get()).rejects.toThrow("exporter crashed");
  // Still failing at the next request: another attempt, never the old rows.
  await expect(snapshots.get()).rejects.toThrow("exporter crashed");
  state.fail = false;
  expect(await key(snapshots.get())).toBe(`k${state.scans}`);
  // The timer's own idle scan fails: the next pull is told as well.
  await advance(DEMAND_WINDOW_MS + 1);
  state.fail = true;
  await advance(IDLE_REFRESH_MS);
  snapshots.wake();
  await expect(snapshots.get()).rejects.toThrow("exporter crashed");
  state.fail = false;
  expect(await key(snapshots.get())).toBe(`k${state.scans}`);
  stop();
});

test("a clock set back while idle rescans instead of trusting the old age", async () => {
  const { state, snapshots, stop, advance, key } = await warmStore();
  snapshots.wake();
  await advance(-3_600_000);
  expect(state.scans).toBe(2);
  // The last request now lies in the future: idle, and still never stale.
  await advance(200_000);
  expect(state.scans).toBe(2);
  snapshots.wake();
  expect(await key(snapshots.get())).toBe("k3");
  stop();
});

test("a snapshot found aged by a wake stays unusable if the clock then steps back", async () => {
  const { state, snapshots, stop, advance, key, hold } = await warmStore();
  await advance(200_000);
  const release = hold();
  snapshots.wake();
  state.time -= 190_000;
  const events = snapshots.get();
  expect(await settled(events)).toBe(false);
  release();
  expect(await key(events)).toBe("k2");
  stop();
});

test("a forced read after an idle spell runs its own scan", async () => {
  const { state, snapshots, stop, advance, key } = await warmStore();
  await advance(200_000);
  const forced = snapshots.get(true);
  // Another reader meanwhile waits too, rather than getting the aged rows.
  expect(await key(snapshots.get())).toBe("k2");
  expect(await key(forced)).toBe("k2");
  await advance(200_000 + DEMAND_WINDOW_MS);
  const before = state.scans;
  await advance(200_000);
  // After a ping the unforced scan runs first; the forced one never joins it.
  snapshots.wake();
  expect(await key(snapshots.get(true))).toBe(`k${before + 2}`);
  stop();
});

test("only a phone's ping counts: other reporters, the self-check and pair do not", async () => {
  const config = configSchema.parse({ environmentSlug: "idle", environmentName: "idle", osKind: "wsl", tokscalePin: PIN });
  const wake = spyOn(snapshotsFor(config).events, "wake").mockImplementation(() => {});
  const handler = createLiveFetch({ config });
  await handler(new Request("http://m/ping", { headers: PROBE_HEADERS }));
  expect(wake).toHaveBeenCalledTimes(0);

  const directory = new PeerDirectory(8787, {
    listPeers: async () => ["100.64.0.2"],
    fetchImpl: ((url: string, init: RequestInit) => handler(new Request(url, init))) as unknown as typeof fetch,
  });
  expect((await directory.list()).map((peer) => peer.slug)).toEqual(["idle"]);
  expect(wake).toHaveBeenCalledTimes(0);

  // The listener's real self-check, over HTTP.
  let pings = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => { pings++; return handler(req); } });
  const url = `http://127.0.0.1:${server.port}`;
  const live = await superviseLiveServer(config, {
    detect: async () => "127.0.0.1", pollMs: 5,
    start: async () => ({ hostname: "127.0.0.1", port: server.port!, url, stop() {} }),
  });
  while (pings < 2) await Bun.sleep(5);
  live.stop();
  expect(wake).toHaveBeenCalledTimes(0);

  await fetch(`${url}/ping`);
  expect(wake).toHaveBeenCalledTimes(1);
  server.stop(true);
  wake.mockRestore();
});

test("only a request that allows it gets the aged snapshot, marked, while the scan runs", async () => {
  const { state, snapshots, stop, advance, hold } = await warmStore();
  const config = configSchema.parse({ environmentSlug: "idle", environmentName: "idle", osKind: "wsl", tokscalePin: PIN });
  const handler = createLiveFetch({ config, snapshots });
  const ask = async (path: string, headers: Record<string, string> = {}) => {
    const response = await handler(new Request(`http://m${path}`, { headers }));
    return { status: response.status, aged: response.headers.get("x-burn-aged"), etag: response.headers.get("etag"), body: response.status === 200 ? ((await response.json()) as any) : null }; // untyped JSON
  };
  // A page encoded while fresh must not lose or keep a mark later.
  const path = "/live/events?since=0&limit=10&aged=ok";
  const fresh = await ask(path);
  expect(fresh.aged).toBeNull();
  // Out of the demand window (the timer's idle scan), then 200 s more.
  await advance(DEMAND_WINDOW_MS + 1);
  expect(state.scans).toBe(2);
  await advance(200_000);
  expect(state.scans).toBe(2);
  const release = hold();
  const aged = await ask(path);
  expect(aged.aged).toBe("1");
  expect(aged.body.events[0].dedupKey).toBe("k2");
  expect(await ask(path, { "if-none-match": aged.etag! })).toMatchObject({ status: 304, aged: "1" });
  const digests = await ask("/live/digests?aged=ok");
  expect(digests.aged).toBe("1");
  expect(digests.body.snapshotId).toBe(aged.body.snapshotId);
  // Everyone else waits: older phones, and a forced read even if it says so.
  const waiting = [ask("/live/events?since=0&limit=10"), ask("/live/digests"), ask(`${path}&force=1`)];
  for (const request of waiting) expect(await settled(request)).toBe(false);
  release();
  const [events, , forced] = await Promise.all(waiting);
  expect(events!.aged).toBeNull();
  expect(events!.body.events[0].dedupKey).toBe("k3");
  expect(forced!.body.events[0].dedupKey).toBe("k4");
  expect((await ask(path)).aged).toBeNull();
  // A failed scan is reported, never papered over with the aged snapshot.
  await advance(DEMAND_WINDOW_MS + 1);
  state.fail = true;
  await advance(IDLE_REFRESH_MS);
  expect((await ask(path)).status).toBe(500);
  stop();
});
