/**
 * Every order of a small world, for the pull coordination alone: two machines,
 * up to three requests of any kind, and each event read and quota read ending
 * whenever it likes, one of them badly. States already seen are not explored
 * again, so this is exhaustive and still quick.
 */
import { afterEach, expect, test } from "bun:test";
import type { SQLiteDatabase } from "expo-sqlite";
import { cancelPass, describePass, requestPull, type PassRequest, type Round } from "../src/lib/pull-pass";
import { advanceSyncGeneration, subscribePullProgress } from "../src/lib/sync-state";

const MACHINES = ["a", "b"];
/** Requests by the app, then what can end them early. */
const KINDS = ["refresh", "refresh a", "follow up a", "continue", "full a", "abort", "reset"] as const;
type Kind = (typeof KINDS)[number];
/** "gone": the machine did not answer at all, so its quotas were never asked. */
type End = "ok" | "fail" | "gone" | "partial";
/** "abort 1": the caller of request 1 gives up. */
type Action = { issue: Kind } | { end: string; how: End };
interface Status { environmentId: string; state: "live" | "error"; request: number }
interface Read { machine: string; request: number; what: "events" | "quotas"; rows: number; close: (how: End) => void }
interface Request {
  kind: Kind; caller: AbortController; outcome: "pending" | "cancelled" | "ok" | "BROKEN";
  /** Rows of each machine this request must see in the mirror once it is done. */
  owed: Record<string, number>; statuses: Status[]; opener: number | null; joined: boolean;
}

class World {
  readonly db = {} as SQLiteDatabase;
  /** Rows written on each machine, and how many of them the mirror holds. */
  rows = 0;
  stored: Record<string, number> = { a: 0, b: 0 };
  unfinished: Record<string, boolean> = { a: false, b: false };
  /** Rows there when the machine's latest completed read began. */
  followed: Record<string, number> = { a: 0, b: 0 };
  outcome: Record<string, number> = { a: 0, b: 0 };
  open = new Map<string, Read>();
  requests: Request[] = [];
  steps = 0;
  faults = 0;
  opener: number | null = null;
  asks = 0;
  running: { machine: string; request: number; ask: number; fetching: boolean }[] = [];
  quotasOk = new Set<string>();
  /** Quota reads begun, and the last one known to have failed, per machine. */
  quotaReads = 0;
  quotasFailed: Record<string, number> = { a: 0, b: 0 };
  /** History left by a refresh of the open pass: the continuation's. */
  left = new Set<string>();
  pill: { ids: string[]; settled: Set<string> } = { ids: [], settled: new Set() };
  problems: string[] = [];
  private readonly unsubscribe = subscribePullProgress((db, event) => {
    if (db !== this.db) return;
    if (event.kind === "begin") this.pill = { ids: event.machines, settled: new Set() };
    else this.pill.settled.add(event.environmentId);
  });
  close() { this.unsubscribe(); }
  get syncing() { return this.pill.ids.some((id) => !this.pill.settled.has(id)); }
  check(holds: boolean, problem: string) { if (!holds) this.problems.push(problem); }

