/** Cache savings travel per message from the machine; the phone only sums. */
import { expect, test } from "bun:test";
import type { SQLiteDatabase } from "expo-sqlite";
import type { LiveApi, LivePing, MachineEventInput } from "@burn/sync-api";
import { generateDemoDataset } from "../src/data/demo-generator";
import { queryWindowOverview } from "../src/data/repository";
import { addDirectMachine, pullDirectFromMachines } from "../src/lib/direct";
import { formatSignedCost, unpricedNote } from "../src/lib/format";
import { mergePeerEvents, preparePeerEvents } from "../src/lib/mirror-writes";
import { mirrorFixture } from "./mirror-fixture";

const DAY = 86_400_000;
const savingsOf = async (db: SQLiteDatabase) => (await queryWindowOverview(db, "UTC", null)).cacheSavings;
const row = (key: string, occurredAtMs: number, over: Partial<MachineEventInput> = {}): MachineEventInput => ({
  client: "claude", providerId: "anthropic", modelId: "claude-opus-5-5", sessionId: "s", sessionTitle: null,
  workspaceKey: null, workspaceLabel: null, agent: null, occurredAtMs, sourceOffsetMinutes: 0,
  sourceTimezone: "UTC", sourceLocalDate: "2026-10-01", inputTokens: 1, outputTokens: 1, cacheReadTokens: 100,
  cacheWriteTokens: 0, reasoningTokens: 0, messageCount: 1, isTurnStart: false, durationMs: null,
  cost: "0.010000", costSource: "estimated", costIsComplete: true, modelAttributionConflicted: false,
  parserVersion: "tokscale-4.21.0", dedupKey: key, ...over,
});

test("savings sum priced rows and report the unpriced share of cached tokens", async () => {
  const fx = mirrorFixture();
  const merge = (...events: MachineEventInput[]) => mergePeerEvents(fx.db, preparePeerEvents("direct-a", "a", events), () => {});
  const query = () => savingsOf(fx.db);
  expect(await query()).toBeNull();
  // A machine that does not report savings is unknown, not $0.
  await merge(row("old", 1));
  expect(await query()).toBeNull();

  await merge(
    row("read", 2, { cacheSavings: "0.500000" }),
    // Filling a cache costs more than plain input.
    row("write", 3, { cacheReadTokens: 0, cacheWriteTokens: 100, cacheSavings: "-0.100000" }),
    row("local", 4, { modelId: "qwen3.5-4b", cacheSavings: "unpriced" }),
    row("outside", Date.now() + 2 * DAY, { cacheSavings: "9.000000" }),
  );
  const mixed = (await query())!;
  expect(mixed.usd).toBeCloseTo(0.4, 9);
  expect(mixed.unpricedShare).toBe(0.5);

  await fx.db.runAsync("delete from usage_events where event_id not in (select event_id from usage_events where model_id='qwen3.5-4b')");
  expect(await query()).toEqual({ usd: 0, unpricedShare: 1 });
  fx.native.close();
});

test("captions and signed amounts", () => {
  expect(formatSignedCost(-0.1)).toBe("-$0.100");
  expect(formatSignedCost(12)).toBe("$12.00");
  expect(formatSignedCost(0)).toBe("$0");
  expect([0, 0.001, 0.21, 0.999, 1].map(unpricedNote)).toEqual([null, "<1% unpriced", "21% unpriced", "99% unpriced", null]);
});

test("demo rows price hosted models and leave the local one unpriced", () => {
  const { events } = generateDemoDataset(Date.parse("2026-11-11T20:00:00Z"));
  const local = events.filter((e) => e.providerId === "lmstudio");
  expect(local.length).toBeGreaterThan(0);
  expect(local.every((e) => e.cacheSavings === "unpriced" && !e.costIsComplete && Number(e.cost) === 0)).toBe(true);
  expect(events.filter((e) => e.providerId !== "lmstudio").every((e) => Number(e.cacheSavings) > 0)).toBe(true);
});

