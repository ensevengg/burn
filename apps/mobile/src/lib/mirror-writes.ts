import {
  liveEventId,
  machineMetricId,
  quotaMirrorKey,
  type MachineEventInput,
  type MachineQuotaInput,
  type UsageEvent,
} from "@burn/sync-api";
import type { SQLiteDatabase } from "expo-sqlite";

const columns = [
  "event_id",
  "environment_id",
  "client",
  "provider_id",
  "model_id",
  "session_id",
  "session_title",
  "workspace_key",
  "workspace_label",
  "agent",
  "occurred_at_ms",
  "source_offset_minutes",
  "source_timezone",
  "source_local_date",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
  "message_count",
  "is_turn_start",
  "duration_ms",
  "cost",
  "cost_source",
  "cache_savings",
  "cost_is_complete",
  "model_attribution_conflicted",
  "parser_version",
];
const contentColumns = columns.slice(1);

/** Rows per statement, and so between two cancellation checks. */
const JSON_BATCH = 250;
/** 32 × 28 bindings stays below the classic 999-parameter SQLite limit. */
const COLUMN_BATCH = 32;

type RowValues = ReturnType<typeof eventBindings>;

interface PreparedBatch {
  eventIds: string[];
  /** The rows as one JSON array of arrays, or null when JSON could store
   * something other than binding each value does. */
  json: string | null;
  rows: RowValues[];
}

/** Rows ready to write: ids hashed and values serialized, in page order. */
export interface PreparedEvents {
  environmentId: string;
  batches: PreparedBatch[];
}

/** U+0000 and lone surrogates, as JSON.stringify escapes them. SQLite decodes
 * those escapes into bytes a bound string would not produce. (An escaped
 * backslash can match too, which only costs speed.) */
const UNSAFE_ESCAPE = /\\u(?:0000|d[89a-f])/;

/** SQLite's own text-to-double conversion may miss the last bit, and an
 * integer past 2^53 is stored as whatever type its digits suggest. */
function exactInJson(event: MachineEventInput): boolean {
  return (
    (event.durationMs === null || Number.isSafeInteger(event.durationMs)) &&
    (event.sourceOffsetMinutes === null || Number.isSafeInteger(event.sourceOffsetMinutes))
  );
}

/** Hashing and serializing need no database, so callers do this before taking
 * the write lock and other mirror writers only wait for SQL. */
export function preparePeerEvents(
  environmentId: string,
  slug: string,
  events: MachineEventInput[],
): PreparedEvents {
  const batches: PreparedBatch[] = [];
  for (let i = 0; i < events.length; i += JSON_BATCH) {
    const batch = events.slice(i, i + JSON_BATCH);
    const eventIds = batch.map((event) => liveEventId(slug, event.client, event.dedupKey));
    const rows = batch.map((event, n) =>
      eventBindings({ ...event, eventId: eventIds[n]!, environmentId }),
    );
    const json = batch.every(exactInJson) ? JSON.stringify(rows) : null;
    const safe = json !== null && !UNSAFE_ESCAPE.test(json);
    batches.push({ eventIds, json: safe ? json : null, rows });
  }
  return { environmentId, batches };
}

const upsert = (source: string) => `
  insert into usage_events (${columns.join(",")}) ${source}
  on conflict(event_id) do update set ${contentColumns.map((c) => `${c}=excluded.${c}`).join(",")}
  where (${contentColumns.join(",")}) is not (${contentColumns.map((c) => `excluded.${c}`).join(",")})`;
/** Every value crosses the native bridge on its own when bound, which costs a
 * phone more than the insert itself. `where true` keeps SQLite from reading
 * `on conflict` as a join constraint. */
const upsertJson = upsert(
  `select ${columns.map((_, i) => `value->>${i}`).join(",")} from json_each(?) where true`,
);
const upsertColumns = (rows: number) =>
  upsert(`values ${Array(rows).fill(`(${Array(columns.length).fill("?").join(",")})`).join(",")}`);

/** Caller owns transaction and write lock. Changed count excludes overlap
 * duplicates. Machine corrections replace existing content in place. During a
 * full reconciliation, `trackInserted` records rows whose event id is new. */
