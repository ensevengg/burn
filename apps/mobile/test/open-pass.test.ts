import { expect, test } from "bun:test";
import {
  LiveError, LiveUnreachableError, type LiveApi, type LiveEventsPage, type LiveQuotasPage, type MachineEventInput,
} from "@burn/sync-api";
import {
  addDirectMachine, cancelDirectPull, directEnvId, followUpDirectPull, pullDirectFromMachines, removeDirectMachine, type DirectPullOptions,
} from "../src/lib/direct";
import { advanceSyncGeneration, subscribePullProgress } from "../src/lib/sync-state";
import { mirrorFixture } from "./mirror-fixture";

const T0 = Date.parse("2026-12-01T00:00:00Z");

type Channel = "ping" | "events" | "quotas" | "metrics" | "scan";
type Answer = "go" | "fail";
const IDLE: Record<Channel, number> = { ping: 0, events: 0, quotas: 0, metrics: 0, scan: 0 };

/** A machine whose every answer can be held back and released by hand. */
class FakeMachine {
  rows: MachineEventInput[] = [];
  /** Rows per page; a history longer than one page needs several requests. */
  pageRows = 1000;
  scans = T0;
  quotas = (): LiveQuotasPage => ({ generatedAt: new Date(this.scans).toISOString(), quotas: [] });
  calls: Record<Channel, number> = { ...IDLE };
  sinces: number[] = [];
  running: Record<Channel, number> = { ...IDLE };
  peak: Record<Channel, number> = { ...IDLE };
  /** Set: serves this many rows, scanned then, like a reporter's warm snapshot. */
  warm: { rows: number; at: number } | null = null;
  /** Requests a follow-up has open: background work the pill does not show. */
  quiet = 0;
  private down = false;
  private readonly held = new Map<Channel, ((answer: Answer) => void)[]>();
  constructor(readonly slug: string) {}
  get id() { return directEnvId(this.slug); }
  get url() { return `http://${this.slug}:8787`; }
  get busy() { return Object.values(this.running).reduce((a, b) => a + b) > this.quiet; }
  hold(...channels: Channel[]) { for (const channel of channels) this.held.set(channel, this.held.get(channel) ?? []); }
  waiting(channel: Channel) { return this.held.get(channel)?.length ?? 0; }
  release(channel: Channel, answer: Answer = "go", keepHolding = false) {
    const waiting = this.held.get(channel) ?? [];
    if (keepHolding) this.held.set(channel, []);
    else this.held.delete(channel);
    for (const open of waiting) open(answer);
  }
  goOffline() {
    this.down = true;
    this.release("ping", "fail");
  }
  add(n: number) {
    for (let i = 0; i < n; i++) {
      const at = T0 - 1000 + this.rows.length;
      this.rows.push({
        client: "codex", providerId: "openai", modelId: "gpt-5.2", sessionId: "s1", sessionTitle: null, workspaceKey: null,
        workspaceLabel: null, agent: null, occurredAtMs: at, sourceOffsetMinutes: 0, sourceTimezone: "UTC", sourceLocalDate: "2026-11-30",
        inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, messageCount: 1, isTurnStart: true,
        durationMs: 1, cost: "0.01", costSource: "estimated", costIsComplete: true, modelAttributionConflicted: false,
        parserVersion: "tokscale-4.21.0", dedupKey: `${this.slug}-${this.rows.length}`,
      });
    }
    this.scans += 1000;
  }
  scan() { this.warm = { rows: this.rows.length, at: this.scans }; }
  private async answer<T>(channel: Channel, signal: AbortSignal | undefined, value: () => T, quiet = false): Promise<T> {
    if (signal?.aborted) throw new LiveUnreachableError("aborted");
    if (quiet) this.quiet++;
    this.calls[channel]++;
    this.peak[channel] = Math.max(this.peak[channel], ++this.running[channel]);
    try {
      const taken = value();
      const queue = this.held.get(channel);
      if (queue) {
        const answer = await new Promise<Answer>((resolve, reject) => {
          queue.push(resolve);
          signal?.addEventListener("abort", () => reject(new LiveUnreachableError("aborted")), { once: true });
        });
        if (answer === "fail") throw new LiveUnreachableError(`${this.slug} gone`);
      } else await Promise.resolve();
      if (this.down) throw new LiveUnreachableError(`${this.slug} is off`);
      if (signal?.aborted) throw new LiveUnreachableError("aborted");
      return taken;
    } finally {
      if (quiet) this.quiet--;
      this.running[channel]--;
    }
  }
  api(quiet = false): LiveApi {
    return {
      ping: (signal) => this.answer("ping", signal, () => ({
        protocol: 1 as const, slug: this.slug, displayName: this.slug, hostGroup: null, osKind: "linux" as const, reporterVersion: "0.1.0",
        tokscaleVersion: "4.21.0", exportSchema: 1, reportingTimezone: "UTC", sinceMs: 0, serverNowMs: this.scans, capabilities: [],
      }), quiet),
      quotas: (signal) => this.answer("quotas", signal, () => this.quotas(), quiet),
      metrics: (_since, signal) => this.answer("metrics", signal, () => ({ generatedAt: new Date(this.scans).toISOString(), metrics: [] }), quiet),
      events: async (since, signal, page = {}) => {
        const old = () => this.warm !== null && page.after !== undefined && this.warm.at < page.after;
        const aged = !page.cursor && page.acceptAged === true && old();
        if (!page.cursor && !page.acceptAged && old()) await this.answer("scan", signal, () => this.scan(), quiet);
        const held = this.warm?.rows ?? this.rows.length;
        const at = this.warm?.at ?? this.scans;
        if (page.limit === 1)
          return { sinceMs: since, slug: this.slug, generatedAt: "", scanStartedAtMs: at, events: [], nextCursor: null, notModified: page.knownHash === `h${held}` };
        this.sinces.push(since ?? 0);
        return this.answer("events", signal, (): LiveEventsPage => {
          const all = this.rows.slice(0, held).filter((row) => row.occurredAtMs >= (since ?? 0)).reverse();
          const [count, from] = page.cursor ? page.cursor.split(":").map(Number) as [number, number] : [all.length, 0];
          const window = all.slice(all.length - count);
          const events = window.slice(from, from + this.pageRows);
          const next = from + events.length;
          return {
            sinceMs: since, slug: this.slug, generatedAt: new Date(this.scans).toISOString(), scanStartedAtMs: at, ...(aged ? { aged } : {}),
            events, nextCursor: next < count ? `${count}:${next}` : null, contentHash: `h${held}`,
            snapshotId: `s${page.cursor ? count : all.length}`,
          };
        }, quiet);
      },
    };
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(condition: () => boolean) {
  for (let i = 0; i < 2000; i++) {
    if (condition()) return;
    await tick();
  }
  throw new Error("condition never held");
}

/** Registered machines plus the sync pill's view of the pull (app-context). */
async function setup(...slugs: string[]) {
  const fx = mirrorFixture();
  const machines = slugs.map((slug) => new FakeMachine(slug));
  const apiFor = (endpoint: string) => machines.find((machine) => machine.url === endpoint)!.api();
  for (const machine of machines) await addDirectMachine(fx.db, machine.url, { apiFor });
  for (const machine of machines) for (const key of ["calls", "peak"] as const) machine[key] = { ...IDLE };
  const quietFor = (endpoint: string) => machines.find((machine) => machine.url === endpoint)!.api(true);
  const pill = { ids: [] as string[], settled: {} as Record<string, string>, begins: 0 };
  const doneTooEarly: string[] = [];
  const syncing = () => pill.ids.some((id) => pill.settled[id] === undefined);
  const unsubscribe = subscribePullProgress((db, event) => {
    if (db !== fx.db) return;
    if (event.kind === "begin") {
      pill.ids = event.machines;
      pill.settled = {};
      pill.begins++;
    } else if (pill.ids.includes(event.environmentId)) {
      pill.settled[event.environmentId] = event.state;
      if (machines.find((machine) => machine.id === event.environmentId)!.busy) doneTooEarly.push(event.environmentId);
    }
    if (!syncing() && machines.some((machine) => machine.busy)) doneTooEarly.push("pill");
  });
  const options: DirectPullOptions = { apiFor, now: () => T0 + 60_000, pingRetryDelayMs: 1, pingRetryWindowMs: 1 };
  const pull = (more: DirectPullOptions = {}) => pullDirectFromMachines(fx.db, { ...options, ...more });
  /** What app-context does: aged answers are followed up as they come. */
  const followUps: Promise<{ slug: string; pulledEvents: number }[]>[] = [];
  const agedPull = (more: DirectPullOptions = {}) => pull({
    acceptAged: true,
    onAged: (id, after) => {
      const next = followUpDirectPull(fx.db, id, { apiFor: quietFor, now: () => T0 + 60_000, pingRetryWindowMs: 1, after });
      next.catch(() => {});
      followUps.push(next);
    },
    ...more,
  });
  const count = (machine: FakeMachine) =>
    (fx.native.query("select count(*) as n from usage_events where environment_id=?").get(machine.id) as { n: number }).n;
  const kv = (key: string) => (fx.native.query("select value from kv where key=?").get(key) as { value: string } | null)?.value ?? null;
  return { fx, machines, pull, agedPull, followUps, pill, syncing, doneTooEarly, count, kv, close: () => { unsubscribe(); fx.native.close(); } };
}

test("a refresh while an offline machine holds the pass open brings the answered machine's new rows", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(3);
  off.hold("ping");
  const first = t.pull();
  await until(() => t.pill.settled[live.id] === "live");
  expect(t.count(live)).toBe(3);
  live.add(5);
  const second = t.pull();
  expect(t.pill.settled[live.id]).toBeUndefined();
  await until(() => t.pill.settled[live.id] === "live");
  expect(t.count(live)).toBe(8);
  expect(off.calls.ping).toBe(1);
  off.goOffline();
  const [a, b] = await Promise.all([first, second]);
  expect(b.map((s) => [s.slug, s.state])).toEqual([["off", "offline"], ["live", "live"]]);
  // Both callers hear the newest answer, whichever is applied last.
  expect(a).toEqual(b);
  expect(t.syncing()).toBe(false);
  expect(t.doneTooEarly).toEqual([]);
  t.close();
});

test("a refresh while a quota read is slow brings new rows, reads the quota once and keeps its late answer", async () => {
  const t = await setup("live");
  const [live] = t.machines as [FakeMachine];
  live.add(3);
  const quota = (metric: string) => ({
    provider: "claude", accountKey: "a", accountLabel: null, plan: null, metric, usedPercent: 10, remainingPercent: 90, remainingLabel: null,
    resetsAt: null, creditStatus: null, spendControl: null, status: "ok" as const, error: null, sourceOffsetMinutes: null,
  });
  live.quotas = () => ({ generatedAt: new Date(live.scans).toISOString(), quotas: [quota("5h"), quota("weekly")] });
  await t.pull();
  live.hold("quotas");
  live.quotas = () => ({ generatedAt: new Date(live.scans).toISOString(), quotas: [quota("5h")] });
  live.scans += 60_000;
  live.calls.quotas = 0;
  const first = t.pull();
  await until(() => live.calls.events === 2 && live.running.events === 0);
  await tick();
  const refreshes: Promise<unknown>[] = [];
  let cursor = Number(t.kv(`direct_since_v3_${live.id}`));
  for (let i = 0; i < 6; i++) {
    live.add(1);
    refreshes.push(t.pull());
    await until(() => t.count(live) === 4 + i);
    await tick();
    const next = Number(t.kv(`direct_since_v3_${live.id}`));
    expect(next).toBeGreaterThan(cursor);
    cursor = next;
  }
  // Every refresh is waiting for the one quota read, and the pill says so.
  expect(live.calls.quotas).toBe(1);
  expect(live.peak.quotas).toBe(1);
  expect(t.syncing()).toBe(true);
  live.release("quotas");
  await Promise.all([first, ...refreshes]);
  expect(Number(t.kv(`direct_since_v3_${live.id}`))).toBe(cursor);
  expect(t.fx.native.query("select metric from quota_snapshots").all()).toEqual([{ metric: "5h" }]);
  expect(t.fx.native.query("select last_error from environments").get()).toEqual({ last_error: null });
  expect(t.syncing()).toBe(false);
  expect(t.doneTooEarly).toEqual([]);
  // The memo a continuation reports from holds the late answer too.
  await t.pull();
  expect(live.calls.quotas).toBe(2);
  t.close();
});

test("repeated refreshes ask an answered machine once at a time", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(1);
  off.hold("ping");
  const pulls = [t.pull()];
  await until(() => t.pill.settled[live.id] === "live");
  live.hold("ping");
  for (let i = 0; i < 20; i++) pulls.push(t.pull());
  await until(() => live.waiting("ping") === 1);
  await tick();
  expect(live.calls.ping).toBe(2);
  live.release("ping");
  off.goOffline();
  await Promise.all(pulls);
  expect(live.calls).toEqual({ ...IDLE, ping: 2, events: 2, quotas: 1, metrics: 1 });
  t.close();
});

