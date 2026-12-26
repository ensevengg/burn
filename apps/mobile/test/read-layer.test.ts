/** The SQL-side aggregates must equal aggregating every event in JS. */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { MachineEventInput } from "@burn/sync-api";
import {
  eventTokens, queryClients, queryGranularityMax, queryModels, querySessions, queryWindowOverview,
  queryWorkspaces, rankClients,
} from "../src/data/repository";
import { mergePeerEvents, preparePeerEvents } from "../src/lib/mirror-writes";
import {
  bucketTotals, eventsBetween, firstDifference, referenceOverview, referenceSessions, sessionOf, type ReferenceEvent,
} from "./event-reference";
import { mirrorFixture } from "./mirror-fixture";

const DAY = 86_400_000;
afterEach(() => { setSystemTime(); });

/** Deterministic spread over two DST changes, with awkward identifiers. */
function history(count: number): MachineEventInput[] {
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const models = ["gpt-5.2", "claude-opus,4", "glm-4.7", "x|y"];
  const clients = ["codex", "claude", "open,code"];
  const workspaces = [null, "burn", "a, b", "dotfiles"];
  const start = Date.parse("2026-02-20T00:00:00Z");
  const span = Date.parse("2026-11-10T00:00:00Z") - start;
  return Array.from({ length: count }, (_, i) => {
    const model = models[Math.floor(rand() * models.length)]!;
    return {
      client: clients[Math.floor(rand() * clients.length)]!,
      providerId: rand() < 0.5 ? "openai" : "anthropic",
      modelId: model,
      sessionId: `s${Math.floor(rand() * 40)}`,
      sessionTitle: null,
      workspaceKey: null,
      workspaceLabel: workspaces[Math.floor(rand() * workspaces.length)]!,
      agent: null,
      occurredAtMs: start + Math.floor(rand() * span),
      sourceOffsetMinutes: 330,
      sourceTimezone: "Asia/Kolkata",
      sourceLocalDate: "2026-01-01",
      inputTokens: Math.floor(rand() * 5000),
      outputTokens: Math.floor(rand() * 900),
      cacheReadTokens: Math.floor(rand() * 40_000),
      cacheWriteTokens: Math.floor(rand() * 3000),
      reasoningTokens: rand() < 0.3 ? Math.floor(rand() * 500) : 0,
      messageCount: 1 + Math.floor(rand() * 3),
      isTurnStart: false,
      durationMs: null,
      cost: (rand() * 0.4).toFixed(6),
      cacheSavings: [undefined, "unpriced", (rand() - 0.3).toFixed(10)][Math.floor(rand() * 3)],
      costSource: "estimated",
      costIsComplete: rand() < 0.9,
      modelAttributionConflicted: false,
      parserVersion: "tokscale-4.21.0",
      dedupKey: `k${i}`,
    } satisfies MachineEventInput;
  });
}

async function seeded() {
  const fx = mirrorFixture();
  const events = history(4000);
  for (const [environmentId, slug] of [["direct-a", "a"], ["direct-b", "b"]] as const)
    await mergePeerEvents(fx.db, preparePeerEvents(environmentId, slug, events), () => {});
  const rows = eventsBetween(fx.native, 0, Number.MAX_SAFE_INTEGER);
  return { fx, rows };
}

test("Explore's grouped queries match a per-event aggregation", async () => {
  const { fx, rows } = await seeded();
  const cases = [
    [queryModels, (e: ReferenceEvent) => e.modelId],
    [queryClients, (e: ReferenceEvent) => e.client],
    [queryWorkspaces, (e: ReferenceEvent) => e.workspaceLabel ?? "(no workspace)"],
  ] as const;
  for (const environmentId of [null, "direct-b"]) {
    const scoped = rows.filter((e) => environmentId === null || e.environmentId === environmentId);
    for (const [query, keyOf] of cases) {
      const actual = await query(fx.db, null, environmentId);
      const keys = [...new Set(scoped.map(keyOf))];
      expect(actual.map((row) => row.key).sort()).toEqual(keys.sort());
      for (const row of actual) {
        const own = scoped.filter((e) => keyOf(e) === row.key);
        expect(eventTokens(row)).toBe(own.reduce((sum, e) => sum + eventTokens(e), 0));
        expect(row.inputTokens).toBe(own.reduce((sum, e) => sum + e.inputTokens, 0));
        expect(row.messages).toBe(own.reduce((sum, e) => sum + e.messageCount, 0));
        expect(row.cost).toBeCloseTo(own.reduce((sum, e) => sum + e.cost, 0), 6);
        expect(row.sessions).toBe(new Set(own.map(sessionOf)).size);
        expect(row.providers).toEqual([...new Set(own.map((e) => e.providerId))].sort());
        expect(row.clients).toEqual([...new Set(own.map((e) => e.client))].sort());
        expect(row.costCoverage).toBeCloseTo(own.filter((e) => e.costIsComplete).length / own.length, 12);
        const cache = own.reduce((sum, e) => sum + e.cacheReadTokens + e.inputTokens + e.cacheWriteTokens, 0);
        expect(row.hitRate).toBeCloseTo(own.reduce((sum, e) => sum + e.cacheReadTokens, 0) / cache, 12);
      }
      // Ranked by tokens, as before.
      expect(actual.map(eventTokens)).toEqual([...actual.map(eventTokens)].sort((a, b) => b - a));
    }
  }
  // A window bound and an empty window behave.
  expect(await queryModels(fx.db, 1, null)).toEqual([]);
  // One row per group reaches JS, not one per event.
  const before = fx.readRows;
  await queryModels(fx.db, null, null);
  expect(fx.readRows - before).toBeLessThan(40);
});

