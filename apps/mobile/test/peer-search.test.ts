import { afterEach, expect, test } from "bun:test";
import { addDirectMachine, discoverPeerMachines, type DiscoveredMachine } from "../src/lib/direct";
import { PeerSearch } from "../src/lib/peer-search";
import { mirrorFixture } from "./mirror-fixture";

const peer = (slug: string): DiscoveredMachine => ({ url: "http://100.64.0.9:8787", slug, displayName: slug, osKind: "linux" });
const slugs = (machines: DiscoveredMachine[]) => machines.map((machine) => machine.slug);

const servers: { stop: (force: boolean) => unknown }[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

/** A reporter on real HTTP whose /live/peers lists `peers`, fails or hangs. */
function reporter(slug: string, peers: string[] | "fails" | "hangs", delayMs = 0): string {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req) => {
      if (new URL(req.url).pathname === "/ping")
        return Response.json({
          protocol: 1, capabilities: ["peer-discovery"], slug, displayName: slug, hostGroup: null, osKind: "linux",
          reporterVersion: "0.1.0", tokscaleVersion: "4.21.0", exportSchema: 1, reportingTimezone: "UTC",
          sinceMs: 0, serverNowMs: Date.now(),
        });
      if (peers === "hangs") return new Promise<Response>(() => {});
      if (peers === "fails") return new Response("", { status: 502 });
      await Bun.sleep(delayMs);
      return Response.json({ peers: peers.map(peer) });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

async function registered(...urls: string[]) {
  const fx = mirrorFixture();
  for (const url of urls) await addDirectMachine(fx.db, url);
  return fx.db;
}

test("machines are offered as each registered one answers, not after the one that is off", async () => {
  const db = await registered(
    reporter("off", "hangs"), reporter("broken", "fails"),
    // Lists itself-registered siblings and, second, a machine already offered.
    reporter("fast", ["off", "b", "a"]), reporter("slow", ["fast", "a", "c"], 60),
  );
  const started = performance.now();
  const seen: { slugs: string[]; at: number }[] = [];
  const all = await discoverPeerMachines(db, {
    timeoutMs: 600,
    onFound: (machines) => seen.push({ slugs: slugs(machines), at: performance.now() - started }),
  });
  expect(seen.map((entry) => entry.slugs)).toEqual([["a", "b"], ["c"]]);
  expect(seen[1]!.at).toBeLessThan(500);
  // The search itself still gives the silent machine its time, then ends.
  expect(performance.now() - started).toBeGreaterThanOrEqual(590);
  expect(slugs(all)).toEqual(["a", "b", "c"]);
});

/** A discover whose answers the test releases by hand. */
function manual() {
  const runs: { found: (...names: string[]) => void; end: (error?: Error) => void }[] = [];
  const states: [string[], boolean][] = [];
  const search = new PeerSearch(
    (onFound) => new Promise<void>((resolve, reject) => {
      runs.push({ found: (...names) => onFound(names.map(peer)), end: (error) => (error ? reject(error) : resolve()) });
    }),
    (found, looking) => states.push([slugs(found), looking]),
  );
  return { search, runs, states, last: () => states.at(-1) };
}

test("later finds go above the rows already shown, without duplicates", async () => {
  const { search, runs, states, last } = manual();
  const ended = search.search();
  expect(last()).toEqual([[], true]);
  runs[0]!.found("b", "c");
  runs[0]!.found("c", "a");
  expect(last()).toEqual([["a", "b", "c"], true]);
  const before = states.length;
  runs[0]!.found("b");
  expect(states).toHaveLength(before);
  runs[0]!.end();
  expect(await ended).toBe(false);
  expect(last()).toEqual([["a", "b", "c"], false]);
});

test("a search that finds nothing or fails ends, and says so", async () => {
  const { search, runs, last } = manual();
  for (const error of [undefined, new Error("no database")]) {
    const ended = search.search();
    runs.at(-1)!.end(error);
    expect(await ended).toBe(true);
    expect(last()).toEqual([[], false]);
  }
});

test("a registered machine leaves the list and an older search cannot bring it back or end the newer one", async () => {
  const { search, runs, last } = manual();
  const first = search.search();
  runs[0]!.found("a", "b");
  search.registered({ slug: "a" });
  const second = search.search();
  expect(last()).toEqual([["b"], true]);
  runs[0]!.found("a", "c");
  runs[0]!.end();
  expect(await first).toBe(false);
  expect(last()).toEqual([["c", "b"], true]);
  search.registered({ slug: "b" });
  search.registered({ slug: "c" });
  runs[1]!.end();
  expect(await second).toBe(true);
  expect(last()).toEqual([[], false]);
});

test("a closed sheet hears nothing more", async () => {
  const { search, runs, states } = manual();
  const ended = search.search();
  search.close();
  const before = states.length;
  runs[0]!.found("a");
  runs[0]!.end();
  expect(await ended).toBe(false);
  expect(states).toHaveLength(before);
});