test("a failed quota read is read again by the next refresh of the pass", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(1);
  off.hold("ping");
  live.hold("quotas");
  const first = t.pull();
  await until(() => live.waiting("quotas") === 1);
  live.release("quotas", "fail");
  await until(() => t.pill.settled[live.id] !== undefined);
  const second = t.pull();
  off.goOffline();
  await first;
  expect((await second)[1]!.quotaError).toBeNull();
  expect(live.calls.quotas).toBe(2);
  expect(t.fx.native.query("select last_error from environments where id=?").get(live.id)).toEqual({ last_error: null });
  t.close();
});

test("a machine whose events failed can be asked again while its quota read is slow", async () => {
  const t = await setup("live");
  const [live] = t.machines as [FakeMachine];
  live.add(2);
  live.hold("events", "quotas");
  const first = t.pull();
  await until(() => live.waiting("events") === 1 && live.waiting("quotas") === 1);
  live.release("events", "fail");
  await tick();
  const second = t.pull();
  await until(() => t.count(live) === 2);
  expect(live.waiting("quotas")).toBe(1);
  live.release("quotas");
  // The failure is told first; the newer answer is what stays.
  expect((await first)[0]!.state).toBe("offline");
  expect((await second)[0]!.state).toBe("live");
  expect(t.pill.settled[live.id]).toBe("live");
  expect(t.kv(`direct_unreachable_${live.id}`)).toBeNull();
  expect(t.fx.native.query("select last_error from environments").get()).toEqual({ last_error: null });
  expect(t.doneTooEarly).toEqual([]);
  t.close();
});

