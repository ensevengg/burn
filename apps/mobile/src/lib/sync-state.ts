import type { SQLiteDatabase } from "expo-sqlite";
export type MirrorChange = "events" | "quotas" | "machines" | "systems";
const generations = new WeakMap<SQLiteDatabase, number>();
export const syncGeneration = (db: SQLiteDatabase): number => generations.get(db) ?? 0;
export const advanceSyncGeneration = (db: SQLiteDatabase): void => {
  generations.set(db, syncGeneration(db) + 1);
};
const listeners = new Set<(db: SQLiteDatabase, kind: MirrorChange) => void>();
export function subscribeMirrorChanges(
  listener: (db: SQLiteDatabase, kind: MirrorChange) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function publishMirrorChange(db: SQLiteDatabase, kind: MirrorChange): void {
  for (const listener of listeners) listener(db, kind);
}

/**
 * Per-machine pull progress, published by the pull driver itself so that
 * coalesced callers (who share one pending promise) all observe it. UI-only:
 * nothing here gates writes.
 */
export type PullProgress =
  | { kind: "begin"; machines: string[] }
  | { kind: "settled"; environmentId: string; state: "live" | "offline" | "error" | "skipped" };
const progressListeners = new Set<(db: SQLiteDatabase, event: PullProgress) => void>();
export function subscribePullProgress(
  listener: (db: SQLiteDatabase, event: PullProgress) => void,
): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}
export function publishPullProgress(db: SQLiteDatabase, event: PullProgress): void {
  for (const listener of progressListeners) listener(db, event);
}

/**
 * Leading-and-trailing rate limit: the first request runs immediately, later
 * ones inside the window collapse into one run when it closes.
 */
export function coalesce(run: () => void, windowMs: number): { request(): void; flush(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let again = false;
  const open = () => {
    timer = setTimeout(() => {
      timer = null;
      if (!again) return;
      again = false;
      run();
      open();
    }, windowMs);
  };
  return {
    request() {
      if (timer !== null) {
        again = true;
        return;
      }
      run();
      open();
    },
    /** Run now if a request is still waiting for the window to close. */
    flush() {
      const waiting = again;
      this.cancel();
      if (waiting) run();
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      again = false;
    },
  };
}

/**
 * Which query families a mirror change re-reads. Events and systems re-read a
 * whole window (systems: a day of samples per machine), so a burst shows its
 * first change at once and the rest together, at most once per window. The
 * machine and quota lists are a few rows and always refetch at once.
 */
export function mirrorRefetcher(
  refetch: (family: MirrorChange) => void,
  windowMs: number,
): { changed(kind: MirrorChange): void; flush(): void } {
  const events = coalesce(() => refetch("events"), windowMs);
  const systems = coalesce(() => refetch("systems"), windowMs);
  return {
    changed(kind) {
      if (kind === "events") events.request();
      else if (kind === "systems") systems.request();
      else refetch(kind);
      // Systems shows machine names, endpoints and heartbeats too.
      if (kind === "machines") systems.request();
    },
    /** For teardown: a change still waiting is refetched, never dropped. */
    flush() {
      events.flush();
      systems.flush();
    },
  };
}