  private read(signal: AbortSignal, request: number, machine: string, what: Read["what"]): Promise<End> {
    if (signal.aborted) return Promise.reject(new Error("aborted"));
    const same = [...this.open.values()].filter((read) => read.machine === machine && read.what === what);
    this.check(same.length === 0, `two ${what} reads of ${machine} at once`);
    let name = `${what} ${machine}${request}`;
    while (this.open.has(name)) name += "'";
    return new Promise((resolve, reject) => {
      const done = () => this.open.delete(name);
      this.open.set(name, { machine, request, what, rows: this.rows, close: (how) => { done(); resolve(how); } });
      signal.addEventListener("abort", () => { done(); reject(new Error("aborted")); }, { once: true });
    });
  }
  /** The shape of `pullDirectUnlocked`, with rows as a number. */
  private async work(round: Round<Status>, asked: PassRequest, request: number): Promise<Status[]> {
    await Promise.resolve();
    round.assertActive();
    const ids = MACHINES.filter((id) =>
      (!asked.environmentId || id === asked.environmentId) && round.wants(id) && (!asked.continuation || this.unfinished[id]));
    if (ids.length === 0) return [];
    round.begin(ids);
    return Promise.all(ids.map((machine) => round.ask(machine, async (ask) => {
      const order = ++this.asks;
      const me = { machine, request, ask: order, fetching: true };
      this.running.push(me);
      this.check(!this.left.has(machine), `${machine} has history left, but is asked from the start`);
      try {
        const gone = new AbortController();
        const failedBefore = this.quotasFailed[machine]!;
        const passKey = `${this.opener} ${machine}`;
        const quotas = ask.once("quotas", async () => {
          if (asked.followUp || asked.continuation) return { error: null, read: Infinity };
          this.check(!this.quotasOk.has(passKey), `quotas of ${machine} read again`);
          const read = ++this.quotaReads;
          const how = await this.read(AbortSignal.any([round.signal, gone.signal]), request, machine, "quotas");
          round.assertActive();
          if (how === "ok") this.quotasOk.add(passKey);
          else this.quotasFailed[machine] = read;
          return { error: how === "ok" ? null : "failed", read };
        });
        const events = (async () => {
          this.check(!this.running.some((other) => other !== me && other.machine === machine && other.fetching), `two asks fetch ${machine} at once`);
          const { rows } = this;
          const how = await this.read(round.signal, request, machine, "events");
          round.assertActive();
          if (how === "gone") gone.abort();
          if (how === "fail" || how === "gone") throw new Error("failed");
          this.unfinished[machine] = how === "partial";
          if (how === "ok") {
            this.check(rows >= this.stored[machine]!, `${machine} went back`);
            this.stored[machine] = rows;
            this.followed[machine] = rows;
          }
          me.fetching = false;
          if (how === "partial" && !asked.followUp) this.left.add(machine);
          ask.endEvents(how === "ok" ? "done" : "partial");
        })();
        events.catch(() => { me.fetching = false; ask.endEvents("done"); });
        quotas.catch(() => {});
        const state = await events.then(() => "live" as const, () => "error" as const);
        const quota = gone.signal.aborted ? null : (await Promise.allSettled([quotas]))[0];
        round.assertActive();
        if (quota?.status === "fulfilled") this.check(quota.value.read > failedBefore, `failed quotas of ${machine} not read again`);
        await ask.earlier;
        round.assertActive();
        this.check(order > this.outcome[machine]!, `an older outcome of ${machine} recorded last`);
        this.outcome[machine] = order;
        return { environmentId: machine, state, request };
      } finally {
        this.running.splice(this.running.indexOf(me), 1);
      }
    })));
  }

  private issue(kind: Kind) {
    const request = this.requests.length;
    const caller = new AbortController();
    const entry: Request = { kind, caller, outcome: "pending", owed: {}, statuses: [], opener: null, joined: false };
    this.requests.push(entry);
    if (kind === "abort" || kind === "reset") {
      entry.outcome = "ok";
      if (kind === "abort") return this.requests.findLast((r) => r.outcome === "pending")?.caller.abort();
      this.left.clear();
      advanceSyncGeneration(this.db);
      cancelPass(this.db);
      // As app-context does; the machines keep what they have.
      this.pill = { ids: [], settled: new Set() };
      return;
    }
    if (kind !== "follow up a") this.rows++;
    const running = describePass(this.db) === null ? null : this.requests[this.opener!]!;
    for (const id of MACHINES) {
      if (kind === "continue" || (kind !== "refresh" && id === "b")) continue;
      // The same request shares a read that is already running, and a full
      // reconciliation is only ever run once at a time.
      const shared = [...this.open.values()].find((read) => read.machine === id && read.what === "events" && !this.requests[read.request]!.kind.startsWith("follow"));
      entry.owed[id] = kind === "follow up a" ? this.followed[id]! : running?.kind !== kind ? this.rows
        : kind === "full a" ? running.owed[id]! : shared?.rows ?? this.rows;
    }
    if (running === null) this.opener = request;
    entry.opener = this.opener;
    requestPull<PassRequest, Status>(this.db, {
      signal: caller.signal, ...(kind.endsWith(" a") ? { environmentId: "a" } : {}),
      ...(kind === "follow up a" ? { followUp: true } : {}), ...(kind === "continue" ? { continuation: true } : {}),
      ...(kind === "full a" ? { full: true } : {}),
    }, (round, asked) => {
      if (!round.wants("nobody")) {
        const joins = (kind: Kind) => kind === "refresh" || kind === "refresh a";
        this.check(joins(this.requests[this.opener!]!.kind) && (joins(kind) || kind === "follow up a"), `${kind} joined a pass of another kind`);
        for (const ask of this.running)
          if (ask.fetching && round.wants(ask.machine))
            this.check(joins(kind) && this.requests[ask.request]!.kind === "follow up a", `${kind} lined up behind a refresh`);
        entry.joined = true;
        return this.work(round, asked, request);
      }
      // Queued requests open their own pass when their turn comes.
      this.opener = request;
      this.left.clear();
      this.quotasOk.clear();
      return this.work(round, asked, request);
    }).then((statuses) => {
      entry.outcome = "ok";
      entry.statuses = statuses;
      if (kind !== "refresh" && kind !== "refresh a" && kind !== "full a") return;
      for (const [id, rows] of Object.entries(entry.owed)) {
        const status = statuses.find((s) => s.environmentId === id);
        this.check(status !== undefined, `request ${request} heard nothing of ${id}`);
        this.check(this.stored[id]! >= rows || status?.state === "error" || this.unfinished[id]!, `request ${request} lost rows of ${id}`);
      }
    }, (error: Error) => {
      const why = error.message === "direct pull cancelled" && (caller.signal.aborted
        || this.requests.slice(request).some((r) => r.kind === "reset") || this.requests[entry.opener!]!.caller.signal.aborted);
      entry.outcome = why ? "cancelled" : "BROKEN";
      this.check(why, `request ${request} rejected: ${error.message}`);
    });
  }

