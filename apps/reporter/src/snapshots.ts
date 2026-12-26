import { createHash } from "node:crypto";
import type { MachineEventInput, MachineQuotaInput } from "@burn/sync-api";
import type { BurnConfig } from "./config";
import { clientMatcher, EventRows, type ExporterOutput } from "./event-rows";
import {
  exporterVersion,
  exporterCapabilities,
  assertExporterCapabilities,
  exporterFingerprint,
  exporterSourceState,
  SCAN_GROUPS_CAPABILITY,
  assertExporterMatchesPin,
  fetchEventsJsonl,
  type GroupScan,
  type SourceState,
} from "./exporter";
import { fetchUsage, tokscaleQuotaInputs } from "./tokscale";
import { detectLocalProviders, type LocalProviders } from "./local-models";

export interface MachineSnapshot {
  id: string;
  contentHash: string;
  startedAtMs: number;
  generatedAt: string;
  scanMs: number;
  events: MachineEventInput[];
}
const dayDigests = new WeakMap<MachineSnapshot, [number, string][]>();
/** Per-UTC-day content digests of a snapshot, computed once per snapshot.
 * Events are already ordered, so each day's rows hash in a stable order. */
export function snapshotDayDigests(snapshot: MachineSnapshot): [number, string][] {
  let days = dayDigests.get(snapshot);
  if (days) return days;
  days = [];
  let day = -1;
  let hash = createHash("sha256");
  const close = () => {
    if (day >= 0) days!.push([day, hash.digest("hex").slice(0, 24)]);
  };
  for (const event of snapshot.events) {
    const eventDay = Math.floor(event.occurredAtMs / 86_400_000);
    if (eventDay !== day) {
      close();
      day = eventDay;
      hash = createHash("sha256");
    }
    hash.update(JSON.stringify(event)).update("\n");
  }
  close();
  dayDigests.set(snapshot, days);
  return days;
}

/** How long scans may keep reading only the tools whose files changed. Some
 * inputs have no fingerprint: directories behind workspace labels, sidecar
 * files with titles, Claude Desktop's cache. A full scan picks those up. */
export const FULL_SCAN_MS = 10 * 60_000;
/** A grouped scan that hangs still has to leave time for the full one. */
const GROUP_SCAN_TIMEOUT_MS = 45_000;
/** The first scan parses a machine's whole history, and tokscale saves none of
 * that work if it is killed: with a long history on a cold disk, a limit it
 * does not meet makes every retry start over. Later scans read its cache. */
const SCAN_TIMEOUTS = { first: 300_000, later: 90_000 };

interface SnapshotDeps {
  now?: () => number;
  /** Every row, or only those of some scan groups. */
  scan?: (sinceMs: number, only?: GroupScan) => Promise<ExporterOutput>;
  check?: () => Promise<string | null>;
  ttlMs?: number;
  /** Exporter limits, shortened in tests. */
  scanTimeouts?: { first: number; later: number };
  fingerprint?: () => Promise<string | null>;
  /** Fingerprints per scan group; without them every scan reads everything. */
  sources?: () => Promise<SourceState | null>;
  /** Which providers are self-hosted; read before every scan, since harness
   * configs change without touching any transcript. */
  localProviders?: () => LocalProviders;
}

/** How long after the last request the warm timer keeps its normal cadence. */
export const DEMAND_WINDOW_MS = 10 * 60_000;
/** How old the timer lets a snapshot grow while nobody is asking. Scanning at
 * all then keeps tokscale's own parse and price caches current, so the scan a
 * returning phone waits for stays short. */
export const IDLE_REFRESH_MS = 5 * 60_000;

/** Pause between the start of one scan and one asked for by a refresh: four
 * times the last scan, so repeated refreshes keep the exporter busy at most a
 * quarter of the time (more only when a scan takes over 4 s). */
const RENEW_REST_MIN_MS = 1_000;
const RENEW_REST_MAX_MS = 15_000;