export async function mergePeerEvents(
  db: SQLiteDatabase,
  { environmentId, batches }: PreparedEvents,
  assertActive: () => void,
  trackInserted = false,
): Promise<number> {
  let changed = 0;
  for (const { eventIds, json, rows } of batches) {
    assertActive();
    // Before the rows themselves, while the new ones are still missing.
    if (trackInserted)
      await db.runAsync(
        `insert or ignore into reconcile_new_events (environment_id, event_id)
         select ?, value from json_each(?)
         where not exists (select 1 from usage_events where event_id = value)`,
        [environmentId, JSON.stringify(eventIds)],
      );
    assertActive();
    if (json !== null) changed += (await db.runAsync(upsertJson, [json])).changes;
    else
      for (let i = 0; i < rows.length; i += COLUMN_BATCH) {
        assertActive();
        const chunk = rows.slice(i, i + COLUMN_BATCH);
        changed += (await db.runAsync(upsertColumns(chunk.length), chunk.flat())).changes;
      }
  }
  assertActive();
  return changed;
}

/** Caller owns transaction and write lock. The first page of a full
 * reconciliation snapshot (including one restarted after an expired cursor)
 * forgets the sessions an earlier snapshot reported. */
export async function resetReconciledSessions(
  db: SQLiteDatabase,
  environmentId: string,
): Promise<void> {
  await db.runAsync("delete from reconcile_sessions where environment_id = ?", [environmentId]);
}

/** Caller owns transaction and write lock. Forgets all reconciliation
 * tracking for a machine: after a completed pass, on removal and on reset.
 * Inserted rows survive a cursor-expiry restart on purpose: the replacement
 * snapshot only updates them, and they remain valid one-to-one replacements. */
export async function forgetReconciliation(
  db: SQLiteDatabase,
  environmentId: string,
): Promise<void> {
  await resetReconciledSessions(db, environmentId);
  await db.runAsync("delete from reconcile_new_events where environment_id = ?", [environmentId]);
}

/** Caller owns transaction and write lock; runs with the page's row merge so
 * the tracked set always matches committed pages of the current snapshot. */
export async function trackReconciledSessions(
  db: SQLiteDatabase,
  environmentId: string,
  events: MachineEventInput[],
): Promise<void> {
  const sessions = [...new Map(events.map((e) => [`${e.client}\u0000${e.sessionId}`, e])).values()];
  for (let i = 0; i < sessions.length; i += 32) {
    const chunk = sessions.slice(i, i + 32);
    await db.runAsync(
      `insert or ignore into reconcile_sessions (environment_id, client, session_id)
       values ${chunk.map(() => "(?, ?, ?)").join(",")}`,
      chunk.flatMap((e) => [environmentId, e.client, e.sessionId]),
    );
  }
}

/** Caller owns transaction and write lock, and calls this only after a
 * completed full-history pass whose rows all carry `parserVersion`. A parser
 * pin bump can re-key the same usage (tokscale replacing a derived dedup key
 * with a provider id), leaving the old-key rows orphaned and double-counted.
 * Rows from another parser version are dropped only inside sessions the
 * completed snapshot itself reported (not ones an expired partial snapshot
 * committed), and only one-to-one against rows the reconciliation inserted
 * with the same model and token buckets: each deletion consumes a distinct
 * content-equal replacement, preferring an old row at the replacement's instant. History whose source the machine pruned (whole
 * sessions, or messages a client removed or compacted) is kept, at the cost of
 * keeping rows whose model or tokens a new parser also changed. */