test("the newest outcome is the one recorded, even when an older ask ends later", async () => {
  const t = await setup("live");
  const [live] = t.machines as [FakeMachine];
  live.add(1);
  live.hold("quotas");
  const first = t.pull();
  await until(() => live.waiting("quotas") === 1 && t.kv(`direct_since_v3_${live.id}`) !== null);
  await tick();
  live.hold("ping");
  const second = t.pull();
  await until(() => live.waiting("ping") === 1);
  live.release("ping", "fail", true);
  await until(() => live.waiting("ping") === 1);
  live.release("ping", "fail");
  await tick();
  expect(t.syncing()).toBe(true);
  live.release("quotas");
  const [a, b] = await Promise.all([first, second]);
  expect(b[0]!.state).toBe("offline");
  expect(a.length).toBe(1);
  expect(t.pill.settled[live.id]).toBe("offline");
  expect(t.kv(`direct_unreachable_${live.id}`)).toBe("1");
  expect((t.fx.native.query("select last_error as e from environments").get() as { e: string }).e).toContain("gone");
  expect(t.doneTooEarly).toEqual([]);
  t.close();
});

test("the second caller's signal cancels only its own part", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(1);
  off.hold("ping");
  const first = t.pull();
  await until(() => t.pill.settled[live.id] === "live");
  live.add(1);
  live.hold("events");
  const caller = new AbortController();
  const second = t.pull({ signal: caller.signal });
  await until(() => live.waiting("events") === 1);
  caller.abort();
  await expect(second).rejects.toThrow("cancelled");
  expect(t.pill.settled[live.id]).toBe("live");
  expect(t.count(live)).toBe(1);
  // The machine can still be asked, and the first refresh still completes.
  live.release("events");
  const third = t.pull();
  await until(() => t.count(live) === 2);
  off.goOffline();
  expect((await first).map((s) => s.state)).toEqual(["offline", "live"]);
  expect((await third).map((s) => s.state)).toEqual(["offline", "live"]);
  expect(t.doneTooEarly).toEqual([]);
  t.close();
});