/** A normalized full snapshot covers every requested window. One scan promise
 * is shared by HTTP consumers; old generations remain briefly pageable.
 *
 * A resident daemon keeps the snapshot warm (`keepWarm`): scans then run on a
 * timer instead of inside a phone's request, which otherwise waits for the
 * exporter (and, once an hour, for tokscale to re-download its pricing data).
 * Requests are answered from the newest finished snapshot, at most one
 * refresh interval behind the sources, the same bound the cache TTL gives.
 *
 * That cadence only runs while a phone has asked recently. After
 * DEMAND_WINDOW_MS without one, the timer lets a snapshot age to
 * IDLE_REFRESH_MS. A phone coming back starts a scan with its ping. Its event
 * request waits for that scan, unless it asks for the aged snapshot meanwhile
 * (`aged`) because it will ask again. Such a phone also names the moment its
 * pull began, and gets a scan from after it, however warm the snapshot. */
export class MachineSnapshots {
  private latest: MachineSnapshot | null = null;
  private pending: Promise<MachineSnapshot> | null = null;
  private checkedAt = -Infinity;
  private sourceFingerprint: string | null = null;
  /** What the latest snapshot's rows were read from, as it was before that
   * read, and when all of them were last read together. */
  private scanned: { sources: SourceState; signature: string; fullAt: number } | null = null;
  private grouped = false;
  private refreshedAt = -Infinity;
  private warmers = 0;
  private warmIntervalMs = 0;
  private demandAt = -Infinity;
  /** The snapshot aged past what the normal cadence allows while nobody was
   * asking: requests wait for the next scan instead of being served it. */
  private lapsed = false;
  /** The last scan failed: requests wait for the next one so the phone is
   * told, instead of being served an ever-older snapshot in silence. */
  private failed = false;
  /** When the last scan began, and the last one that succeeded: its snapshot
   * holds everything written before then. */
  private startedAt = -Infinity;
  private verifiedAt = -Infinity;
  private lastScanMs = 0;
  /** A refresh wants a scan begun at or after this. */
  private renewAfter = -Infinity;
  private renewal: { timer: ReturnType<typeof setTimeout>; begun: Promise<void>; begin: () => void } | null = null;
  /** Whether the scan in flight bypasses the fingerprint fast path. */
  private pendingForced = false;
  private readonly history = new Map<
    string,
    { snapshot: MachineSnapshot; touchedAt: number }
  >();
  private readonly rows = new EventRows();
  private readonly now: () => number;
  constructor(
    private readonly pin: string,
    private readonly deps: SnapshotDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
  }
  peek(): MachineSnapshot | null {
    return this.latest;
  }
  pageSnapshot(id: string): MachineSnapshot | null {
    const entry = this.history.get(id);
    if (!entry || this.now() - entry.touchedAt > 300_000) return null;
    entry.touchedAt = this.now();
    return entry.snapshot;
  }
  /** Whether a phone asked recently enough to keep the normal cadence. */
  private wanted(): boolean {
    const idleMs = this.now() - this.demandAt;
    return idleMs >= 0 && idleMs < DEMAND_WINDOW_MS;
  }
  /** A phone is here: resume the normal cadence. If the snapshot aged while
   * nobody was asking, start replacing it now; the phone pings before it asks
   * for events, so part of that scan is over by then. */
  wake(): void {
    this.noteDemand();
    if (this.lapsed && !this.pending) void this.refresh(false).catch(() => {});
  }
  private noteDemand(): void {
    if (
      this.warmers > 0 && this.latest !== null && !this.wanted() &&
      this.now() - this.refreshedAt >= (this.deps.ttlMs ?? 30_000) + this.warmIntervalMs
    )
      this.lapsed = true;
    this.demandAt = this.now();
  }
  /** Scan now and on every interval while a phone keeps asking, and every
   * IDLE_REFRESH_MS otherwise; returns the stop function. Failures are
   * reported once per distinct message, not once per tick. */
  keepWarm(intervalMs = 30_000, report: (message: string) => void = () => {}): () => void {
    this.warmers++;
    this.warmIntervalMs = intervalMs;
    let reported: string | null = null;
    // A scan that keeps failing (schema drift, a pin mismatch, a timeout) is
    // retried ever less often, up to five minutes apart: with nobody asking,
    // the timer must not run the exporter in a loop. Requests still scan.
    let failures = 0;
    let retryAt = -Infinity;
    let failedAt = 0;
    const tick = () => {
      if (this.pending || this.fresh()) return;
      const now = this.now();
      if (this.latest && !this.wanted() && now >= this.refreshedAt && now - this.refreshedAt < IDLE_REFRESH_MS) return;
      if (failures > 0 && now >= failedAt && now < retryAt) return;
      this.refresh(false).then(
        () => {
          reported = null;
          failures = 0;
        },
        (err: unknown) => {
          const message = (err as Error).message ?? String(err);
          if (message !== reported) report(message);
          reported = message;
          failedAt = this.now();
          retryAt = failedAt + Math.min(300_000, intervalMs * 2 ** ++failures);
        },
      );
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    return () => {
      clearInterval(timer);
      if (--this.warmers > 0 || !this.renewal) return;
      clearTimeout(this.renewal.timer);
      this.renewal.begin();
      this.renewal = null;
    };
  }
  private fresh(): boolean {
    return (
      this.latest !== null &&
      !this.lapsed &&
      this.now() >= this.refreshedAt &&
      this.now() - this.refreshedAt < (this.deps.ttlMs ?? 30_000)
    );
  }
  /** The latest snapshot, if it aged while nobody was asking or is from
   * before `after`; a scan from after that then runs or is due. Null when it
   * is current, and when it must not be trusted (a failed scan, a clock set
   * back behind it). */
  aged(after = -Infinity): MachineSnapshot | null {
    this.wake();
    if (this.warmers === 0 || this.failed || this.latest === null || this.now() < this.refreshedAt) return null;
    if (this.verifiedAt < after) {
      this.renewAfter = Math.max(this.renewAfter, Math.min(after, this.now()));
      this.renew();
    } else if (!this.lapsed) return null;
    return this.keep(this.latest);
  }
  /** Scan for `renewAfter`, unless a scan that serves it has begun. */
  private renew(): void {
    // A scan in flight from before it comes back here when it ends.
    if (this.pending || this.renewal || this.startedAt >= this.renewAfter) return;
    const rest = Math.min(RENEW_REST_MAX_MS, Math.max(RENEW_REST_MIN_MS, 4 * this.lastScanMs));
    const wait = Math.min(rest, this.startedAt + rest - this.now());
    if (wait <= 0) return void this.refresh(false).catch(() => {});
    let begin = () => {};
    const begun = new Promise<void>((resolve) => (begin = resolve));
    const timer = setTimeout(() => {
      this.renewal = null;
      if (!this.pending && this.startedAt < this.renewAfter) void this.refresh(false).catch(() => {});
      begin();
    }, wait);
    this.renewal = { timer, begun, begin };
  }
  /** The snapshot for a request that names `after`: the follow-up of an aged
   * answer, or one `aged` had nothing for. Waits for the scan promised to it
   * and asks for none itself, except to report whether a failure persists. */
  async since(after: number): Promise<MachineSnapshot> {
    const wanted = Math.min(after, this.now());
    while (this.verifiedAt < wanted && (this.pending || this.renewal)) await (this.pending ?? this.renewal!.begun);
    return this.failed ? (this.pending ?? this.refresh(false)) : this.get();
  }
  /** A snapshot served long after it was last paged (an idle spell, a machine
   * that slept) stays pageable, or its second page would answer 410. */
  private keep(snapshot: MachineSnapshot): MachineSnapshot {
    this.history.set(snapshot.id, { snapshot, touchedAt: this.now() });
    return snapshot;
  }
  get(force = false): Promise<MachineSnapshot> {
    // A forced read starts its own scan below; one more would only delay it.
    if (force) this.noteDemand();
    else this.wake();
    // Warm stores answer from the finished snapshot while a scan runs. A
    // forced read, a failed scan, a snapshot that aged while nobody was asking
    // or a clock set back behind the last refresh still waits for a scan.
    if (!force && this.warmers > 0 && this.latest && !this.failed && !this.lapsed && this.now() >= this.refreshedAt) {
      if (!this.pending && !this.fresh()) void this.refresh(false).catch(() => {});
      return Promise.resolve(this.keep(this.latest));
    }
    if (this.pending) {
      // A forced read must not settle for an unforced scan already running
      // (it may reuse the snapshot by fingerprint): it scans again after it.
      if (force && !this.pendingForced) return this.pending.then(() => this.get(true), () => this.get(true));
      return this.pending;
    }
    if (!force && this.fresh()) return Promise.resolve(this.latest!);
    return this.refresh(force);
  }
  private refresh(force: boolean): Promise<MachineSnapshot> {
    this.pendingForced = force;
    const startedAt = (this.startedAt = this.now());
    const pending = this.scan(force)
      .then(
        (snapshot) => {
          this.failed = false;
          this.verifiedAt = startedAt;
          this.lastScanMs = this.now() - startedAt;
          return snapshot;
        },
        (err: unknown) => {
          this.failed = true;
          // Requests now scan for themselves.
          this.renewAfter = -Infinity;
          throw err;
        },
      )
      .finally(() => {
        // A failure also ends the lapse: `failed` makes requests wait.
        this.lapsed = false;
        if (this.pending === pending) this.pending = null;
        this.renew();
      });
    this.pending = pending;
    return pending;
  }
  /** The groups to read again when nothing else moved since the latest
   * snapshot; null when it takes a full scan. */
  private changedGroups(sources: SourceState | null, signature: string): GroupScan | null {
    const last = this.scanned;
    const sinceFull = last ? this.now() - last.fullAt : NaN;
    if (
      !sources || !last || !this.latest || this.failed ||
      !(sinceFull >= 0 && sinceFull < FULL_SCAN_MS) ||
      this.now() < this.latest.startedAtMs ||
      signature !== last.signature ||
      sources.common !== last.sources.common ||
      sources.other !== last.sources.other ||
      sources.groups.length !== last.sources.groups.length
    )
      return null;
    const groups = [];
    for (const [index, group] of sources.groups.entries()) {
      const before = last.sources.groups[index]!;
      if (group.name !== before.name || group.clients.join() !== before.clients.join()) return null;
      if (group.fingerprint !== before.fingerprint) groups.push(group);
    }
    return groups.length > 0 ? { groups, common: sources.common } : null;
  }
  private async scan(force: boolean): Promise<MachineSnapshot> {
    if (this.now() < this.checkedAt || this.now() - this.checkedAt >= 300_000) {
      const version = await (this.deps.check ?? exporterVersion)();
      if (version === null)
        throw new Error("burn-events exporter not found on this machine");
      assertExporterMatchesPin(version, this.pin);
      if (!this.deps.check) {
        const capabilities = await exporterCapabilities();
        assertExporterCapabilities(capabilities, this.pin);
        this.grouped = capabilities?.capabilities.includes(SCAN_GROUPS_CAPABILITY) ?? false;
      }
      this.checkedAt = this.now();
    }
    // Keep main's source fingerprint fast path behind the resumable snapshot
    // cache. Injected scans opt in explicitly so fixtures never probe a binary.
    const local = this.deps.localProviders?.();
    const signature = local?.signature ?? "";
    const sources = this.deps.sources
      ? await this.deps.sources()
      : this.grouped && !this.deps.scan ? await exporterSourceState() : null;
    const sourceFingerprint = sources
      ? JSON.stringify(sources)
      : this.deps.fingerprint
        ? await this.deps.fingerprint()
        : this.deps.scan ? null : await exporterFingerprint();
    // A provider changing sides rewrites its rows with no source change.
    const fingerprint = sourceFingerprint === null ? null : `${sourceFingerprint}|${signature}`;
    if (!force && fingerprint !== null && fingerprint === this.sourceFingerprint && this.latest && this.now() >= this.latest.startedAtMs) {
      this.refreshedAt = this.now();
      this.history.set(this.latest.id, { snapshot: this.latest, touchedAt: this.now() });
      return this.latest;
    }
    const startedAtMs = this.now();
    const { first, later } = this.deps.scanTimeouts ?? SCAN_TIMEOUTS;
    const fetch = this.deps.scan ??
      ((since: number, only?: GroupScan) => fetchEventsJsonl(since, only ? GROUP_SCAN_TIMEOUT_MS : this.latest ? later : first, only));
    let rows: Awaited<ReturnType<EventRows["read"]>> | null = null;
    const only = force ? null : this.changedGroups(sources, signature);
    if (only) {
      try {
        rows = await this.rows.read(
          await fetch(0, only), this.pin, local?.isLocal, signature,
          clientMatcher(only.groups.flatMap((group) => group.clients)),
        );
      } catch {
        // Prices moved under it, the exporter was replaced, a row was bad. The
        // full scan below settles it, and is the one to report a real failure.
      }
    }
    const fullAt = rows ? this.scanned!.fullAt : startedAtMs;
    rows ??= await this.rows.read(await fetch(0), this.pin, local?.isLocal, signature);
    const { events, contentHash } = rows;
    const generatedAt = new Date(this.now()).toISOString();
    const snapshot = {
      id: `${startedAtMs.toString(36)}-${contentHash.slice(0, 16)}`,
      contentHash,
      startedAtMs,
      generatedAt,
      scanMs: this.now() - startedAtMs,
      events,
    };
    this.refreshedAt = this.now();
    this.sourceFingerprint = fingerprint;
    this.scanned = sources && { sources, signature, fullAt };
    this.latest = snapshot;
    this.history.set(snapshot.id, { snapshot, touchedAt: this.now() });
    while (this.history.size > 3) {
      // Snapshots touched before the clock was set back carry later stamps
      // than this one; unclamped, the snapshot just taken would be the oldest
      // and every phone's second page would find it gone.
      const now = this.now();
      const oldest = [...this.history].sort(
        (a, b) => Math.min(a[1].touchedAt, now) - Math.min(b[1].touchedAt, now),
      )[0];
      if (oldest) this.history.delete(oldest[0]);
    }
    return snapshot;
  }
}

/** Vendor quotas, read through tokscale. A reading is fresh for 45 seconds.
 * With `serveStaleMs`, an older reading (up to that age) is returned at once
 * with its true collection time while a refresh runs behind it: provider APIs
 * take seconds, and the phone shows "checked X ago" either way. */
export class QuotaSnapshots {
  private cached: { generatedAt: string; quotas: MachineQuotaInput[] } | null =
    null;
  private pending: Promise<{
    generatedAt: string;
    quotas: MachineQuotaInput[];
  }> | null = null;
  constructor(
    private readonly load: () => Promise<MachineQuotaInput[]>,
    private readonly now: () => number = Date.now,
    private readonly serveStaleMs = 0,
  ) {}
  get() {
    const age = this.cached ? this.now() - Date.parse(this.cached.generatedAt) : NaN;
    if (this.cached && age >= 0 && age < 45_000) return Promise.resolve(this.cached);
    if (this.cached && age >= 0 && age < this.serveStaleMs) {
      // A failed refresh keeps the last reading; its age stays visible.
      if (!this.pending) void this.refresh().catch(() => {});
      return Promise.resolve(this.cached);
    }
    return this.pending ?? this.refresh();
  }
  private refresh() {
    const pending = this.load()
      .then((quotas) => {
        this.cached = {
          generatedAt: new Date(this.now()).toISOString(),
          quotas,
        };
        return this.cached;
      })
      .finally(() => {
        if (this.pending === pending) this.pending = null;
      });
    this.pending = pending;
    return pending;
  }
}
/** How old a quota reading may be and still be answered immediately. */
export const QUOTA_SERVE_STALE_MS = 10 * 60_000;
const stores = new Map<
  string,
  { events: MachineSnapshots; quotas: QuotaSnapshots }
>();
export function snapshotsFor(config: BurnConfig) {
  let store = stores.get(config.tokscalePin);
  if (!store) {
    store = {
      events: new MachineSnapshots(config.tokscalePin, {
        localProviders: () => detectLocalProviders(config.localProviders),
      }),
      quotas: new QuotaSnapshots(
        async () => tokscaleQuotaInputs(await fetchUsage(config.tokscalePin)),
        Date.now,
        QUOTA_SERVE_STALE_MS,
      ),
    };
    stores.set(config.tokscalePin, store);
  }
  return store;
}