export async function dropSupersededEvents(
  db: SQLiteDatabase,
  environmentId: string,
  parserVersion: string,
): Promise<number> {
  const fields = [
    "client", "session_id", "model_id", "input_tokens", "output_tokens",
    "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
  ];
  const content = fields.join(", ");
  const of = (alias: string) => fields.map((f) => `${alias}.${f}`).join(", ");
  const same = (a: string, b: string) => fields.map((f) => `${a}.${f} = ${b}.${f}`).join(" and ");
  // A first sync tracks its whole history and has nothing older to retire.
  // Reading every tracked row would cost more than one scan that finds out.
  const tracked = await db.getFirstAsync<{ n: number }>(
    "select count(*) as n from reconcile_new_events where environment_id = ?",
    [environmentId],
  );
  if (
    (tracked?.n ?? 0) > 5_000 &&
    (await db.getFirstAsync(
      "select 1 from usage_events where environment_id = ? and parser_version <> ? limit 1",
      [environmentId, parserVersion],
    )) === null
  ) {
    await forgetReconciliation(db, environmentId);
    return 0;
  }
  // Starts from the inserted rows, usually few, and reads only their sessions:
  // no other row can have a replacement. `cross join` pins that order, since
  // the tables carry no statistics the planner could choose it by.
  // Within a content group, old rows sharing an inserted row's instant are
  // paired first (re-keys that keep their timestamp), then the rest in time
  // order (re-keys that shift every timestamp alike), so the compacted sibling
  // is the one kept whichever order the two events had.
  const result = await db.runAsync(
    `with inserted as materialized (
       select u.occurred_at_ms, ${of("u")}
       from reconcile_new_events as tracked
       cross join usage_events as u on u.event_id = tracked.event_id
       where tracked.environment_id = ?1 and u.environment_id = ?1 and u.parser_version = ?2
     ),
     sessions as materialized (
       select client, session_id
       from (select distinct client, session_id from inserted) as i
       where exists (
         select 1 from reconcile_sessions as reported
         where reported.environment_id = ?1
           and reported.client = i.client
           and reported.session_id = i.session_id)
     ),
     replacements as materialized (
       select ${content}, count(*) as available from inserted group by ${content}
     ),
     stale as (
       select old.rowid as row, replacements.available,
         row_number() over (
           partition by ${of("old")}
           order by exists (
             select 1 from inserted
             where ${same("inserted", "old")} and inserted.occurred_at_ms = old.occurred_at_ms
           ) desc, old.occurred_at_ms, old.event_id) as nth
       from sessions
       cross join usage_events as old
         on old.environment_id = ?1
           and old.session_id = sessions.session_id
           and old.client = sessions.client
       cross join replacements on ${same("replacements", "old")}
       where old.parser_version <> ?2
     )
     delete from usage_events where rowid in (select row from stale where nth <= available)`,
    [environmentId, parserVersion],
  );
  await forgetReconciliation(db, environmentId);
  return result.changes;
}

function eventBindings(e: UsageEvent) {
  return [
    e.eventId,
    e.environmentId,
    e.client,
    e.providerId,
    e.modelId,
    e.sessionId,
    e.sessionTitle,
    e.workspaceKey,
    e.workspaceLabel,
    e.agent,
    e.occurredAtMs,
    e.sourceOffsetMinutes,
    e.sourceTimezone,
    e.sourceLocalDate,
    e.inputTokens,
    e.outputTokens,
    e.cacheReadTokens,
    e.cacheWriteTokens,
    e.reasoningTokens,
    e.messageCount,
    e.isTurnStart ? 1 : 0,
    e.durationMs,
    e.cost,
    e.costSource,
    e.cacheSavings ?? null,
    e.costIsComplete ? 1 : 0,
    e.modelAttributionConflicted ? 1 : 0,
    e.parserVersion,
  ];
}

/** Last success survives failed attempts; stale responses never replace newer
 * state. Collection time belongs to the source, never to the phone merge.
 * `latestPlausibleMs` is the newest collection time that can be real (the
 * phone's clock plus a tolerance): a stored reading stamped later than it was
 * taken on a machine clock that ran ahead, and would otherwise block every
 * newer reading until real time caught up with the bad stamp. */
export async function mergeQuota(
  db: SQLiteDatabase,
  environmentId: string | null,
  q: MachineQuotaInput,
  fetchedAt: string,
  latestPlausibleMs: number | null = null,
): Promise<void> {
  await db.runAsync(
    `insert into quota_snapshots
    (row_key,environment_id,provider,account_key,account_label,plan,metric,used_percent,remaining_percent,remaining_label,resets_at,credit_status,spend_control,status,error,fetched_at)
    values (${Array(16).fill("?").join(",")})
    on conflict(row_key) do update set account_label=excluded.account_label,plan=excluded.plan,
      used_percent=excluded.used_percent,remaining_percent=excluded.remaining_percent,
      remaining_label=excluded.remaining_label,resets_at=excluded.resets_at,
      credit_status=excluded.credit_status,spend_control=excluded.spend_control,
      error=excluded.error,fetched_at=excluded.fetched_at
    where julianday(excluded.fetched_at)>=julianday(quota_snapshots.fetched_at)
       or julianday(quota_snapshots.fetched_at)>julianday(?)`,
    [
      quotaMirrorKey(
        environmentId,
        q.provider,
        q.accountKey,
        q.metric,
        q.status,
      ),
      environmentId,
      q.provider,
      q.accountKey,
      q.accountLabel,
      q.plan,
      q.metric,
      q.usedPercent,
      q.remainingPercent,
      q.remainingLabel,
      q.resetsAt,
      q.creditStatus ? JSON.stringify(q.creditStatus) : null,
      q.spendControl ? JSON.stringify(q.spendControl) : null,
      q.status,
      q.error,
      fetchedAt,
      // julianday(null) is null, which leaves the guard as it was.
      latestPlausibleMs === null ? null : new Date(latestPlausibleMs).toISOString(),
    ],
  );
}

