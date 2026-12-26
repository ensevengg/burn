/** Which machine is which (ADR 0007): a permanent id per installation, and a
 * question instead of a silent merge when two machines have one name. */
import { expect, test } from "bun:test";
import type { LiveApi, LivePing, MachineEventInput } from "@burn/sync-api";
import {
  addDirectMachine, discoverPeerMachines, listDirectMachines, pullDirectFromMachines, SameNameError,
} from "../src/lib/direct";
import { PeerSearch } from "../src/lib/peer-search";
import { mirrorFixture } from "./mirror-fixture";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";

function event(dedupKey: string, occurredAtMs: number): MachineEventInput {
  return {
    client: "claude", providerId: "anthropic", modelId: "m", sessionId: "s", sessionTitle: null, workspaceKey: null,
    workspaceLabel: null, agent: null, occurredAtMs, sourceOffsetMinutes: 0, sourceTimezone: "UTC", sourceLocalDate: null,
    inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, messageCount: 1,
    isTurnStart: false, durationMs: null, cost: "1", costSource: "estimated", costIsComplete: true,
    modelAttributionConflicted: false, parserVersion: "tokscale-4.21.0", dedupKey,
  };
}

/** Machines by address; each is what answers there right now. */
function network() {
  let clock = Date.UTC(2026, 11, 26);
  const at: Record<string, { slug: string; name?: string; installId?: string; events?: MachineEventInput[]; peers?: LivePing[] }> = {};
  const sinces: Record<string, (number | null)[]> = {};
  const apiFor = (url: string): LiveApi => ({
    ping: async () => {
      const machine = at[url];
      if (!machine) throw new Error("offline");
      return {
        protocol: 1, slug: machine.slug, displayName: machine.name ?? machine.slug, hostGroup: null, osKind: "linux",
        reporterVersion: "0.1.0", tokscaleVersion: "4.21.0", exportSchema: 1, reportingTimezone: "UTC", sinceMs: 0,
        serverNowMs: clock, ...(machine.installId === undefined ? {} : { installId: machine.installId }),
      };
    },
    events: async (since) => {
      (sinces[url] ??= []).push(since);
      return {
        slug: at[url]!.slug, sinceMs: since, generatedAt: new Date(clock).toISOString(), scanStartedAtMs: clock,
        events: (at[url]!.events ?? []).filter((row) => row.occurredAtMs >= (since ?? 0)),
      };
    },
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    peers: async () => ({
      peers: Object.entries(at).filter(([other]) => other !== url).map(([other, machine]) => ({
        url: other, slug: machine.slug, displayName: machine.name ?? machine.slug, osKind: "linux" as const,
        ...(machine.installId === undefined ? {} : { installId: machine.installId }),
      })),
    }),
  });
  const fx = mirrorFixture();
  return {
    fx, at, sinces,
    add: (url: string, as?: string) =>
      addDirectMachine(fx.db, url, { apiFor, now: () => clock, ...(as === undefined ? {} : { as }) }),
    pull: async () => {
      clock += 60_000;
      return pullDirectFromMachines(fx.db, { apiFor, now: () => clock, pingRetryWindowMs: 0 });
    },
    discover: () => discoverPeerMachines(fx.db, { apiFor }),
    machines: async () =>
      (await listDirectMachines(fx.db)).map((m) => ({ slug: m.slug, name: m.displayName, url: m.baseUrl, installId: m.installId })),
    rows: async () =>
      fx.db.getAllAsync<{ slug: string; n: number }>(
        "select e.slug, count(*) as n from usage_events u join environments e on e.id = u.environment_id group by 1 order by 1",
      ),
  };
}

const clashOf = async (adding: Promise<unknown>): Promise<SameNameError> => {
  const outcome = await adding.then(() => null, (err: unknown) => err);
  expect(outcome).toBeInstanceOf(SameNameError);
  return outcome as SameNameError;
};

test("a second machine with the same name is asked about, then kept apart", async () => {
  const net = network();
  net.at["http://one"] = { slug: "nerve", name: "Nerve", installId: A, events: [event("same-key", 1), event("only-one", 2)] };
  net.at["http://two"] = { slug: "nerve", name: "Nerve", installId: B, events: [event("same-key", 1)] };
  await net.add("http://one");
  await net.pull();

  const clash = await clashOf(net.add("http://two"));
  expect(clash.canAddAsNew).toBe(true);
  expect(clash.machines).toEqual([{ id: "direct-nerve", displayName: "Nerve" }]);
  // Asking changed nothing.
  expect(await net.machines()).toEqual([{ slug: "nerve", name: "Nerve", url: "http://one", installId: A }]);

  expect(await net.add("http://two", "new")).toMatchObject({ id: "direct-nerve-2", displayName: "Nerve (2)", installId: B });
  const statuses = await net.pull();
  expect(statuses.map((status) => status.state)).toEqual(["live", "live"]);
  // A message both happen to hold is counted for each, like for any two machines.
  expect(await net.rows()).toEqual([{ slug: "nerve", n: 2 }, { slug: "nerve-2", n: 1 }]);

  // Both are now recognized without a question, at any address.
  net.at["http://two.moved"] = net.at["http://two"]!;
  await net.add("http://two.moved");
  await net.add("http://one");
  expect(await net.machines()).toEqual([
    { slug: "nerve", name: "Nerve", url: "http://one", installId: A },
    { slug: "nerve-2", name: "Nerve (2)", url: "http://two.moved", installId: B },
  ]);
});