test("the historical peak from 15-minute slots equals bucketing every event, in any zone", async () => {
  const { fx, rows } = await seeded();
  for (const zone of ["Asia/Kolkata", "America/New_York", "Asia/Kathmandu", "Australia/Lord_Howe", "Pacific/Chatham", "UTC"]) {
    for (const granularity of ["hourly", "daily", "monthly", "yearly"] as const) {
      const expected = bucketTotals(rows, zone, granularity);
      const tokens = Math.max(...[...expected.values()].map((b) => b.tokens));
      const cost = Math.max(...[...expected.values()].map((b) => b.cost));
      const peak = await queryGranularityMax(fx.db, zone, granularity);
      expect(peak.tokens).toBe(tokens);
      expect(peak.cost).toBeCloseTo(cost, 6);
    }
  }
  const empty = mirrorFixture();
  expect(await queryGranularityMax(empty.db, "UTC", "daily")).toEqual({ cost: 0, tokens: 0 });
});

test("the overview equals aggregating every event, in any zone, window and granularity", async () => {
  const { fx } = await seeded();
  // Mid-slot, inside New York's fall-back day and just after Kolkata's midnight.
  const now = Date.parse("2026-11-01T18:37:12.345Z");
  setSystemTime(now);
  const zones = [
    "Asia/Kolkata", "Asia/Kathmandu", "Australia/Lord_Howe", "America/New_York", "America/St_Johns", "Pacific/Chatham", "UTC",
  ];
  for (const days of [1, 7, 30, 365, null]) {
    const events = eventsBetween(fx.native, days === null ? 0 : now - days * DAY, now + DAY);
    expect(events.length).toBeGreaterThan(0);
    for (const zone of zones)
      for (const [granularity, metric] of [["hourly", "cost"], ["daily", "tokens"], ["monthly", "cost"], ["yearly", "tokens"]] as const) {
        const overview = await queryWindowOverview(fx.db, zone, days, granularity);
        const actual = { ...overview, byClient: rankClients(overview.byClient, metric) };
        const difference = firstDifference(actual, referenceOverview(events, zone, metric, granularity));
        expect(`${zone} ${days} ${granularity} ${difference}`).toBe(`${zone} ${days} ${granularity} null`);
      }
  }
});

