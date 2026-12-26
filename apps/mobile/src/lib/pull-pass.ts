/**
 * Who may ask which machine when. One pass at a time asks the machines; it ends
 * with its slowest one, and an offline machine or a slow quota read can hold it
 * open long after the others answered. A refresh meanwhile asks those again
 * within the pass instead of settling for the answers it already had.
 *
 * Knows nothing about HTTP, SQL or events: `Work` does the asking.
 */
import type { SQLiteDatabase } from "expo-sqlite";
import { LiveError } from "@burn/sync-api";
import { linkedSignals } from "./transport";
import { publishPullProgress, syncGeneration, type PullProgress } from "./sync-state";

export interface PassRequest {
  environmentId?: string;
  full?: boolean;
  continuation?: boolean;
  followUp?: boolean;
  signal?: AbortSignal;
}
export interface AskStatus {
  environmentId: string;
  state: Extract<PullProgress, { kind: "settled" }>["state"];
}
/** Asks the machines `round.wants` and `request` select, each through `round.ask`. */
export type Work<R extends PassRequest, S extends AskStatus> = (round: Round<S>, request: R) => Promise<S[]>;

const cancelled = () => new LiveError("direct pull cancelled");

/** One ask of one machine. */
export class Ask {
  /**
   * - `fetching`: requesting events, or waiting for its turn to. Nobody else
   *   may ask the machine, so its event windows never overlap; only a refresh
   *   may line up behind a follow-up.
   * - `partial`: history is left to fetch, which is the continuation's.
   * - `done`: its events are in, or it failed. The machine may be asked again,
   *   even while this ask still waits for its quota read.
   */
  phase: "fetching" | "partial" | "done" = "fetching";
  private leave!: () => void;
  private finish!: () => void;
  /** Resolves when `phase` leaves `fetching`. */
  readonly fetched = new Promise<void>((resolve) => (this.leave = resolve));
  readonly finished = new Promise<void>((resolve) => (this.finish = resolve));

  constructor(
    readonly followUp: boolean,
    private readonly reads: Map<string, Promise<unknown>>,
    private readonly before: Ask | null,
  ) {}
  /** Resolves when the machine's previous ask is over. Work awaits it before it
   * records an outcome and returns, so that the newest one stays. */
  get earlier(): Promise<void> {
    return this.before?.finished ?? Promise.resolve();
  }
  /** Resolves when a follow-up this ask lined up behind has left the machine. */
  get turn(): Promise<void> {
    return this.before?.fetched ?? Promise.resolve();
  }
  /** This ask requests no more events. The first call counts. */
  endEvents(phase: "partial" | "done"): void {
    if (this.phase !== "fetching") return;
    this.phase = phase;
    this.leave();
  }
  end(): void {
    this.endEvents("done");
    this.finish();
  }
  /** Reads `channel` once per pass. Asked again while the read runs or after it
   * succeeded, the machine shares it: a late answer then has no newer one to
   * undo, and repeated refreshes do not pile up slow reads. A read that failed
   * is repeated. */
  once<T extends { error: string | null }>(channel: string, read: () => Promise<T>): Promise<T> {
    const reads = this.reads as Map<string, Promise<T>>;
    const shared = reads.get(channel);
    // Rejected means cancelled with the ask that started it, not with this one;
    // of several asks waiting for it, one repeats it.
    if (shared) return shared.catch(() => this.once(channel, read));
    const next = read();
    reads.set(channel, next);
    const drop = () => {
      if (reads.get(channel) === next) reads.delete(channel);
    };
    next.then((result) => { if (result.error !== null) drop(); }, drop);
    return next;
  }
}

/** A machine as the open pass sees it. */
interface Machine {
  /** Its latest ask; decides whether it may be asked again. */
  latest: Ask;
  /** Refreshes (not follow-ups) still asking it: progress the pill shows. */
  refreshes: number;
  reads: Map<string, Promise<unknown>>;
  /** Of the newest ask that is over. */
  status?: AskStatus;
}

interface Pass {
  request: PassRequest;
  controller: AbortController;
  machines: Map<string, Machine>;
  /** Settles when no ask is left. Replaced when a refresh joins. */
  over: Promise<AskStatus[]>;
}
const passes = new WeakMap<SQLiteDatabase, Pass>();
const cancellations = new WeakMap<SQLiteDatabase, number>();