for (const how of ["reset", "removal"] as const)
  test(`${how} cancels both parts, commits nothing after it and leaves no pass behind`, async () => {
    const t = await setup("off", "live");
    const [off, live] = t.machines as [FakeMachine, FakeMachine];
    live.add(1);
    off.hold("ping");
    const first = t.pull();
    await until(() => t.pill.settled[live.id] === "live");
    live.add(1);
    live.hold("events");
    const pulls = [first, t.pull(), t.pull({ environmentId: live.id })];
    const outcomes = Promise.allSettled(pulls);
    await until(() => live.waiting("events") === 1);
    advanceSyncGeneration(t.fx.db);
    cancelDirectPull(t.fx.db);
    if (how === "removal") await removeDirectMachine(t.fx.db, live.id);
    live.release("events");
    off.release("ping");
    expect((await outcomes).map((o) => o.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(t.count(live)).toBe(how === "removal" ? 0 : 1);
    const pings = off.calls.ping;
    const next = await t.pull();
    expect(next.map((s) => s.state)).toEqual(how === "removal" ? ["live"] : ["live", "live"]);
    expect(off.calls.ping).toBe(pings + 1);
    t.close();
  });

test("a first sync with history left is neither restarted nor fetched twice by a refresh", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.pageRows = 10;
  live.add(35);
  off.hold("ping");
  const first = t.pull({ maxPages: 2 });
  await until(() => t.pill.settled[live.id] === "live");
  const refresh = t.pull({ maxPages: 2 });
  expect(refresh).toBe(first);
  await tick();
  expect(live.calls.events).toBe(2);
  off.goOffline();
  expect((await first)[1]!.hasMore).toBe(true);
  // The continuation resumes where the first pass stopped.
  expect((await t.pull({ continuation: true }))[0]!.hasMore).toBe(false);
  expect(live.calls.events).toBe(4);
  expect(live.peak.events).toBe(1);
  expect(t.count(live)).toBe(35);
  t.close();
});

test("a running reconciliation is waited for; once done, a refresh only fetches the tail", async () => {
  const t = await setup("live");
  const [live] = t.machines as [FakeMachine];
  live.add(30);
  await t.pull();
  // A day later the daily reconciliation is due.
  t.fx.native.query("update kv set value='0' where key=?").run(`direct_full_at_${live.id}`);
  t.fx.native.query("delete from kv where key=?").run(`direct_full_hash_${live.id}`);
  live.sinces = [];
  live.hold("events", "quotas");
  const day = () => T0 + 2 * 86_400_000;
  const first = t.pull({ now: day });
  await until(() => live.waiting("events") === 1);
  expect(t.pull({ now: day })).toBe(first);
  live.release("events");
  await until(() => t.kv(`direct_full_at_${live.id}`) !== "0");
  await until(() => live.running.events === 0);
  await tick();
  live.add(1);
  const second = t.pull({ now: day });
  await until(() => t.count(live) === 31);
  live.release("quotas");
  await Promise.all([first, second]);
  expect(live.sinces[0]).toBe(0);
  expect(live.sinces).toHaveLength(2);
  expect(live.sinces[1]).toBeGreaterThan(0);
  expect(live.peak.events).toBe(1);
  t.close();
});

test("one machine's Refresh does not wait for an offline machine", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(1);
  off.hold("ping");
  const all = t.pull();
  await until(() => t.pill.settled[live.id] === "live");
  live.add(1);
  expect((await t.pull({ environmentId: live.id })).map((s) => s.slug)).toEqual(["live"]);
  expect(t.count(live)).toBe(2);
  expect(off.running.ping).toBe(1);
  // A refresh of everything still finds the open pass.
  const again = t.pull();
  await until(() => live.calls.ping === 3);
  expect(off.calls.ping).toBe(1);
  off.goOffline();
  expect(await all).toEqual(await again);
  expect(t.doneTooEarly).toEqual([]);
  t.close();
});

