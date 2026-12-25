/**
 * Read layer: pure db → view-model functions. All screens render from these;
 * TanStack Query just wraps them. Aggregation happens in JS because buckets
 * are computed in the reporting timezone (D8). Shared window reads and
 * cooperative reducers keep large histories from monopolizing the UI thread.
 */
import { NO_QUOTA_ACCOUNT, UNPRICED_SAVINGS } from "@burn/sync-api";
import type { SQLiteDatabase } from "expo-sqlite";
import { bucketKey, bucketLabel, type Granularity } from "../lib/format";
import { createYieldBudget, runCooperatively, runImmediately } from "../lib/cooperative";
import { withWriteLock } from "../lib/writelock";
import { usageWindowStart, type UsageWindowDays } from "../lib/usage-range";

export const DAY_MS = 86_400_000;

export interface EventRow {
  eventId: string;
  environmentId: string;
  client: string;
  providerId: string;
  modelId: string;
  sessionId: string;
  sessionTitle: string | null;
  workspaceLabel: string | null;
  occurredAtMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  messageCount: number;
  durationMs: number | null;
  cost: number;
  costSource: string;
  costIsComplete: boolean;
}

export interface EnvironmentRow {
  id: string;
  slug: string;
  displayName: string;
  hostGroup: string | null;
  osKind: string;
  tokscaleVersion: string | null;
  reporterVersion: string | null;
  lastHeartbeatAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  directInitialSyncComplete: boolean | null;
}

export interface MachineMetricRow {
  id: string;
  capturedAtMs: number;
  cpuLoadPct: number;
  cpuTempC: number | null;
  ramUsedPct: number;
  ramTempC: number | null;
  gpuUtilPct: number | null;
  gpuTempC: number | null;
}

export interface SystemRow extends EnvironmentRow {
  metrics: MachineMetricRow[];
  /** Registered endpoint and last advertised capabilities (null/[] for demo
   * or never-pinged machines); live probes supersede them. */
  endpoint: string | null;
  capabilities: string[];
}

export interface Totals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  messages: number;
  cost: number;
  /** cacheRead / (cacheRead + input + cacheWrite) */
  hitRate: number;
  /** Fraction of cost rows with complete pricing. */
  costCoverage: number;
}