/** Test seam: what the open pass remembers, or null when none is open. */
export function describePass(db: SQLiteDatabase): string | null {
  const pass = passes.get(db);
  return pass
    ? JSON.stringify([...pass.machines].map(([id, { latest, refreshes, reads, status }]) =>
        [id, latest.phase, latest.followUp, refreshes, [...reads.keys()], status?.state]))
    : null;
}

/** Aborts the open pass and everything queued behind it. */
export function cancelPass(db: SQLiteDatabase): void {
  cancellations.set(db, (cancellations.get(db) ?? 0) + 1);
  passes.get(db)?.controller.abort();
  passes.delete(db);
}

function claim(pass: Pass, id: string, followUp: boolean): Ask {
  const known = pass.machines.get(id);
  const reads: Machine["reads"] = known?.reads ?? new Map();
  const ask = new Ask(followUp, reads, known?.latest ?? null);
  if (known) known.latest = ask;
  const machine = known ?? { latest: ask, refreshes: 0, reads };
  if (!followUp) machine.refreshes++;
  pass.machines.set(id, machine);
  return ask;
}

/** May a request of this kind ask the machine now? */
const open = ({ latest }: Machine, followUp: boolean) =>
  latest.phase === "done" ||
  // A refresh does not settle for a running follow-up, which only brings what
  // was there before an earlier pull: it goes next.
  (!followUp && latest.followUp && latest.phase === "fetching");

/** The asks one request makes, within the pass it opened or joined. */
export class Round<S extends AskStatus> {
  private readonly started: Promise<unknown>[] = [];
  constructor(
    private readonly db: SQLiteDatabase,
    private readonly pass: Pass,
    private readonly followUp: boolean,
    readonly signal: AbortSignal,
    readonly assertActive: () => void,
    private readonly asks: Map<string, Ask>,
    private readonly joining: boolean,
  ) {}

  wants(id: string): boolean {
    return !this.joining || this.asks.has(id);
  }
  begin(ids: string[]): void {
    if (!this.joining) for (const id of ids) this.asks.set(id, claim(this.pass, id, this.followUp));
    // A follow-up is not progress to wait for.
    if (!this.followUp)
      publishPullProgress(this.db, {
        kind: "begin",
        machines: [...this.pass.machines].filter(([, machine]) => machine.refreshes > 0).map(([id]) => id),
      });
  }
  ask(id: string, run: (ask: Ask) => Promise<S>): Promise<S> {
    const ask = this.asks.get(id)!;
    this.asks.delete(id);
    const result = (async () => {
      let status: S | undefined;
      try {
        await ask.turn;
        this.assertActive();
        return (status = await run(ask));
      } finally {
        this.settle(id, ask, status);
      }
    })();
    this.started.push(result);
    return result;
  }
  /** Runs `work`; settles only when none of its asks is still running. */
  async run(work: () => Promise<S[]>): Promise<S[]> {
    try {
      return await work();
    } finally {
      await Promise.allSettled(this.started);
      // Cancelled, or the machine was removed, before its ask began.
      for (const [id, ask] of this.asks) this.settle(id, ask);
    }
  }
  /** One ask is over; without a status it was cancelled. */
  private settle(id: string, ask: Ask, status?: S): void {
    ask.end();
    const machine = this.pass.machines.get(id)!;
    if (!ask.followUp) machine.refreshes--;
    if (status) machine.status = status;
    // Each machine settles on its own clock; the UI shows progress without
    // waiting for the slowest (usually offline) machine.
    if (machine.refreshes === 0 && passes.get(this.db) === this.pass)
      publishPullProgress(this.db, { kind: "settled", environmentId: id, state: machine.status?.state ?? "skipped" });
  }
}

function runRound<R extends PassRequest, S extends AskStatus>(
  db: SQLiteDatabase, pass: Pass, request: R, work: Work<R, S>, signal: AbortSignal, joined?: Map<string, Ask>,
): Promise<S[]> {
  const generation = syncGeneration(db);
  const assertActive = () => {
    if (syncGeneration(db) !== generation || signal.aborted) throw cancelled();
  };
  const round = new Round<S>(db, pass, request.followUp === true, signal, assertActive, joined ?? new Map(), joined !== undefined);
  if (joined) round.begin([]);
  return round.run(() => work(round, request));
}