test("a machine truly called name-2 is not mistaken for the second one", async () => {
  const net = network();
  net.at["http://one"] = { slug: "nerve", installId: A };
  net.at["http://two"] = { slug: "nerve", installId: B };
  net.at["http://three"] = { slug: "nerve-2", installId: C };
  await net.add("http://one");
  await net.add("http://two", "new");
  await net.add("http://three");
  expect((await net.machines()).map((m) => [m.slug, m.installId])).toEqual([["nerve", A], ["nerve-2", B], ["nerve-2-2", C]]);
  expect((await net.pull()).map((status) => status.state)).toEqual(["live", "live", "live"]);
});

test("a reinstalled machine stops syncing until the owner says it is the same one", async () => {
  const net = network();
  net.at["http://one"] = { slug: "nerve", name: "Nerve", installId: A, events: [event("old", 1)] };
  await net.add("http://one");
  await net.pull();
  net.at["http://one"] = { slug: "nerve", name: "Nerve", installId: B, events: [event("restored", 2)] };

  const [skipped] = await net.pull();
  expect(skipped!.state).toBe("skipped");
  expect(skipped!.error).toContain("add the machine again");
  expect(await net.rows()).toEqual([{ slug: "nerve", n: 1 }]);

  const clash = await clashOf(net.add("http://one"));
  await net.add("http://one", clash.machines[0]!.id);
  expect((await net.pull())[0]!.state).toBe("live");
  // The history continues, and older rows it brought back are read too.
  expect(await net.rows()).toEqual([{ slug: "nerve", n: 2 }]);
  expect(net.sinces["http://one"]).toEqual([0, 0]);
});

test("a machine already registered takes its id on the next pull, and keeps its history when renamed", async () => {
  const net = network();
  net.at["http://one"] = { slug: "nerve", name: "Nerve", events: [event("a", 1)] };
  await net.add("http://one");
  await net.pull();
  expect((await net.machines())[0]!.installId).toBeNull();

  net.at["http://one"]!.installId = A; // the reporter was updated
  await net.pull();
  expect((await net.machines())[0]!.installId).toBe(A);

  Object.assign(net.at["http://one"]!, { slug: "studio", name: "Studio", events: [event("a", 1), event("b", Date.UTC(2026, 11, 26))] });
  expect((await net.pull())[0]).toMatchObject({ state: "live", pulledEvents: 1 });
  expect(await net.machines()).toEqual([{ slug: "nerve", name: "Studio", url: "http://one", installId: A }]);
  expect(await net.rows()).toEqual([{ slug: "nerve", n: 2 }]);

  // The old name is free for another machine; no question needed.
  net.at["http://two"] = { slug: "nerve", name: "Nerve", installId: B };
  await net.add("http://two");
  expect((await net.machines()).map((m) => [m.slug, m.name])).toEqual([["nerve", "Studio"], ["nerve-2", "Nerve"]]);
});

test("reporters without ids work as before, except that a new address is asked about", async () => {
  const net = network();
  net.at["http://one"] = { slug: "nerve" };
  net.at["http://two"] = { slug: "nerve" };
  await net.add("http://one");
  await net.add("http://one");
  const clash = await clashOf(net.add("http://two"));
  // Nothing could tell the two apart later, so they cannot both be added.
  expect(clash.canAddAsNew).toBe(false);
  await clashOf(net.add("http://two", "new"));
  await net.add("http://two", clash.machines[0]!.id);
  expect((await net.machines()).map((m) => m.url)).toEqual(["http://two"]);

  net.at["http://two"] = { slug: "other" };
  expect((await net.pull())[0]).toMatchObject({ state: "skipped" });
});

test("a reporter rolled back to a version without ids still syncs", async () => {
  const net = network();
  net.at["http://one"] = { slug: "nerve", installId: A, events: [event("a", 1)] };
  await net.add("http://one");
  delete net.at["http://one"]!.installId;
  expect((await net.pull())[0]!.state).toBe("live");
  expect((await net.machines())[0]!.installId).toBe(A);
});

test("one machine registered twice is not counted twice", async () => {
  const net = network();
  // Registered before ids existed under two names, both now one installation.
  net.at["http://one"] = { slug: "before" };
  net.at["http://two"] = { slug: "after" };
  await net.add("http://one");
  await net.add("http://two");
  net.at["http://one"] = { slug: "before", installId: A, events: [event("a", 1)] };
  delete net.at["http://two"];
  await net.pull();
  net.at["http://two"] = { slug: "after", installId: A, events: [event("a", 1)] };
  delete net.at["http://one"];
  const second = (await net.pull()).find((status) => status.slug === "after")!;
  expect(second.state).toBe("error");
  expect(second.error).toContain('same machine as "before"');
  expect(await net.rows()).toEqual([{ slug: "before", n: 1 }]);
});

test("the tailnet list offers a namesake and hides machines already added", async () => {
  const net = network();
  net.at["http://100.64.0.1:8787"] = { slug: "nerve", installId: A };
  net.at["http://100.64.0.2:8787"] = { slug: "nerve", installId: B };
  net.at["http://100.64.0.3:8787"] = { slug: "nerve", installId: C };
  await net.add("http://100.64.0.1:8787");
  expect((await net.discover()).map((m) => m.installId)).toEqual([B, C]);

  let shown: string[] = [];
  const search = new PeerSearch(
    async (onFound) => onFound(await net.discover()),
    (found) => { shown = found.map((m) => m.installId!); },
  );
  await search.search();
  search.registered(await net.add("http://100.64.0.2:8787", "new"));
  await search.search();
  expect(shown).toEqual([C]);
});