test("the overview is one statement returning grouped rows, and honours cancellation", async () => {
  const { fx } = await seeded();
  setSystemTime(new Date("2026-11-10T00:00:00Z"));
  let statements = 0;
  const controller = new AbortController();
  const db = {
    getAllAsync: (sql: string, params: never[]) => {
      statements++;
      return fx.db.getAllAsync(sql, params);
    },
  } as unknown as typeof fx.db;
  const before = fx.readRows;
  await queryWindowOverview(db, "UTC", 1, "hourly");
  // A page committed between two reads could give totals from one mirror
  // state and session counts from another.
  expect(statements).toBe(1);
  expect(fx.readRows - before).toBeLessThan(50);

  const pending = queryWindowOverview(db, "UTC", null, "monthly", controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow("Query cancelled");
  await expect(queryWindowOverview(db, "UTC", null, "monthly", controller.signal)).rejects.toThrow("Query cancelled");
  expect(statements).toBe(2);
});

test("agents with equal shares keep the order they first appear in, and an empty window is all zero", async () => {
  const fx = mirrorFixture();
  const now = Date.parse("2026-11-01T12:00:00Z");
  setSystemTime(now);
  const [base] = history(1);
  const event = (client: string, occurredAtMs: number) =>
    ({ ...base!, client, occurredAtMs, cost: "0", dedupKey: `${client}${occurredAtMs}` });
  // Same slot, against alphabetical order; plus one row on each side of the window.
  const events = [event("zed", now - 60_000), event("amp", now - 50_000), event("late", now + DAY), event("old", now - DAY - 1)];
  await mergePeerEvents(fx.db, preparePeerEvents("direct-a", "a", events), () => {});
  const overview = await queryWindowOverview(fx.db, "UTC", 1, "hourly");
  for (const metric of ["cost", "tokens"] as const)
    expect(rankClients(overview.byClient, metric).map((c) => c.key)).toEqual(["zed", "amp"]);
  expect(overview.sessions).toBe(2);

  setSystemTime(now + 40 * DAY);
  expect(await queryWindowOverview(fx.db, "UTC", 1, "hourly")).toEqual({
    totals: {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      messages: 0, cost: 0, hitRate: 0, costCoverage: 0,
    },
    sessions: 0, series: [], byClient: [], cacheSavings: null,
  });
});

test("recent sessions equal grouping the whole window, at every cut-off and scan depth", async () => {
  const fx = mirrorFixture();
  const now = Date.parse("2026-11-01T12:00:00Z");
  setSystemTime(now);
  let seed = 11;
  const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const [base] = history(1);
  // Coarse timestamps, so sessions tie at the cut-off and titles and models
  // change within one instant.
  const quiet = Array.from({ length: 3000 }, (_, i) => ({
    ...base!, client: ["codex", "claude", 'q"uote'][rand(3)]!, sessionId: `s${rand(150)}`,
    sessionTitle: [null, "", "First, title", "Zweite — ü"][rand(4)]!, modelId: `model-${rand(6)}`,
    occurredAtMs: now - 3_600_000 - rand(4000) * 60_000 * 15, cost: (rand(4000) / 10_000).toFixed(6), dedupKey: `q${i}`,
  }));
  const check = async (environments: (string | null)[]) => {
    for (const environmentId of environments)
      for (const days of [1, null]) {
        const events = eventsBetween(fx.native, days === null ? 0 : now - days * DAY, now + DAY)
          .filter((e) => environmentId === null || e.environmentId === environmentId);
        for (const limit of [0, 1, 7, 60, 1000]) {
          const actual = await querySessions(fx.db, days, environmentId, limit);
          const difference = firstDifference(actual, referenceSessions(events, limit));
          expect(`${environmentId} ${days} ${limit} ${difference}`).toBe(`${environmentId} ${days} ${limit} null`);
        }
      }
  };
  await mergePeerEvents(fx.db, preparePeerEvents("direct-b", "b", quiet), () => {});
  await mergePeerEvents(fx.db, preparePeerEvents("direct-a", "a", quiet), () => {});
  await check([null, "direct-a", "nowhere"]);
  const busy = (from: number, to: number) => fx.native.query(
    `insert into usage_events (event_id, environment_id, client, provider_id, model_id, session_id, occurred_at_ms, input_tokens, cost)
     with recursive n(i) as (select ? union all select i + 1 from n where i + 1 < ?)
     select 'busy' || i, 'direct-a', 'codex', 'openai', 'm' || (i % 3), 'busy', ? - (i * 7919) % 3000000, i, '0.000100' from n`,
  ).run(from, to, now);
  // One newest session hides the others behind more events than the first
  // walk reads, then more than the second.
  busy(0, 5_000);
  await check([null]);
  busy(5_000, 33_000);
  await check([null, "direct-b"]);

  // Sixty sessions come back as a few hundred grouped rows.
  const before = fx.readRows;
  await querySessions(fx.db, null, null);
  expect(fx.readRows - before).toBeLessThan(700);
  const controller = new AbortController();
  const pending = querySessions(fx.db, null, null, 60, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow("Query cancelled");
});

test("all-history reads scan the table; bounded windows use the time index", async () => {
  const { fx } = await seeded();
  const plans: string[] = [];
  const db = {
    getAllAsync: async (sql: string, params: never[]) => {
      plans.push(fx.native.query(`explain query plan ${sql}`).all(...params).map((step) => (step as { detail: string }).detail).join("; "));
      return fx.db.getAllAsync(sql, params);
    },
  } as unknown as typeof fx.db;
  await queryWindowOverview(db, "UTC", null, "monthly");
  await queryModels(db, null, null);
  await queryGranularityMax(db, "UTC", "daily");
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) expect(plan).not.toContain("usage_events_occurred_idx");
  plans.length = 0;
  await queryWindowOverview(db, "UTC", 30, "daily");
  await queryModels(db, 30, null);
  for (const plan of plans) expect(plan).toContain("usage_events_occurred_idx");
});