/** Makes `over` the end of the pass, answering with each machine's newest status. */
function holdOpen<S extends AskStatus>(db: SQLiteDatabase, pass: Pass, over: Promise<S[]>): Promise<S[]> {
  const newest = over
    .then((statuses) => statuses.map((status) => (pass.machines.get(status.environmentId)?.status as S | undefined) ?? status))
    .finally(() => {
      if (pass.over === newest && passes.get(db) === pass) passes.delete(db);
    });
  newest.catch(() => {});
  pass.over = newest;
  return newest;
}

/**
 * Runs `work` for `request`: in a new pass, within the open one, or after it.
 * A request the open pass already answers shares its result instead. Reset and
 * disconnect (`cancelPass`, a new sync generation) cancel everything; the
 * request's own signal cancels only what it asked.
 */
export function requestPull<R extends PassRequest, S extends AskStatus>(
  db: SQLiteDatabase, request: R, work: Work<R, S>,
): Promise<S[]> {
  const { signal } = request;
  if (signal?.aborted) return Promise.reject(cancelled());
  const pass = passes.get(db);
  if (!pass) return openPass(db, request, work);
  const running = pass.request;
  if (
    !running.full && !running.continuation && !running.followUp && !request.full && !request.continuation &&
    (!running.environmentId || running.environmentId === request.environmentId)
  ) {
    const followUp = request.followUp === true;
    const again = [...pass.machines]
      .filter(([id, machine]) => (!request.environmentId || id === request.environmentId) && open(machine, followUp))
      .map(([id]) => id);
    if (again.length > 0) return joinPass(db, pass, again, request, work);
    // The pass is asking this machine later than the pull being followed, and
    // is followed up itself if that answer is aged too.
    if (followUp) return Promise.resolve([]);
  }
  // Any pass resumes pending backfills, but a continuation skips quota and
  // health requests, so it cannot stand in for a regular refresh.
  if (
    running.environmentId === request.environmentId &&
    Boolean(running.full) === Boolean(request.full) &&
    (!running.continuation || request.continuation === true) &&
    (!running.followUp || request.followUp === true)
  )
    return pass.over as Promise<S[]>;
  // A different target/full replay must run after the current pass. Even an
  // all-machine pass may have captured membership before this target was added.
  const generation = syncGeneration(db);
  const epoch = cancellations.get(db) ?? 0;
  return pass.over
    .catch(() => {})
    .then(() => {
      if (syncGeneration(db) !== generation || (cancellations.get(db) ?? 0) !== epoch || signal?.aborted)
        throw cancelled();
      return requestPull(db, request, work);
    });
}

function openPass<R extends PassRequest, S extends AskStatus>(
  db: SQLiteDatabase, request: R, work: Work<R, S>,
): Promise<S[]> {
  const controller = new AbortController();
  const pass: Pass = { request, controller, machines: new Map(), over: Promise.resolve([]) };
  passes.set(db, pass);
  const relay = () => controller.abort(new Error("cancelled"));
  request.signal?.addEventListener("abort", relay, { once: true });
  const asks = runRound(db, pass, request, work, controller.signal)
    .finally(() => request.signal?.removeEventListener("abort", relay));
  return holdOpen(db, pass, asks);
}

/** Asks machines of the open pass again and keeps it open until they answer. */
function joinPass<R extends PassRequest, S extends AskStatus>(
  db: SQLiteDatabase, pass: Pass, ids: string[], request: R, work: Work<R, S>,
): Promise<S[]> {
  const linked = linkedSignals(pass.controller.signal, request.signal);
  const claimed = new Map(ids.map((id) => [id, claim(pass, id, request.followUp === true)]));
  const asks = runRound(db, pass, request, work, linked.signal, claimed).finally(linked.cancel);
  const before = pass.over as Promise<S[]>;
  const over = holdOpen(db, pass, Promise.allSettled([before, asks]).then(() => before));
  // One machine's refresh is done with that machine; the rest of the pass is
  // not its business.
  if (request.environmentId) return asks;
  return Promise.all([over, asks]).then(([statuses]) => statuses);
}