test("a full or continuation request never joins an open pass's answered machines", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(1);
  off.hold("ping");
  const first = t.pull();
  await until(() => t.pill.settled[live.id] === "live");
  expect(t.pull({ continuation: true })).toBe(first);
  const full = t.pull({ environmentId: live.id, full: true });
  await tick();
  expect(live.calls.ping).toBe(1);
  off.goOffline();
  await first;
  expect((await full)[0]!.state).toBe("live");
  expect(live.sinces.at(-1)).toBe(0);
  t.close();
});

/** One machine never answers its ping; the other holds rows newer than its snapshot. */
async function agedBesideHung() {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.add(3);
  live.scan();
  await t.agedPull();
  await t.followUps[0];
  t.followUps.length = 0;
  live.add(2);
  off.hold("ping");
  for (const m of [off, live]) m.calls = { ...IDLE };
  return { ...t, off, live };
}

test("an aged answer is followed up inside the open pass, before a hung machine settles", async () => {
  const t = await agedBesideHung();
  t.live.hold("quotas");
  const first = t.agedPull();
  await until(() => t.count(t.live) === 5);
  expect(t.off.running.ping).toBe(1);
  // Not progress, and no second quota or health read.
  expect(t.pill.begins).toBe(2);
  expect(t.pill.settled[t.live.id]).toBeUndefined();
  t.live.release("quotas");
  expect(await t.followUps[0]).toMatchObject([{ slug: "live", pulledEvents: 2 }]);
  expect(t.pill.settled[t.live.id]).toBe("live");
  expect(t.live.calls).toMatchObject({ quotas: 1, metrics: 1, events: 2 });
  t.off.goOffline();
  expect((await first).map((s) => s.state)).toEqual(["offline", "live"]);
  expect(t.followUps).toHaveLength(1);
  expect(t.live.peak.events).toBe(1);
  expect(t.doneTooEarly).toEqual([]);
  t.close();
});