/** A provider can stop reporting a metric (a promotional tier ends, a plan
 * drops a limit). For each provider account this machine just read
 * successfully, drop its stored successful metrics the reading no longer
 * contains. Only rows older than the reading go, so a stale response cannot
 * retire a fresher one; a row stamped implausibly far ahead goes as well.
 * Caller holds the mirror write lock and transaction. */
export async function retireUnreportedQuotas(
  db: SQLiteDatabase,
  environmentId: string,
  readings: readonly { quota: MachineQuotaInput; fetchedAt: string }[],
  latestPlausibleMs: number | null = null,
): Promise<void> {
  const accounts = new Map<string, { provider: string; accountKey: string; metrics: Set<string>; oldest: string }>();
  for (const { quota, fetchedAt } of readings) {
    if (quota.status !== "ok") continue;
    const id = JSON.stringify([quota.provider, quota.accountKey]);
    const account = accounts.get(id);
    if (!account)
      accounts.set(id, { provider: quota.provider, accountKey: quota.accountKey, metrics: new Set([quota.metric]), oldest: fetchedAt });
    else {
      account.metrics.add(quota.metric);
      if (Date.parse(fetchedAt) < Date.parse(account.oldest)) account.oldest = fetchedAt;
    }
  }
  const plausible = latestPlausibleMs === null ? null : new Date(latestPlausibleMs).toISOString();
  for (const { provider, accountKey, metrics, oldest } of accounts.values()) {
    const kept = [...metrics];
    await db.runAsync(
      `delete from quota_snapshots
        where environment_id=? and provider=? and account_key=? and status='ok'
          and metric not in (${kept.map(() => "?").join(",")})
          and (julianday(fetched_at)<julianday(?) or julianday(fetched_at)>julianday(?))`,
      [environmentId, provider, accountKey, ...kept, oldest, plausible],
    );
  }
}

/** Caller holds the mirror write lock and transaction. Keep 24 hours locally;
 * overlapping peer histories do not create duplicate samples. */
export async function mergeMetrics(
  db: SQLiteDatabase,
  environmentId: string,
  metrics: import("@burn/sync-api").MachineMetricInput[],
  now: number,
  assertActive: () => void,
  /** Machine clock after a rollback: samples stamped later than this were
   * taken on the wrong clock and would sit on top as the "latest" reading. */
  dropAfterMs: number | null = null,
): Promise<number> {
  const columns = ["id", "environment_id", "captured_at_ms", "cpu_load_pct", "cpu_temp_c",
    "ram_used_pct", "ram_temp_c", "gpu_util_pct", "gpu_temp_c"];
  const content = columns.slice(3);
  let changed = 0;
  if (dropAfterMs !== null)
    changed += (
      await db.runAsync("delete from machine_metrics where environment_id=? and captured_at_ms>?", [
        environmentId,
        dropAfterMs,
      ])
    ).changes;
  for (let start = 0; start < metrics.length; start += 32) {
    assertActive();
    const chunk = metrics.slice(start, start + 32);
    const result = await db.runAsync(
      `insert into machine_metrics (${columns.join(",")}) values
       ${chunk.map(() => `(${columns.map(() => "?").join(",")})`).join(",")}
       on conflict(id) do update set ${content.map((c) => `${c}=excluded.${c}`).join(",")}
       where (${content.join(",")}) is not (${content.map((c) => `excluded.${c}`).join(",")})`,
      chunk.flatMap((m) => [machineMetricId(environmentId, m.capturedAtMs), environmentId,
        m.capturedAtMs, m.cpuLoadPct, m.cpuTempC, m.ramUsedPct, m.ramTempC, m.gpuUtilPct, m.gpuTempC]),
    );
    changed += result.changes;
  }
  assertActive();
  const removed = await db.runAsync("delete from machine_metrics where environment_id=? and captured_at_ms<?",
    [environmentId, now - 86_400_000]);
  return changed + removed.changes;
}
