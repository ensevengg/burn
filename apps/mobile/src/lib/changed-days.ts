import { DAY_MS, eventPageCursor, type LiveDigestsPage } from "@burn/sync-api";
import type { SQLiteDatabase } from "expo-sqlite";

/** Whole UTC days `[since, until)` in epoch ms; `until` null runs to the end
 * of the snapshot. */
export type DayRange = [since: number, until: number | null];

/** What is left of a reconciliation that downloads only changed days. `cursor`
 * continues `ranges[0]`; the ranges run newest first. */
export interface ChangedDaysPlan {
  cursor: string;
  ranges: DayRange[];
}

/** The first page of a range, on the snapshot the digests describe. The range
 * reaching the end of history is read newest first, like any other window; a
 * bounded one ascends so it can stop at its last day. */
export function rangeCursor(snapshotId: string, [since, until]: DayRange): string {
  return eventPageCursor(snapshotId, since, 0, until === null ? "desc" : "asc");
}

/**
 * The parts of history to download when `held` digests cover the rest, or null
 * when the single window from `sinceMs` (`earliestChangedDayMs`) is as good.
 * A day only the phone holds needs no download: the mirror keeps rows a
 * machine pruned, and a row that moved changed its new day's digest too.
 * Each range costs at least one page of `pageRows`, part of it rows past the
 * range's end, so ranges less than a page apart are downloaded as one.
 */
export async function planChangedDays(
  db: SQLiteDatabase,
  environmentId: string,
  held: Readonly<Record<string, string>>,
  listed: LiveDigestsPage,
  sinceMs: number,
  pageRows: number,
): Promise<ChangedDaysPlan | null> {
  const newest = listed.days.at(-1)?.[0];
  const ranges: [since: number, until: number][] = [];
  for (const [day, digest] of listed.days) {
    if (held[String(day)] === digest) continue;
    const start = day * DAY_MS;
    const last = ranges.at(-1);
    // Days between two ranges match the machine's, so the mirror's own rows
    // tell how much a split would skip.
    if (last && (last[1] === start || !(await holdsRows(db, environmentId, last[1], start, pageRows))))
      last[1] = start + DAY_MS;
    else ranges.push([start, start + DAY_MS]);
  }
  if (ranges.length === 0) return null;
  const plan = ranges
    .map(([since, until]): DayRange => [since, until === (newest! + 1) * DAY_MS ? null : until])
    .reverse();
  if (plan.length === 1 && plan[0]![0] === sinceMs && plan[0]![1] === null) return null;
  return { cursor: rangeCursor(listed.snapshotId, plan[0]!), ranges: plan };
}

async function holdsRows(
  db: SQLiteDatabase,
  environmentId: string,
  sinceMs: number,
  untilMs: number,
  count: number,
): Promise<boolean> {
  const row = await db.getFirstAsync<{ n: number }>(
    `select count(*) as n from (select 1 from usage_events
       where environment_id=? and occurred_at_ms>=? and occurred_at_ms<? limit ?)`,
    [environmentId, sinceMs, untilMs, count],
  );
  return (row?.n ?? 0) >= count;
}