  async take(action: Action) {
    if ("issue" in action) this.issue(action.issue);
    else {
      if (action.how !== "ok") this.faults++;
      this.open.get(action.end)!.close(action.how);
    }
    // Macrotask: every microtask the action set off has run.
    await new Promise((resolve) => setImmediate(resolve));
    for (const { machine, request } of this.running) {
      const { kind } = this.requests[request]!;
      if (kind !== "follow up a") this.check(this.pill.ids.includes(machine) && !this.pill.settled.has(machine), `the pill hides that ${machine} is being asked`);
    }
    if ("issue" in action) {
      const last = this.requests.at(-1)!;
      if (action.issue === "reset") this.check(this.requests.every((r) => r.outcome !== "pending"), "reset left a request pending");
      for (const read of this.open.values()) this.check(!this.requests[read.request]!.caller.signal.aborted, "a cancelled request still reads");
      if (last.kind === "follow up a" && this.requests[last.opener!]!.kind.startsWith("refresh"))
        this.check(last.joined || last.outcome === "ok", "a follow-up waits for the pass");
    }
    if (this.open.size === 0) {
      this.check(this.requests.every((r) => r.outcome !== "pending"), "a request never settles");
      this.check(!this.syncing, "the pill never ends");
      this.check(describePass(this.db) === null, "a pass is left behind");
      // Whatever a follow-up was for has arrived, unless something went wrong.
      if (this.faults === 0 && !this.requests.some((r) => r.kind === "abort" || r.kind === "reset"))
        for (const r of this.requests) for (const [id, rows] of Object.entries(r.owed)) this.check(this.stored[id]! >= rows, `${r.kind} lost rows of ${id}`);
    }
  }
  actions(requests: number): Action[] {
    const next: Action[] = [];
    if (this.requests.length < requests) for (const issue of KINDS) next.push({ issue });
    for (const [end, read] of this.open) {
      next.push({ end, how: "ok" });
      if (this.faults === 0) next.push({ end, how: "fail" });
      if (this.faults === 0 && read.what === "events") next.push({ end, how: "partial" }, { end, how: "gone" });
    }
    return next;
  }
  /** Everything that can still matter, without the numbers that only say how
   * the world got here. */
  key() {
    const live = this.requests.filter((r, i) => r.outcome === "pending" || i === this.opener || this.running.some((ask) => ask.request === i));
    const name = (request: number) => live.indexOf(this.requests[request]!);
    // Rows a done request is still owed; the last check asks for them.
    const due = MACHINES.map((id) => Math.max(0, ...this.requests.map((r) => r.owed[id] ?? 0)));
    const amounts = [this.rows, ...due, ...MACHINES.flatMap((id) => [this.stored[id]!, this.followed[id]!]),
      ...live.flatMap((r) => Object.values(r.owed)), ...[...this.open.values()].map((read) => read.rows)];
    const order = [...new Set(amounts)].sort((a, b) => a - b);
    const rank = (rows: number) => order.indexOf(rows);
    return JSON.stringify([
      describePass(this.db), this.requests.length, this.faults, rank(this.rows), due.map(rank),
      MACHINES.map((id) => [rank(this.stored[id]!), rank(this.followed[id]!), this.unfinished[id], this.pill.ids.includes(id) && !this.pill.settled.has(id)]),
      [...this.left], MACHINES.map((id) => this.quotasFailed[id]! > 0),
      this.requests.some((r) => r.kind === "abort" || r.kind === "reset"), this.opener === null ? null : name(this.opener),
      [...this.quotasOk].filter((key) => key.startsWith(`${this.opener} `)).map((key) => key.at(-1)),
      live.map((r) => [r.kind, r.outcome, Object.entries(r.owed).map(([id, rows]) => [id, rank(rows)]), r.opener === null ? null : name(r.opener), r.caller.signal.aborted]),
      [...this.open.values()].map((read) => [read.machine, read.what, name(read.request), rank(read.rows)].join()).sort(),
      this.running.map((ask) => [ask.machine, name(ask.request), ask.fetching]),
    ]);
  }
}