/** A machine with `history`, served in pages of `size`, newest first. */
function machine(state: { rows: MachineEventInput[]; capable: boolean; clock: number }, size = 1000) {
  const sinces: (number | null)[] = [];
  const hashes: (string | undefined)[] = [];
  const api: LiveApi = {
    ping: async () => ({
      protocol: 1, slug: "win", displayName: "Win", hostGroup: null, osKind: "windows", reporterVersion: "0.1.0",
      tokscaleVersion: "4.21.0", exportSchema: 1, reportingTimezone: "UTC", sinceMs: 0, serverNowMs: state.clock,
      capabilities: state.capable ? ["day-digests", "cache-savings"] : ["day-digests"],
    }) as LivePing,
    quotas: async () => ({ generatedAt: new Date(state.clock).toISOString(), quotas: [] }),
    digests: async () => ({
      snapshotId: "snap", contentHash: "h", generatedAt: new Date(state.clock).toISOString(),
      days: state.rows.map((r) => [Math.floor(r.occurredAtMs / DAY), "d"] as [number, string]),
    }),
    events: async (since, _signal, page = {}) => {
      sinces.push(since);
      hashes.push(page.knownHash);
      const window = state.rows.filter((r) => r.occurredAtMs >= (since ?? 0)).reverse();
      const from = Number(page.cursor ?? 0);
      return {
        sinceMs: since, generatedAt: new Date(state.clock).toISOString(), scanStartedAtMs: state.clock,
        snapshotId: "snap", contentHash: "h", events: window.slice(from, from + size),
        nextCursor: from + size < window.length ? String(from + size) : null,
      };
    },
  };
  return { api, sinces, hashes };
}

test("history cached before savings existed is pulled once more, then never again", async () => {
  const fx = mirrorFixture();
  const start = Date.parse("2026-10-01T12:00:00Z");
  const bare = [1, 2, 3, 4].map((i) => row(`k${i}`, start - (9 - i) * DAY));
  const state = { rows: bare, capable: false, clock: start };
  const { api, sinces, hashes } = machine(state, 2);
  const pull = (options = {}) => pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => state.clock, ...options });
  const savings = () => savingsOf(fx.db);
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => state.clock });
  await pull();
  expect(await savings()).toBeNull();

  // The machine is upgraded. Nothing else says so: same pin, digests and hash.
  state.rows = bare.map((r) => ({ ...r, cacheSavings: "1.000000" }));
  state.capable = true;
  state.clock += 60_000;
  sinces.length = hashes.length = 0;
  // Interrupted after one page, the pass resumes rather than starting over.
  expect((await pull({ maxPages: 1 }))[0]!.hasMore).toBe(true);
  expect((await savings())!.unpricedShare).toBe(0.5);
  await pull({ continuation: true });
  expect(sinces).toEqual([0, 0]);
  expect(hashes).toEqual([undefined, undefined]);
  expect(await savings()).toEqual({ usd: 4, unpricedShare: 0 });

  state.clock += 60_000;
  sinces.length = 0;
  await pull();
  expect(sinces).toHaveLength(1);
  expect(sinces[0]).toBeGreaterThan(0);
  fx.native.close();
});

test("a first sync that already carries savings needs no second pass", async () => {
  const fx = mirrorFixture();
  const start = Date.parse("2026-10-01T12:00:00Z");
  // The first ping precedes the machine's first scan, so it advertises nothing.
  const state = { rows: [row("a", start - DAY, { cacheSavings: "1.000000" })], capable: false, clock: start };
  const { api, sinces } = machine(state);
  const pull = () => pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => state.clock });
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => state.clock });
  await pull();
  state.capable = true;
  state.clock += 60_000;
  await pull();
  expect(sinces[0]).toBe(0);
  expect(sinces[1]).toBeGreaterThan(0);
  fx.native.close();
});