for (const during of ["wait", "pull"] as const)
  test(`a refresh during the follow-up's ${during} brings rows written after it began, one window at a time`, async () => {
    const t = await agedBesideHung();
    t.live.hold(during === "wait" ? "scan" : "events");
    const first = t.agedPull();
    if (during === "wait") await until(() => t.live.waiting("scan") === 1);
    else {
      await until(() => t.live.waiting("events") === 1);
      t.live.release("events", "go", true);
      // The follow-up's own window is now the one held.
      await until(() => t.live.calls.ping === 2 && t.live.waiting("events") === 1);
    }
    t.live.add(4);
    const refreshes = [t.agedPull(), t.agedPull(), t.agedPull({ environmentId: t.live.id })];
    await tick();
    t.live.release(during === "wait" ? "scan" : "events");
    await until(() => t.count(t.live) === 9);
    await Promise.all(t.followUps);
    expect(t.off.running.ping).toBe(1);
    expect(t.live.peak.events).toBe(1);
    expect(t.live.calls.quotas).toBe(1);
    t.off.goOffline();
    await Promise.all([first, ...refreshes]);
    expect(t.syncing()).toBe(false);
    expect(t.doneTooEarly).toEqual([]);
    t.close();
  });

for (const how of ["reset", "removal"] as const)
  for (const during of ["scan", "events"] as const)
    test(`${how} cancels a follow-up inside the open pass (${during})`, async () => {
      const t = await agedBesideHung();
      if (during === "scan") t.live.hold("scan");
      const first = t.agedPull({ onAged: (id, after) => {
        if (during === "events") t.live.hold("events");
        t.followUps.push(followUpDirectPull(t.fx.db, id, { apiFor: () => t.live.api(true), after }));
      } });
      const outcomes = Promise.allSettled([first, until(() => t.followUps.length === 1).then(() => t.followUps[0])]);
      await until(() => t.live.waiting(during) === 1);
      advanceSyncGeneration(t.fx.db);
      cancelDirectPull(t.fx.db);
      if (how === "removal") await removeDirectMachine(t.fx.db, t.live.id);
      t.live.release(during);
      t.off.release("ping");
      expect((await outcomes)[0]!.status).toBe("rejected");
      expect(t.count(t.live)).toBe(how === "removal" ? 0 : 3);
      const next = await t.agedPull();
      expect(next.map((s) => s.slug)).toEqual(how === "removal" ? ["off"] : ["live", "off"].sort().reverse());
      t.close();
    });