test("every order of three requests on two machines", async () => {
  const seen = new Set<string>();
  const todo: Action[][] = [[]];
  for (let path = todo.pop(); path; path = todo.pop()) {
    const world = new World();
    for (const action of path) await world.take(action);
    // Follow one order to its end; the others branching off it come later.
    for (;;) {
      if (world.problems.length > 0)
        throw new Error(`${world.problems.join("; ")}\nafter ${path.map((a) => "issue" in a ? a.issue : `${a.end} ${a.how}`).join(" > ")}`);
      const key = world.key();
      if (seen.has(key)) break;
      seen.add(key);
      const [first, ...others] = world.actions(3);
      for (const other of others) todo.push([...path, other]);
      if (!first) break;
      path = [...path, first];
      await world.take(first);
    }
    world.close();
  }
  if (process.env["SHOW"]) console.log({ states: seen.size });
  expect(seen.size).toBeGreaterThan(1000);
}, 60_000);

/** A pass whose machine a has answered, held open by b. */
async function heldOpen() {
  const db = {} as SQLiteDatabase;
  let release = () => {};
  const settled: string[] = [];
  cleanups.push(subscribePullProgress((changed, event) => { if (changed === db && event.kind === "settled") settled.push(event.environmentId); }));
  const status = (environmentId: string) => ({ environmentId, state: "live" as const });
  const first = requestPull(db, {}, (round) => {
    round.begin(MACHINES);
    return Promise.all(MACHINES.map((id) => round.ask(id, async (ask) => {
      ask.endEvents("done");
      if (id === "b") await new Promise<void>((resolve) => (release = resolve));
      return status(id);
    })));
  });
  await flush();
  expect(settled).toEqual(["a"]);
  return { db, first, settled, status, release: () => release() };
}
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a refresh that never gets to ask leaves the machine free and the pill ended", async () => {
  const { db, first, settled, release } = await heldOpen();
  const caller = new AbortController();
  // Cancelled, or its machine removed, while it was still listing machines.
  const second = requestPull(db, { signal: caller.signal, environmentId: "a" }, async (round) => {
    await flush();
    round.assertActive();
    return [];
  });
  caller.abort();
  expect(second).rejects.toThrow("cancelled");
  await flush();
  await flush();
  expect(settled).toEqual(["a", "a"]);
  expect(describePass(db)).toContain('["a","done",false,0');
  release();
  await first;
  await flush();
  expect(describePass(db)).toBeNull();
});

test("a cancelled request is over only when all it asked has stopped", async () => {
  const db = {} as SQLiteDatabase;
  const caller = new AbortController();
  let stopped = false;
  const only = requestPull(db, { signal: caller.signal }, (round) => {
    round.begin(MACHINES);
    return Promise.all(MACHINES.map((id) => round.ask(id, async () => {
      await new Promise((resolve) => round.signal.addEventListener("abort", resolve, { once: true }));
      // b is in the middle of a write.
      if (id === "b") { await flush(); stopped = true; }
      round.assertActive();
      return { environmentId: id, state: "live" as const };
    })));
  });
  await flush();
  caller.abort();
  await expect(only).rejects.toThrow("cancelled");
  expect(stopped).toBe(true);
  expect(describePass(db)).toBeNull();
});
