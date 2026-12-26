/**
 * What the read layer's SQL must equal: every event read in time order and
 * aggregated one by one, as the phone did before SQLite grouped them.
 */
import type { Database } from "bun:sqlite";
import { eventTokens, type SessionRow, type WindowOverview } from "../src/data/repository";
import { bucketKey, bucketLabel, type Granularity } from "../src/lib/format";

interface StoredEvent {
  environment_id: string;
  client: string;
  provider_id: string;
  model_id: string;
  session_id: string;
  session_title: string | null;
  workspace_label: string | null;
  occurred_at_ms: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  message_count: number;
  cost: string;
  cost_is_complete: number;
  cache_savings: string | null;
}

export type ReferenceEvent = ReturnType<typeof eventsBetween>[number];

export const sessionOf = (e: ReferenceEvent) => JSON.stringify([e.environmentId, e.client, e.sessionId]);

export function eventsBetween(native: Database, fromMs: number, toMs: number) {
  const rows = native
    .query("select * from usage_events where occurred_at_ms >= ? and occurred_at_ms < ? order by occurred_at_ms, rowid")
    .all(fromMs, toMs) as StoredEvent[];
  return rows.map((r) => ({
    environmentId: r.environment_id, client: r.client, providerId: r.provider_id, modelId: r.model_id,
    sessionId: r.session_id, sessionTitle: r.session_title, workspaceLabel: r.workspace_label,
    occurredAtMs: r.occurred_at_ms, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens,
    reasoningTokens: r.reasoning_tokens, messageCount: r.message_count, cost: Number(r.cost),
    costIsComplete: r.cost_is_complete === 1, cacheSavings: r.cache_savings,
  }));
}

/** Tokens and cost per calendar bucket. */
export function bucketTotals(events: ReferenceEvent[], timeZone: string, granularity: Granularity) {
  const buckets = new Map<string, { tokens: number; cost: number }>();
  for (const e of events) {
    const key = bucketKey(e.occurredAtMs, timeZone, granularity);
    const bucket = buckets.get(key) ?? { tokens: 0, cost: 0 };
    bucket.tokens += eventTokens(e);
    bucket.cost += e.cost;
    buckets.set(key, bucket);
  }
  return buckets;
}

const sum = (events: ReferenceEvent[], value: (e: ReferenceEvent) => number) => events.reduce((total, e) => total + value(e), 0);

export function referenceOverview(
  events: ReferenceEvent[],
  timeZone: string,
  metric: "cost" | "tokens",
  granularity: Granularity,
): WindowOverview {
  const group = (keyOf: (e: ReferenceEvent) => string) => {
    const groups = new Map<string, ReferenceEvent[]>();
    for (const e of events) {
      const key = keyOf(e);
      const own = groups.get(key);
      if (own) own.push(e);
      else groups.set(key, [e]);
    }
    return [...groups];
  };
  const input = sum(events, (e) => e.inputTokens);
  const cacheRead = sum(events, (e) => e.cacheReadTokens);
  const cacheWrite = sum(events, (e) => e.cacheWriteTokens);
  const cached = cacheRead + cacheWrite;
  const reported = events.filter((e) => e.cacheSavings !== null);
  const priced = reported.filter((e) => e.cacheSavings !== "unpriced");
  const unpriced = events.filter((e) => e.cacheSavings === null || e.cacheSavings === "unpriced");
  return {
    totals: {
      inputTokens: input,
      outputTokens: sum(events, (e) => e.outputTokens),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: sum(events, (e) => e.reasoningTokens),
      messages: sum(events, (e) => e.messageCount),
      cost: sum(events, (e) => e.cost),
      hitRate: cached + input === 0 ? 0 : cacheRead / (cached + input),
      costCoverage: events.length === 0 ? 0 : events.filter((e) => e.costIsComplete).length / events.length,
    },
    sessions: new Set(events.map(sessionOf)).size,
    series: group((e) => bucketKey(e.occurredAtMs, timeZone, granularity))
      .map(([key, own]) => ({
        key,
        label: bucketLabel(key, granularity),
        tokens: sum(own, eventTokens),
        cost: sum(own, (e) => e.cost),
        stacks: { All: sum(own, eventTokens) },
        inputTokens: sum(own, (e) => e.inputTokens),
        cacheReadTokens: sum(own, (e) => e.cacheReadTokens),
        cacheWriteTokens: sum(own, (e) => e.cacheWriteTokens),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : 1)),
    // Equal shares keep the order the agents first appear in the window.
    byClient: group((e) => e.client)
      .map(([key, own]) => ({
        key,
        tokens: sum(own, eventTokens),
        cost: sum(own, (e) => e.cost),
        sessions: new Set(own.map(sessionOf)).size,
      }))
      .sort((a, b) => (metric === "cost" ? b.cost - a.cost : b.tokens - a.tokens)),
    cacheSavings:
      reported.length === 0
        ? null
        : {
            usd: sum(priced, (e) => Number(e.cacheSavings)),
            unpricedShare: cached === 0 ? 0 : sum(unpriced, (e) => e.cacheReadTokens + e.cacheWriteTokens) / cached,
          },
  };
}

export function referenceSessions(events: ReferenceEvent[], limit: number): SessionRow[] {
  const sessions = new Map<string, SessionRow>();
  for (const e of events) {
    const key = sessionOf(e);
    const row = sessions.get(key) ?? {
      key, environmentId: e.environmentId, sessionId: e.sessionId, title: null, lastActivityMs: 0,
      client: e.client, models: [], tokens: 0, cost: 0, messages: 0,
    };
    row.title ??= e.sessionTitle;
    row.lastActivityMs = e.occurredAtMs;
    if (!row.models.includes(e.modelId)) row.models.push(e.modelId);
    row.tokens += eventTokens(e);
    row.cost += e.cost;
    row.messages += e.messageCount;
    sessions.set(key, row);
  }
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const kept = new Set(
    [...sessions.values()]
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs || text(a.environmentId, b.environmentId)
        || text(a.client, b.client) || text(a.sessionId, b.sessionId))
      .slice(0, limit),
  );
  // Shown newest first; sessions last active in the same instant keep the order they started in.
  return [...sessions.values()].filter((row) => kept.has(row)).sort((a, b) => b.lastActivityMs - a.lastActivityMs);
}

/** Counts, text, order and shape exact. Fractions may differ in the last bits
 * because SQLite and JS add them in another order: 1e-9 relative, or absolute below 1. */
export function firstDifference(actual: unknown, expected: unknown, path = "$"): string | null {
  if (typeof actual === "number" && typeof expected === "number") {
    if (actual === expected) return null;
    const fraction = !Number.isInteger(actual) || !Number.isInteger(expected);
    return fraction && Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected))
      ? null
      : `${path}: ${actual} instead of ${expected}`;
  }
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object")
    return actual === expected ? null : `${path}: ${String(actual)} instead of ${String(expected)}`;
  const a = Object.entries(actual).sort(([x], [y]) => (x < y ? -1 : 1));
  const b = Object.entries(expected).sort(([x], [y]) => (x < y ? -1 : 1));
  if (a.map(([k]) => k).join() !== b.map(([k]) => k).join()) return `${path}: keys ${a.length} instead of ${b.length}`;
  for (const [i, [key, value]] of a.entries()) {
    const difference = firstDifference(value, b[i]![1], `${path}.${key}`);
    if (difference !== null) return difference;
  }
  return null;
}
