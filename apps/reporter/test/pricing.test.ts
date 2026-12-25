/** Price lists refresh beside the scans: schedule, backoff, old exporters, and a real daemon with a stub exporter. */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema } from "../src/config";
import { PriceRefresher } from "../src/pricing";
import { startLiveServer } from "../src/serve";

const MINUTE = 60_000;

function harness(options: { supported?: boolean } = {}) {
  const state = { clock: 1_790_000_000_000, runs: 0, supported: options.supported ?? true, fail: null as string | null, attended: [] as boolean[], reports: [] as string[] };
  const refresher = new PriceRefresher({
    now: () => state.clock,
    tickMs: 3_600_000,
    supported: async () => state.supported,
    refresh: async () => {
      state.runs++;
      if (state.fail) throw new Error(state.fail);
    },
    attend: (active) => state.attended.push(active),
  });
  const after = async (minutes: number) => {
    state.clock += minutes * MINUTE;
    await refresher.tick((message) => state.reports.push(message));
    return state.runs;
  };
  return { state, refresher, after };
}

describe("price refresh schedule", () => {
  test("runs about hourly, and at once after the clock was set back", async () => {
    const { after } = harness();
    expect(await after(0)).toBe(1);
    expect(await after(60)).toBe(1);
    expect(await after(1)).toBe(2);
    expect(await after(-600)).toBe(3);
  });

  test("backs off after failures, reports each message once and recovers", async () => {
    const { state, after } = harness();
    state.fail = "pricing-litellm.json: timed out";
    await after(0);
    for (const wait of [5, 10, 20, 40, 61, 61]) {
      const runs = state.runs;
      expect(await after(wait - 1)).toBe(runs);
      expect(await after(1)).toBe(runs + 1);
    }
    expect(state.reports).toEqual(["pricing-litellm.json: timed out"]);
    state.fail = null;
    const recovered = await after(61);
    state.fail = "again";
    expect(await after(61)).toBe(recovered + 1);
    // Back to the shortest wait after a success.
    expect(await after(5)).toBe(recovered + 2);
  });

  test("never overlaps itself, and stopping aborts the download", async () => {
    let runs = 0;
    let aborted = false;
    const refresher = new PriceRefresher({
      supported: async () => true,
      attend: () => {},
      refresh: (signal) => {
        runs++;
        return new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }));
      },
    });
    const reports: string[] = [];
    const stop = refresher.start(Promise.resolve(), (message) => reports.push(message));
    await Bun.sleep(5);
    await refresher.tick();
    await refresher.tick();
    expect(runs).toBe(1);
    stop();
    await Bun.sleep(5);
    expect(aborted).toBe(true);
    expect(reports).toEqual([]);
    // The next listener starts over instead of waiting an hour.
    const again = refresher.start(Promise.resolve());
    await Bun.sleep(5);
    expect(runs).toBe(2);
    again();
  });

  test("an exporter without the capability is left alone until it is replaced", async () => {
    const { state, after } = harness({ supported: false });
    expect(await after(0)).toBe(0);
    state.supported = true;
    expect(await after(4)).toBe(0);
    expect(await after(1)).toBe(1);
  });

  test("a rebind overlaps two listeners without a second round, and only the last one releases it", async () => {
    const { state, refresher } = harness();
    const first = refresher.start(Promise.resolve());
    await Bun.sleep(5);
    const second = refresher.start(Promise.resolve());
    await Bun.sleep(5);
    first();
    first();
    expect(state.attended).toEqual([true, true]);
    second();
    expect(state.attended).toEqual([true, true, false]);
    expect(state.runs).toBe(1);
  });

  test("the first round waits for the first scan, even a failed one", async () => {
    const { state, refresher } = harness();
    let fail!: (err: Error) => void;
    const stop = refresher.start(new Promise((_, reject) => { fail = reject; }));
    await Bun.sleep(5);
    expect(state.runs).toBe(0);
    fail(new Error("scan failed"));
    await Bun.sleep(5);
    expect(state.runs).toBe(1);
    stop();
  });
});

describe.skipIf(platform() === "win32")("a daemon", () => {
  /** Stub exporter logging its calls; `capability` decides which generation it is. */
  async function daemonCalls(capability: string, wanted: string[]): Promise<string[]> {
    const dir = mkdtempSync(join(tmpdir(), "burn-pricing-"));
    const log = join(dir, "calls");
    const bin = join(dir, "burn-events");
    writeFileSync(
      bin,
      `#!/bin/sh
case "$1" in
  --version) echo "burn-events 4.21.0"; exit;;
  --capabilities) echo '{"protocol":2,"tokscale_version":"4.21.0","capabilities":["fingerprint-v1"${capability}]}'; exit;;
  --fingerprint) echo ${"a".repeat(64)}; exit;;
esac
echo "\${1:-scan} pricing=\${BURN_PRICING:-unset}" >> "${log}"
`,
    );
    chmodSync(bin, 0o755);
    const previous = process.env["BURN_EVENTS_BIN"];
    process.env["BURN_EVENTS_BIN"] = bin;
    const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const config = configSchema.parse({ environmentSlug: "box", environmentName: "Box", osKind: "wsl", tokscalePin: "4.21.0" });
    const { snapshotsFor } = await import("../src/snapshots");
    const server = await startLiveServer(config, { bind: "127.0.0.1", port: 0, peerDiscovery: false });
    try {
      await snapshotsFor(config).events.get(true);
      for (let i = 0; i < 100 && !wanted.every((call) => calls().includes(call)); i++) await Bun.sleep(20);
      return calls();
    } finally {
      server.stop();
      if (previous === undefined) delete process.env["BURN_EVENTS_BIN"];
      else process.env["BURN_EVENTS_BIN"] = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("scans from cached prices and refreshes them in a separate process", async () => {
    const calls = await daemonCalls(',"pricing-refresh-v1"', ["scan pricing=cached", "--refresh-pricing pricing=unset"]);
    expect(calls).toContain("scan pricing=cached");
    expect(calls.filter((call) => call.startsWith("--refresh-pricing"))).toHaveLength(1);
    // The first scan came first: it may be downloading the lists itself.
    expect(calls[0]).toBe("scan pricing=cached");
  });

  test("never asks an older exporter for a refresh", async () => {
    const calls = await daemonCalls("", ["scan pricing=cached"]);
    await Bun.sleep(100);
    expect(calls).toContain("scan pricing=cached");
    expect(calls.some((call) => call.startsWith("--refresh-pricing"))).toBe(false);
  });
});