test("an aged machine with history left is followed up once its backfill is complete", async () => {
  const t = await setup("off", "live");
  const [off, live] = t.machines as [FakeMachine, FakeMachine];
  live.pageRows = 10;
  live.add(25);
  live.scan();
  live.add(1);
  off.hold("ping");
  const first = t.agedPull({ maxPages: 2 });
  await until(() => t.pill.settled[live.id] === "live");
  expect(t.agedPull({ maxPages: 2 })).toBe(first);
  await tick();
  expect(t.followUps).toHaveLength(0);
  off.goOffline();
  expect((await first)[1]!.hasMore).toBe(true);
  expect((await t.agedPull({ continuation: true }))[0]!.hasMore).toBe(false);
  expect(t.count(live)).toBe(25);
  await t.followUps[0];
  expect(t.count(live)).toBe(26);
  expect(live.peak.events).toBe(1);
  t.close();
});

test("random refreshes, failures and cancellations: one event window at a time, no lost rows, an honest pill", async () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 80; round++) {
    // Every other round the machines answer from warm snapshots, followed up.
    const aged = round % 2 === 1;
    const t = await setup("a", "b", "c");
    const channels: Channel[] = ["ping", "events", "quotas", "metrics", ...(aged ? ["scan" as const] : [])];
    const pull = aged ? t.agedPull : t.pull;
    for (const machine of t.machines) { machine.pageRows = 4; machine.add(1 + random(9)); if (aged) machine.scan(); }
    const pulls: Promise<unknown>[] = [];
    const cursors = new Map<string, number>();
    for (let step = 0; step < 60; step++) {
      const machine = t.machines[random(3)]!;
      switch (random(7)) {
        case 0: machine.hold(channels[random(channels.length)]!); break;
        case 1: case 2: machine.release(channels[random(channels.length)]!, random(4) === 0 ? "fail" : "go"); break;
        case 3: machine.add(1 + random(3)); break;
        case 4: {
          const caller = new AbortController();
          pulls.push(pull({ signal: caller.signal, ...(random(2) ? { environmentId: machine.id } : {}) }));
          if (random(3) === 0 && pulls.length > 1) setTimeout(() => caller.abort(), random(3));
          break;
        }
        case 5: pulls.push(pull(random(3) === 0 ? { continuation: true } : {})); break;
        default: await tick();
      }
      for (const pull of pulls) pull.catch(() => {});
      for (const m of t.machines) {
        const cursor = Number(t.kv(`direct_since_v3_${m.id}`) ?? 0);
        expect(cursor).toBeGreaterThanOrEqual(cursors.get(m.id) ?? 0);
        cursors.set(m.id, cursor);
      }
    }
    const drain = setInterval(() => { for (const m of t.machines) for (const channel of channels) m.release(channel); }, 0);
    for (const outcome of await Promise.allSettled(pulls))
      if (outcome.status === "rejected") expect((outcome.reason as LiveError).message).toBe("direct pull cancelled");
    for (let i = 0; i < 20 && (await pull({ maxPages: 50 })).some((s) => s.hasMore || s.state !== "live"); i++);
    // Whatever was still on its way arrives without another refresh.
    for (let done = 0; done < t.followUps.length; done++) await t.followUps[done]!.catch(() => {});
    clearInterval(drain);
    for (const m of t.machines) {
      expect(t.count(m)).toBe(m.rows.length);
      expect(m.peak.events).toBe(1);
      expect(m.peak.quotas).toBe(1);
      expect(m.peak.metrics).toBe(1);
    }
    expect(t.syncing()).toBe(false);
    expect(t.doneTooEarly).toEqual([]);
    t.close();
  }
}, 60_000);