export interface SeriesBucket {
  key: string;
  label: string;
  tokens: number;
  cost: number;
  stacks: Record<string, number>;
  /** Token-bucket split per bucket — powers the cache-hit-rate line. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function sessionKey(e: Pick<EventRow, "environmentId" | "client" | "sessionId">): string {
  return JSON.stringify([e.environmentId, e.client, e.sessionId]);
}

const eventCache = new WeakMap<SQLiteDatabase, Map<string, Promise<EventRow[]>>>();
export function invalidateEventCache(db: SQLiteDatabase): void {
  eventCache.delete(db);
}

function loadEvents(
  db: SQLiteDatabase,
  fromMs: number,
  toMs: number,
  environmentId: string | null,
): Promise<EventRow[]> {
  let cache = eventCache.get(db);
  if (!cache) {
    cache = new Map();
    eventCache.set(db, cache);
  }
  // Queries in one minute share a window; rolling ranges revalidate each minute.
  const key = JSON.stringify([Math.floor(fromMs / 60_000), Math.floor(toMs / 60_000), environmentId]);
  let pending = cache.get(key);
  if (!pending) {
    if (cache.size >= 4) cache.delete(cache.keys().next().value!);
    pending = loadEventsUncached(db, fromMs, toMs, environmentId);
    cache.set(key, pending);
    const current = cache;
    void pending.catch(() => {
      if (current.get(key) === pending) current.delete(key);
    });
  }
  return pending;
}

async function loadEventsUncached(
  db: SQLiteDatabase,
  fromMs: number,
  toMs: number,
  environmentId: string | null,
  sessionLimit?: number,
): Promise<EventRow[]> {
  const rows = await db.getAllAsync<Record<string, unknown>>(
    `${
      sessionLimit === undefined
        ? ""
        : `with recent_sessions as (
       select environment_id, client, session_id from usage_events
       where occurred_at_ms >= ? and occurred_at_ms < ? ${environmentId !== null ? "and environment_id = ?" : ""}
       group by environment_id, client, session_id
       order by max(occurred_at_ms) desc, environment_id, client, session_id limit ?
     )`
    }
     select event_id, environment_id, client, provider_id, model_id, session_id, session_title,
            workspace_label, occurred_at_ms, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, reasoning_tokens, message_count, duration_ms, cost, cost_source,
            cost_is_complete
       from usage_events
      where occurred_at_ms >= ? and occurred_at_ms < ? ${environmentId !== null ? "and environment_id = ?" : ""}
      ${sessionLimit === undefined ? "" : "and (environment_id, client, session_id) in (select environment_id, client, session_id from recent_sessions)"}
      order by occurred_at_ms asc`,
    [
      ...(sessionLimit === undefined
        ? []
        : [...(environmentId !== null ? [fromMs, toMs, environmentId] : [fromMs, toMs]), sessionLimit]),
      ...(environmentId !== null ? [fromMs, toMs, environmentId] : [fromMs, toMs]),
    ],
  );
  const events: EventRow[] = [];
  const yieldIfNeeded = createYieldBudget();
  for (let i = 0; i < rows.length; i += 256) {
    const pause = yieldIfNeeded();
    if (pause) await pause;
    events.push(
      ...rows.slice(i, i + 256).map((r) => ({
        eventId: String(r["event_id"]),
        environmentId: String(r["environment_id"]),
        client: String(r["client"]),
        providerId: String(r["provider_id"]),
        modelId: String(r["model_id"]),
        sessionId: String(r["session_id"]),
        sessionTitle: (r["session_title"] as string | null) ?? null,
        workspaceLabel: (r["workspace_label"] as string | null) ?? null,
        occurredAtMs: Number(r["occurred_at_ms"]),
        inputTokens: Number(r["input_tokens"] ?? 0),
        outputTokens: Number(r["output_tokens"] ?? 0),
        cacheReadTokens: Number(r["cache_read_tokens"] ?? 0),
        cacheWriteTokens: Number(r["cache_write_tokens"] ?? 0),
        reasoningTokens: Number(r["reasoning_tokens"] ?? 0),
        messageCount: Number(r["message_count"] ?? 1),
        durationMs: r["duration_ms"] === null ? null : Number(r["duration_ms"]),
        cost: Number(r["cost"] ?? 0),
        costSource: String(r["cost_source"] ?? "unknown"),
        costIsComplete: Number(r["cost_is_complete"] ?? 0) === 1,
      })),
    );
  }
  return events;
}

function* summarizeEventsWork(events: EventRow[]): Generator<void, Totals> {
  let processed = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let messages = 0;
  let cost = 0;
  let costed = 0;
  for (const e of events) {
    if (++processed % 256 === 0) yield;
    inputTokens += e.inputTokens;
    outputTokens += e.outputTokens;
    cacheReadTokens += e.cacheReadTokens;
    cacheWriteTokens += e.cacheWriteTokens;
    reasoningTokens += e.reasoningTokens;
    messages += e.messageCount;
    cost += e.cost;
    if (e.costIsComplete) costed += 1;
  }
  const cacheTotal = cacheReadTokens + inputTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    messages,
    cost,
    hitRate: cacheTotal === 0 ? 0 : cacheReadTokens / cacheTotal,
    costCoverage: events.length === 0 ? 0 : costed / events.length,
  };
}

export function groupKeyFor(event: EventRow, groupBy: "model" | "client" | "none"): string {
  if (groupBy === "model") return event.modelId;
  if (groupBy === "client") return event.client;
  return "All";
}

/** Total tokens across the five buckets — the single source of that sum. */
export function eventTokens(
  e: Pick<
    EventRow,
    "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens"
  >,
): number {
  return e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens + e.reasoningTokens;
}

export interface DayAgg {
  tokens: number;
  cost: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * The one day-bucketing implementation (it used to be written four times). Buckets
 * events by calendar key in the reporting timezone at the given granularity.
 * Pure — tests feed it synthetic rows directly.
 */
export function bucketEvents(
  events: EventRow[],
  timeZone: string,
  granularity: Granularity,
): Map<string, DayAgg> {
  return runImmediately(bucketEventsWork(events, timeZone, granularity));
}

function* bucketEventsWork(
  events: EventRow[],
  timeZone: string,
  granularity: Granularity,
): Generator<void, Map<string, DayAgg>> {
  let processed = 0;
  const byKey = new Map<string, DayAgg>();
  for (const e of events) {
    if (++processed % 256 === 0) yield;
    const key = bucketKey(e.occurredAtMs, timeZone, granularity);
    const agg = byKey.get(key) ?? {
      tokens: 0,
      cost: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    agg.tokens += eventTokens(e);
    agg.cost += e.cost;
    agg.inputTokens += e.inputTokens;
    agg.cacheReadTokens += e.cacheReadTokens;
    agg.cacheWriteTokens += e.cacheWriteTokens;
    byKey.set(key, agg);
  }
  return byKey;
}

/**
 * Fixed Y ceiling: the largest bucket total across ALL history (user direction:
 * the Y axis stays pinned to the historical peak so every window compares
 * against the same ceiling — only X moves).
 */
export function computeGranularityMax(
  events: EventRow[],
  timeZone: string,
  granularity: Granularity,
  metric: "cost" | "tokens" = "tokens",
): number {
  let max = 0;
  for (const agg of bucketEvents(events, timeZone, granularity).values()) {
    const value = metric === "cost" ? agg.cost : agg.tokens;
    if (value > max) max = value;
  }
  return max;
}

export interface CacheSavings {
  /** Net USD saved, over the tokens that have an API rate. */
  usd: number;
  /** Share of cached tokens with no API rate (local, free or unknown models,
   * or a machine whose reporter does not send savings yet). */
  unpricedShare: number;
}

export function buildSeries(
  events: EventRow[],
  timeZone: string,
  granularity: Granularity,
  groupBy: "model" | "client" | "none",
): SeriesBucket[] {
  return runImmediately(buildSeriesWork(events, timeZone, granularity, groupBy));
}

function* buildSeriesWork(
  events: EventRow[],
  timeZone: string,
  granularity: Granularity,
  groupBy: "model" | "client" | "none",
): Generator<void, SeriesBucket[]> {
  let processed = 0;
  const byKey = new Map<string, SeriesBucket>();
  for (const e of events) {
    if (++processed % 256 === 0) yield;
    const key = bucketKey(e.occurredAtMs, timeZone, granularity);
    let bucket = byKey.get(key);
    if (bucket === undefined) {
      bucket = {
        key,
        label: bucketLabel(key, granularity),
        tokens: 0,
        cost: 0,
        stacks: {},
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      byKey.set(key, bucket);
    }
    const tokens =
      e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens + e.reasoningTokens;
    bucket.tokens += tokens;
    bucket.cost += e.cost;
    bucket.inputTokens += e.inputTokens;
    bucket.cacheReadTokens += e.cacheReadTokens;
    bucket.cacheWriteTokens += e.cacheWriteTokens;
    const group = groupKeyFor(e, groupBy);
    bucket.stacks[group] = (bucket.stacks[group] ?? 0) + tokens;
  }
  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** Width of the UTC slots SQL aggregates into before JS re-buckets them. Every
 * zone's offset is a multiple of 15 minutes, so all events in one slot share
 * a calendar hour, day, month and year in any reporting timezone (D8): the
 * re-bucketed totals equal bucketing each event, without reading each event. */
const SLOT_MS = 900_000;
const TOKEN_SUM = "input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens";

/** SQL for a window's two time bounds. All history reads the whole table: the
 * unary plus keeps SQLite off the time index, which would look up each row. */
function windowSql(days: UsageWindowDays): string {
  const time = days === null ? "+occurred_at_ms" : "occurred_at_ms";
  return `${time} >= ? and ${time} < ?`;
}

export async function queryGranularityMax(
  db: SQLiteDatabase,
  timeZone: string,
  granularity: Granularity,
  metric: "cost" | "tokens" = "tokens",
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) throw new Error("Query cancelled");
  const slots = await db.getAllAsync<{ slot: number; value: number }>(
    `select occurred_at_ms / ${SLOT_MS} as slot,
            ${metric === "cost" ? "sum(cast(cost as real))" : `sum(${TOKEN_SUM})`} as value
       from usage_events where ${windowSql(null)} group by slot`,
    [usageWindowStart(null), Date.now() + DAY_MS],
  );
  if (signal?.aborted) throw new Error("Query cancelled");
  const buckets = new Map<string, number>();
  let max = 0;
  for (const { slot, value } of slots) {
    const key = bucketKey(Number(slot) * SLOT_MS, timeZone, granularity);
    const total = (buckets.get(key) ?? 0) + Number(value);
    buckets.set(key, total);
    if (total > max) max = total;
  }
  return max;
}

/** Local mirror deletion for machine removal (machine registry is removed separately). */
export function removeEnvironmentLocal(db: SQLiteDatabase, environmentId: string): Promise<void> {
  return withWriteLock(async () => {
    await db.withTransactionAsync(async () => {
      await db.runAsync("delete from usage_events where environment_id = ?", [environmentId]);
      await db.runAsync("delete from quota_snapshots where environment_id = ?", [environmentId]);
      await db.runAsync("delete from machine_metrics where environment_id = ?", [environmentId]);
      await db.runAsync("delete from environments where id = ?", [environmentId]);
    });
    // Post-commit eviction: a read racing the delete can cache pre-delete rows,
    // so the cache must be cleared only after the writes are durable.
    invalidateEventCache(db);
  });
}

export interface BreakdownRow extends Totals {
  key: string;
  title: string;
  subtitle: string | null;
  providers: string[];
  clients: string[];
  sessions: number;
}

/**
 * Explore's ranked lists. Nothing here depends on the reporting timezone, so
 * SQLite groups the window and returns one row per model, agent or workspace
 * instead of every event in it.
 */
async function queryBreakdown(
  db: SQLiteDatabase,
  keySql: string,
  days: UsageWindowDays,
  environmentId: string | null,
  signal?: AbortSignal,
): Promise<BreakdownRow[]> {
  if (signal?.aborted) throw new Error("Query cancelled");
  const where = `${windowSql(days)}${environmentId !== null ? " and environment_id = ?" : ""}`;
  const bindings = [usageWindowStart(days), Date.now() + DAY_MS, ...(environmentId !== null ? [environmentId] : [])];
  const groups = await db.getAllAsync<Record<string, unknown>>(
    `select ${keySql} as key,
            sum(input_tokens) as input_tokens, sum(output_tokens) as output_tokens,
            sum(cache_read_tokens) as cache_read_tokens, sum(cache_write_tokens) as cache_write_tokens,
            sum(reasoning_tokens) as reasoning_tokens, sum(message_count) as messages,
            sum(cast(cost as real)) as cost, count(*) as events, sum(cost_is_complete) as costed,
            count(distinct environment_id || char(31) || client || char(31) || session_id) as sessions
       from usage_events where ${where} group by 1`,
    bindings,
  );
  if (signal?.aborted) throw new Error("Query cancelled");
  // Which providers and agents contributed, as rows rather than a joined
  // string: identifiers are machine-supplied and may contain any separator.
  const sources = await db.getAllAsync<{ key: string; provider_id: string; client: string }>(
    `select ${keySql} as key, provider_id, client from usage_events where ${where} group by 1, 2, 3`,
    bindings,
  );
  if (signal?.aborted) throw new Error("Query cancelled");
  const providers = new Map<string, Set<string>>();
  const clients = new Map<string, Set<string>>();
  for (const source of sources) {
    const key = String(source.key);
    if (!providers.has(key)) providers.set(key, new Set());
    if (!clients.has(key)) clients.set(key, new Set());
    providers.get(key)!.add(String(source.provider_id));
    clients.get(key)!.add(String(source.client));
  }
  const rows: BreakdownRow[] = groups.map((r) => {
    const key = String(r["key"]);
    const inputTokens = Number(r["input_tokens"] ?? 0);
    const cacheReadTokens = Number(r["cache_read_tokens"] ?? 0);
    const cacheWriteTokens = Number(r["cache_write_tokens"] ?? 0);
    const events = Number(r["events"] ?? 0);
    const cacheTotal = cacheReadTokens + inputTokens + cacheWriteTokens;
    return {
      key,
      title: key,
      subtitle: null,
      inputTokens,
      outputTokens: Number(r["output_tokens"] ?? 0),
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: Number(r["reasoning_tokens"] ?? 0),
      messages: Number(r["messages"] ?? 0),
      cost: Number(r["cost"] ?? 0),
      hitRate: cacheTotal === 0 ? 0 : cacheReadTokens / cacheTotal,
      costCoverage: events === 0 ? 0 : Number(r["costed"] ?? 0) / events,
      providers: [...(providers.get(key) ?? [])].sort(),
      clients: [...(clients.get(key) ?? [])].sort(),
      sessions: Number(r["sessions"] ?? 0),
    };
  });
  return rows.sort((a, b) => eventTokens(b) - eventTokens(a) || b.cost - a.cost || (a.key < b.key ? -1 : 1));
}

export function queryModels(
  db: SQLiteDatabase,
  days: UsageWindowDays,
  environmentId: string | null,
  signal?: AbortSignal,
) {
  return queryBreakdown(db, "model_id", days, environmentId, signal);
}

export function queryClients(
  db: SQLiteDatabase,
  days: UsageWindowDays,
  environmentId: string | null,
  signal?: AbortSignal,
) {
  return queryBreakdown(db, "client", days, environmentId, signal);
}

export function queryWorkspaces(
  db: SQLiteDatabase,
  days: UsageWindowDays,
  environmentId: string | null,
  signal?: AbortSignal,
) {
  return queryBreakdown(db, "coalesce(workspace_label, '(no workspace)')", days, environmentId, signal);
}

export interface SessionRow {
  key: string;
  environmentId: string;
  sessionId: string;
  title: string | null;
  lastActivityMs: number;
  client: string;
  models: string[];
  tokens: number;
  cost: number;
  messages: number;
}

interface SessionPick {
  environmentId: string;
  client: string;
  sessionId: string;
  lastMs: number;
  /** Events this read covered, the same on every row. */
  scanned: number;
}

/** Newest events to look at first for the most recent sessions. */
const SESSION_SCAN_START = 4_000;

/**
 * The `limit` most recently active sessions in the window, ties broken by
 * machine, agent and session id. Walks the time index from the newest event
 * and stops once those sessions are certain, instead of grouping the window.
 */
async function pickRecentSessions(
  db: SQLiteDatabase,
  fromMs: number,
  toMs: number,
  environmentId: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<SessionPick[]> {
  // Few busy sessions can hide the rest behind many events: widen once, then
  // read the whole window (SQLite's limit -1).
  for (const take of [SESSION_SCAN_START, SESSION_SCAN_START * 8, -1]) {
    const picks = await db.getAllAsync<SessionPick>(
      `select environment_id as environmentId, client, session_id as sessionId,
              max(occurred_at_ms) as lastMs, sum(count(*)) over () as scanned
         from (select environment_id, client, session_id, occurred_at_ms from usage_events
                where occurred_at_ms >= ? and occurred_at_ms < ? ${environmentId !== null ? "and +environment_id = ?" : ""}
                order by occurred_at_ms desc limit ?)
        group by 1, 2, 3 order by lastMs desc, 1, 2, 3 limit ?`,
      [fromMs, toMs, ...(environmentId !== null ? [environmentId] : []), take, limit + 1],
    );
    if (signal?.aborted) throw new Error("Query cancelled");
    // The walk may stop between events of the same instant, so the last kept
    // session is only settled once a strictly older one has been seen.
    const settled = picks.length > limit && picks[limit]!.lastMs < picks[limit - 1]!.lastMs;
    if (settled || take === -1 || (picks[0]?.scanned ?? 0) < take) return picks.slice(0, limit);
  }
  return [];
}

export async function querySessions(
  db: SQLiteDatabase,
  days: UsageWindowDays,
  environmentId: string | null,
  limit = 60,
  signal?: AbortSignal,
): Promise<SessionRow[]> {
  if (signal?.aborted) throw new Error("Query cancelled");
  const now = Date.now();
  const fromMs = usageWindowStart(days, now);
  const toMs = now + DAY_MS;
  const wanted = Math.max(0, Math.floor(limit));
  const picks = wanted === 0 ? [] : await pickRecentSessions(db, fromMs, toMs, environmentId, wanted, signal);
  if (picks.length === 0) return [];
  // One row per session and model, in order of first use. `at` sorts events by
  // time, then by insertion: the earliest one names the session and its place.
  // A page committed since the walk publishes a change, which re-runs this.
  const at = "printf('%015d%015d', e.occurred_at_ms, e.rowid)";
  const rows = await db.getAllAsync<{
    environmentId: string;
    client: string;
    sessionId: string;
    modelId: string;
    lastMs: number;
    tokens: number;
    cost: number;
    messages: number;
    title: string | null;
  }>(
    `with picks as materialized (
       select value ->> 0 as environment_id, value ->> 1 as client, value ->> 2 as session_id from json_each(?)
     )
     select picks.environment_id as environmentId, picks.client as client, picks.session_id as sessionId,
            e.model_id as modelId, max(e.occurred_at_ms) as lastMs, sum(${TOKEN_SUM}) as tokens,
            sum(cast(e.cost as real)) as cost, sum(e.message_count) as messages,
            min(case when e.session_title is not null then ${at} || e.session_title end) as title
       from picks cross join usage_events e
         on e.environment_id = picks.environment_id and e.session_id = picks.session_id and e.client = picks.client
      where +e.occurred_at_ms >= ? and +e.occurred_at_ms < ?
      group by 1, 2, 3, 4 order by min(${at})`,
    [JSON.stringify(picks.map((pick) => [pick.environmentId, pick.client, pick.sessionId])), fromMs, toMs],
  );
  if (signal?.aborted) throw new Error("Query cancelled");
  const sessions = new Map<string, { row: SessionRow; title: string | null }>();
  for (const part of rows) {
    const key = JSON.stringify([part.environmentId, part.client, part.sessionId]);
    let session = sessions.get(key);
    if (session === undefined) {
      session = {
        title: null,
        row: {
          key,
          environmentId: part.environmentId,
          sessionId: part.sessionId,
          title: null,
          lastActivityMs: part.lastMs,
          client: part.client,
          models: [],
          tokens: 0,
          cost: 0,
          messages: 0,
        },
      };
      sessions.set(key, session);
    }
    const { row } = session;
    if (part.title !== null && (session.title === null || part.title < session.title)) {
      session.title = part.title;
      row.title = part.title.slice(30);
    }
    row.lastActivityMs = Math.max(row.lastActivityMs, part.lastMs);
    row.models.push(part.modelId);
    row.tokens += part.tokens;
    row.cost += part.cost;
    row.messages += part.messages;
  }
  return [...sessions.values()].map(({ row }) => row).sort((a, b) => b.lastActivityMs - a.lastActivityMs);
}

export interface QuotaCard {
  provider: string;
  accountKey: string;
  accountLabel: string | null;
  plan: string | null;
  metric: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  remainingLabel: string | null;
  resetsAt: string | null;
  fetchedAt: string;
}

export interface ClientShare {
  key: string;
  tokens: number;
  cost: number;
  sessions: number;
}

export interface WindowOverview {
  totals: Totals;
  /** Distinct sessions in the window. */
  sessions: number;
  series: SeriesBucket[];
  byClient: ClientShare[];
  /** Null until a machine reports savings. */
  cacheSavings: CacheSavings | null;
}

/** One client's usage in one 15-minute UTC slot. */
interface OverviewCell {
  slot: number;
  client: string;
  /** Sessions first seen in this cell, so summing cells counts each session once. */
  sessions: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  messages: number;
  cost: number;
  events: number;
  costed: number;
  savingsReported: number;
  savingsUsd: number;
  /** Cached tokens with no API rate, or from a machine that reports none. */
  unpricedCached: number;
}

/**
 * The window grouped by slot and client. One statement, so totals, sessions
 * and savings always describe the same data even while a pull commits pages.
 * Rows come in order of each cell's first event.
 */
const OVERVIEW_SQL = (where: string) => `
  with by_session as materialized (
    select occurred_at_ms / ${SLOT_MS} as slot, client, environment_id, session_id,
           min(occurred_at_ms) as first_ms,
           sum(input_tokens) as input, sum(output_tokens) as output,
           sum(cache_read_tokens) as cache_read, sum(cache_write_tokens) as cache_write,
           sum(reasoning_tokens) as reasoning, sum(message_count) as messages,
           sum(cast(cost as real)) as cost, count(*) as events, sum(cost_is_complete) as costed,
           count(cache_savings) as savings_reported,
           total(case when cache_savings <> '${UNPRICED_SAVINGS}' then cast(cache_savings as real) end) as savings_usd,
           sum(case when cache_savings is null or cache_savings = '${UNPRICED_SAVINGS}'
                    then cache_read_tokens + cache_write_tokens else 0 end) as unpriced_cached
      from usage_events where ${where} group by 1, 2, 3, 4
  ), started as (
    select slot, client, count(*) as sessions
      from (select client, min(slot) as slot from by_session group by environment_id, client, session_id)
     group by 1, 2
  )
  select slot, client, coalesce(max(started.sessions), 0) as sessions,
         sum(input) as input, sum(output) as output, sum(cache_read) as cacheRead,
         sum(cache_write) as cacheWrite, sum(reasoning) as reasoning, sum(messages) as messages,
         sum(cost) as cost, sum(events) as events, sum(costed) as costed,
         sum(savings_reported) as savingsReported, sum(savings_usd) as savingsUsd,
         sum(unpriced_cached) as unpricedCached
    from by_session left join started using (slot, client)
   group by 1, 2 order by slot, min(first_ms), client`;

/** Everything the restructured dashboard headline/strip/table needs, per window. */
export async function queryWindowOverview(
  db: SQLiteDatabase,
  timeZone: string,
  days: UsageWindowDays,
  metric: "cost" | "tokens",
  granularity: Granularity = "daily",
  signal?: AbortSignal,
): Promise<WindowOverview> {
  if (signal?.aborted) throw new Error("Query cancelled");
  const now = Date.now();
  const cells = await db.getAllAsync<OverviewCell>(
    OVERVIEW_SQL(windowSql(days)),
    [usageWindowStart(days, now), now + DAY_MS],
  );
  // Hundreds of cells, not every event, so the rest runs without yielding: on
  // Android each yield waits for a display frame.
  if (signal?.aborted) throw new Error("Query cancelled");
  const total = {
    sessions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0,
    cost: 0, events: 0, costed: 0, savingsReported: 0, savingsUsd: 0, unpricedCached: 0,
  };
  const buckets = new Map<string, SeriesBucket>();
  const clients = new Map<string, ClientShare>();
  let slot = -1;
  let bucket: SeriesBucket | undefined;
  for (const cell of cells) {
    for (const field in total) total[field as keyof typeof total] += cell[field as keyof typeof total];
    if (bucket === undefined || cell.slot !== slot) {
      slot = cell.slot;
      const key = bucketKey(slot * SLOT_MS, timeZone, granularity);
      bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          key,
          label: bucketLabel(key, granularity),
          tokens: 0,
          cost: 0,
          stacks: { All: 0 },
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        };
        buckets.set(key, bucket);
      }
    }
    const tokens = cell.input + cell.output + cell.cacheRead + cell.cacheWrite + cell.reasoning;
    bucket.tokens += tokens;
    bucket.cost += cell.cost;
    bucket.stacks["All"]! += tokens;
    bucket.inputTokens += cell.input;
    bucket.cacheReadTokens += cell.cacheRead;
    bucket.cacheWriteTokens += cell.cacheWrite;
    let client = clients.get(cell.client);
    if (client === undefined) {
      client = { key: cell.client, tokens: 0, cost: 0, sessions: 0 };
      clients.set(cell.client, client);
    }
    client.tokens += tokens;
    client.cost += cell.cost;
    client.sessions += cell.sessions;
  }
  const cached = total.cacheRead + total.cacheWrite;
  const cacheable = cached + total.input;
  return {
    totals: {
      inputTokens: total.input,
      outputTokens: total.output,
      cacheReadTokens: total.cacheRead,
      cacheWriteTokens: total.cacheWrite,
      reasoningTokens: total.reasoning,
      messages: total.messages,
      cost: total.cost,
      hitRate: cacheable === 0 ? 0 : total.cacheRead / cacheable,
      costCoverage: total.events === 0 ? 0 : total.costed / total.events,
    },
    sessions: total.sessions,
    series: [...buckets.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
    byClient: [...clients.values()].sort((a, b) => (metric === "cost" ? b.cost - a.cost : b.tokens - a.tokens)),
    // Savings as the machines priced them, message by message.
    cacheSavings:
      total.savingsReported === 0
        ? null
        : { usd: total.savingsUsd, unpricedShare: cached === 0 ? 0 : total.unpricedCached / cached },
  };
}

/** A metric whose newest reading trails its account's newest reading by more
 * than this was dropped by the provider; another machine reported the account
 * since without it. Machines that read it themselves retire it on their pull. */
export const QUOTA_METRIC_RETIRED_AFTER_MS = 60 * 60_000;

/** The account a reading belongs to, for deciding a metric was withdrawn.
 * Providers without account ids share one key, so their plan separates two
 * accounts (e.g. two machines signed in to different Z.ai plans). */
function quotaAccountIdentity(r: Record<string, unknown>): string {
  const key = String(r["account_key"]);
  return JSON.stringify([String(r["provider"]), key, key === NO_QUOTA_ACCOUNT ? (r["plan"] ?? null) : null]);
}

export async function queryQuotas(db: SQLiteDatabase): Promise<QuotaCard[]> {
  // A reading stamped later than now cannot be the freshest; it was written by
  // a machine whose clock ran ahead. It ranks behind every plausible reading
  // and is shown only when nothing else exists.
  const latestPlausibleMs = Date.now() + 5 * 60_000;
  const rows = await db.getAllAsync<Record<string, unknown>>(
    "select provider, account_key, account_label, plan, metric, used_percent, remaining_percent, remaining_label, resets_at, fetched_at from quota_snapshots where status = 'ok' order by provider, metric, julianday(fetched_at) > julianday(?), julianday(fetched_at) desc",
    [new Date(latestPlausibleMs).toISOString()],
  );
  const accountNewest = new Map<string, number>();
  for (const r of rows) {
    const at = Date.parse(String(r["fetched_at"]));
    if (!(at <= latestPlausibleMs)) continue;
    const account = quotaAccountIdentity(r);
    if (at > (accountNewest.get(account) ?? -Infinity)) accountNewest.set(account, at);
  }
  const seen = new Set<string>();
  const cards: QuotaCard[] = [];
  for (const r of rows) {
    const provider = String(r["provider"]);
    const metric = String(r["metric"]);
    const dedupKey = JSON.stringify([provider, String(r["account_key"]), metric]);
    if (seen.has(dedupKey)) continue; // freshest row wins (rows are ordered by collection time; demo rows may tie)
    seen.add(dedupKey);
    const newest = accountNewest.get(quotaAccountIdentity(r));
    if (newest !== undefined && Date.parse(String(r["fetched_at"])) < newest - QUOTA_METRIC_RETIRED_AFTER_MS) continue;
    const usedPercent = r["used_percent"] === null ? null : Number(r["used_percent"]);
    const reportedRemaining = r["remaining_percent"] === null ? null : Number(r["remaining_percent"]);
    const remainingPercent = reportedRemaining ?? (usedPercent === null ? null : 100 - usedPercent);
    cards.push({
      provider,
      accountKey: String(r["account_key"]),
      accountLabel: (r["account_label"] as string | null) ?? null,
      plan: (r["plan"] as string | null) ?? null,
      metric,
      usedPercent,
      remainingPercent:
        remainingPercent === null ? null : Math.max(0, Math.min(100, remainingPercent)),
      remainingLabel: (r["remaining_label"] as string | null) ?? null,
      resetsAt: (r["resets_at"] as string | null) ?? null,
      fetchedAt: String(r["fetched_at"]),
    });
  }
  return cards;
}

export async function queryEnvironments(db: SQLiteDatabase): Promise<EnvironmentRow[]> {
  const rows = await db.getAllAsync<Record<string, unknown>>(
    `select e.id, e.slug, e.display_name, e.host_group, e.os_kind, e.tokscale_version, e.reporter_version,
            e.last_heartbeat_at, e.last_success_at, e.last_error,
            case when d.id is null then null else exists(
              select 1 from kv where key = 'direct_since_v3_' || e.id
            ) end as direct_initial_sync_complete
       from environments e left join direct_machines d on d.id = e.id order by e.slug`,
  );
  return rows.map((r) => ({
    id: String(r["id"]),
    slug: String(r["slug"]),
    displayName: String(r["display_name"]),
    hostGroup: (r["host_group"] as string | null) ?? null,
    osKind: String(r["os_kind"]),
    tokscaleVersion: (r["tokscale_version"] as string | null) ?? null,
    reporterVersion: (r["reporter_version"] as string | null) ?? null,
    lastHeartbeatAt: (r["last_heartbeat_at"] as string | null) ?? null,
    lastSuccessAt: (r["last_success_at"] as string | null) ?? null,
    lastError: (r["last_error"] as string | null) ?? null,
    directInitialSyncComplete: r["direct_initial_sync_complete"] === null ? null : Number(r["direct_initial_sync_complete"]) === 1,
  }));
}

/** Physical machine vitals only: WSL shares its Windows host's hardware. */
export async function querySystems(db: SQLiteDatabase): Promise<SystemRow[]> {
  const environments = (await queryEnvironments(db)).filter((environment) => environment.osKind !== "wsl");
  const since = Date.now() - DAY_MS;
  const rows = await db.getAllAsync<Record<string, unknown>>(
    `select id, environment_id, captured_at_ms, cpu_load_pct, cpu_temp_c,
            ram_used_pct, ram_temp_c, gpu_util_pct, gpu_temp_c
       from machine_metrics where captured_at_ms >= ? order by captured_at_ms`,
    [since],
  );
  const byEnvironment = new Map<string, MachineMetricRow[]>();
  for (const row of rows) {
    const environmentId = String(row["environment_id"]);
    const metrics = byEnvironment.get(environmentId) ?? [];
    metrics.push({
      id: String(row["id"]),
      capturedAtMs: Number(row["captured_at_ms"]),
      cpuLoadPct: Number(row["cpu_load_pct"]),
      cpuTempC: row["cpu_temp_c"] === null ? null : Number(row["cpu_temp_c"]),
      ramUsedPct: Number(row["ram_used_pct"]),
      ramTempC: row["ram_temp_c"] === null ? null : Number(row["ram_temp_c"]),
      gpuUtilPct: row["gpu_util_pct"] === null ? null : Number(row["gpu_util_pct"]),
      gpuTempC: row["gpu_temp_c"] === null ? null : Number(row["gpu_temp_c"]),
    });
    byEnvironment.set(environmentId, metrics);
  }
  const registrations = await db.getAllAsync<{ id: string; base_url: string; caps: string | null }>(
    `select m.id, m.base_url, kv.value as caps
       from direct_machines m left join kv on kv.key = 'direct_caps_' || m.id`,
  );
  const registered = new Map(registrations.map((row) => [row.id, row]));
  const capabilities = (raw: string | null | undefined): string[] => {
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
    } catch {
      return [];
    }
  };
  return environments.map((environment) => ({
    ...environment,
    metrics: byEnvironment.get(environment.id) ?? [],
    endpoint: registered.get(environment.id)?.base_url ?? null,
    capabilities: capabilities(registered.get(environment.id)?.caps),
  }));
}
