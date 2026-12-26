/**
 * Local mirror of machine data in expo-sqlite (WAL). All screens render
 * from here first — nothing blocks on the network (engineering convention).
 * Day/month/year bucketing happens at render time from UTC instants (D8);
 * no pre-bucketed day keys are ever stored.
 */
import * as SQLite from "expo-sqlite";
import { withWriteLock } from "./writelock";

export type { SQLiteDatabase } from "expo-sqlite";

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export function openDb(): Promise<SQLite.SQLiteDatabase> {
  if (dbPromise === null) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync("burn.db");
      await db.execAsync("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      await db.execAsync(`
        create table if not exists environments (
          id text primary key,
          slug text not null unique,
          display_name text not null,
          host_group text,
          os_kind text not null,
          reporter_version text,
          tokscale_version text,
          export_schema integer,
          reporting_timezone text,
          last_heartbeat_at text,
          last_success_at text,
          last_error text,
          live_endpoint text,
          -- Which installation this row is, and the slug it reports now
          -- (packages/sync-api keys.ts); null until a reporter says.
          install_id text,
          reported_slug text
        );
        create table if not exists usage_events (
          event_id text primary key,
          environment_id text not null,
          client text not null,
          provider_id text not null,
          model_id text not null,
          session_id text not null,
          session_title text,
          workspace_key text,
          workspace_label text,
          agent text,
          occurred_at_ms integer not null,
          source_offset_minutes integer,
          source_timezone text,
          source_local_date text,
          input_tokens integer not null default 0,
          output_tokens integer not null default 0,
          cache_read_tokens integer not null default 0,
          cache_write_tokens integer not null default 0,
          reasoning_tokens integer not null default 0,
          message_count integer not null default 1,
          is_turn_start integer not null default 0,
          duration_ms integer,
          cost text not null default '0',
          cost_source text not null default 'unknown',
          -- Decimal USD, 'unpriced' (no API rate), or null (not reported).
          cache_savings text,
          cost_is_complete integer not null default 0,
          model_attribution_conflicted integer not null default 0,
          parser_version text not null default 'unknown'
        );
        create index if not exists usage_events_occurred_idx on usage_events (occurred_at_ms);
        create index if not exists usage_events_session_idx on usage_events (environment_id, session_id);
        -- A row that moves to another UTC day also changes the day it leaves, which
        -- the page that moved it never names. That day's digest no longer proves what
        -- the phone holds (forgetProof in direct.ts covers the days a page does name).
        create trigger if not exists usage_events_left_day
          after update of occurred_at_ms on usage_events
          when old.occurred_at_ms / 86400000 <> new.occurred_at_ms / 86400000
        begin
          update kv set value = json_remove(value, '$."' || (old.occurred_at_ms / 86400000) || '"')
          where key = 'direct_digests_' || old.environment_id;
        end;
        create table if not exists quota_snapshots (
          row_key text primary key,
          environment_id text,
          provider text not null,
          account_key text not null,
          account_label text,
          plan text,
          metric text not null,
          used_percent real,
          remaining_percent real,
          remaining_label text,
          resets_at text,
          credit_status text,
          spend_control text,
          status text not null,
          error text,
          fetched_at text not null
        );
        create table if not exists machine_metrics (
          id text primary key,
          environment_id text not null,
          captured_at_ms integer not null,
          cpu_load_pct real not null,
          cpu_temp_c real,
          ram_used_pct real not null,
          ram_temp_c real,
          gpu_util_pct real,
          gpu_temp_c real
        );
        create index if not exists machine_metrics_env_time_idx on machine_metrics (environment_id, captured_at_ms);
        create table if not exists kv (key text primary key, value text not null);
        -- Sessions reported by the in-progress full reconciliation snapshot;
        -- key documented in packages/sync-api keys.ts.
        create table if not exists reconcile_sessions (
          environment_id text not null,
          client text not null,
          session_id text not null,
          primary key (environment_id, client, session_id)
        ) without rowid;
        -- Rows a full reconciliation inserted (new event ids): the only rows
        -- that can stand in for a re-keyed older-parser row.
        create table if not exists reconcile_new_events (
          environment_id text not null,
          event_id text not null,
          primary key (environment_id, event_id)
        ) without rowid;
        create table if not exists direct_machines (
          id text primary key,
          slug text not null unique,
          base_url text not null,
          display_name text not null,
          added_at text not null,
          last_ping_at text,
          last_error text
        );
        -- Replaced by usage_events.cache_savings; only demo data ever filled it.
        drop table if exists model_prices;
      `);
      // C1 parity: installs created before export_schema existed get the column
      // added here; fresh installs already have it from the create block.
      try {
        await db.execAsync("alter table environments add column export_schema integer");
      } catch {
        /* column already exists */
      }
      // Older installs retain their machine endpoint for upgrade registration.
      try {
        await db.execAsync("alter table environments add column live_endpoint text");
      } catch {
        /* column already exists */
      }
      for (const column of ["install_id", "reported_slug"]) {
        try {
          await db.execAsync(`alter table environments add column ${column} text`);
        } catch {
          /* column already exists */
        }
      }
      try {
        await db.execAsync("alter table machine_metrics add column ram_temp_c real");
      } catch {
        /* column already exists */
      }
      try {
        await db.execAsync("alter table usage_events add column cache_savings text");
      } catch {
        /* column already exists */
      }
      return db;
    })();
  }
  return dbPromise;
}

export async function kvGet(db: SQLite.SQLiteDatabase, key: string): Promise<string | null> {
  const row = await db.getFirstAsync<{ value: string }>("select value from kv where key = ?", [key]);
  return row?.value ?? null;
}

export async function kvSet(db: SQLite.SQLiteDatabase, key: string, value: string): Promise<void> {
  await db.runAsync("insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", [
    key,
    value,
  ]);
}

/**
 * Wipes synced data + sync state. Preference keys (reporting_timezone,
 * theme_mode) survive — they are user settings, not data;
 * callers set `mode` explicitly after a reset.
 */
export function resetDb(db: SQLite.SQLiteDatabase): Promise<void> {
  return withWriteLock(() => wipeForReseed(db));
}

/** Same deletes as resetDb, for callers already holding the write lock. */
export async function wipeForReseed(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync("delete from usage_events");
    await db.runAsync("delete from machine_metrics");
    await db.runAsync("delete from environments");
    await db.runAsync("delete from quota_snapshots");
    await db.runAsync("delete from direct_machines");
    await db.runAsync("delete from reconcile_sessions");
    await db.runAsync("delete from reconcile_new_events");
    await db.runAsync(
      "delete from kv where key not in ('reporting_timezone', 'theme_mode')",
    );
  });
}
