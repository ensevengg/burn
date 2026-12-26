import { exporterCapabilities, refreshExporterPrices, scanWithCachedPrices } from "./exporter";

/** The exporter downloads only lists older than an hour, so a round just over
 * an hour after the last one always finds them expired. */
const INTERVAL_MS = 61 * 60_000;
const RETRY_MS = 5 * 60_000;
/** Generous on purpose: a slow download that works has to finish, or prices
 * would freeze. No scan waits for it. */
const TIMEOUT_MS = 10 * 60_000;

interface PriceRefresherDeps {
  now?: () => number;
  tickMs?: number;
  /** Whether the installed exporter has `--refresh-pricing`. */
  supported?: () => Promise<boolean>;
  refresh?: (signal: AbortSignal) => Promise<void>;
  /** Tells scans whether something else keeps the price lists current. */
  attend?: (active: boolean) => void;
}

/** Downloads price lists beside the scans of a resident daemon, about hourly
 * and one download at a time. Failures are retried after 5, 10, 20, 40, then
 * every 61 minutes. A changed list moves the source fingerprint, so the next
 * scan reprices. */
export class PriceRefresher {
  private users = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: AbortController | null = null;
  private checkedAt = -Infinity;
  private nextAt = -Infinity;
  private failures = 0;
  private reported: string | null = null;
  private readonly now: () => number;
  constructor(private readonly deps: PriceRefresherDeps = {}) {
    this.now = deps.now ?? Date.now;
  }

  /** Start once `ready` settles (the first scan: without any list on disk it
   * downloads them itself). Listeners share the timer across a rebind; the
   * returned function releases this one's hold, and is idempotent. */
  start(ready: Promise<unknown>, report: (message: string) => void = () => {}): () => void {
    this.users++;
    (this.deps.attend ?? scanWithCachedPrices)(true);
    let stopped = false;
    const begin = () => {
      if (stopped || this.timer) return;
      // Wall-clock checks, so a laptop back from sleep refreshes within a
      // minute instead of finishing a timer that stood still.
      this.timer = setInterval(() => void this.tick(report), this.deps.tickMs ?? 60_000);
      void this.tick(report);
    };
    ready.then(begin, begin);
    return () => {
      if (stopped) return;
      stopped = true;
      if (--this.users > 0) return;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.running?.abort();
      (this.deps.attend ?? scanWithCachedPrices)(false);
    };
  }

  async tick(report: (message: string) => void = () => {}): Promise<void> {
    const now = this.now();
    if (this.running || (now >= this.checkedAt && now < this.nextAt)) return;
    const run = (this.running = new AbortController());
    let delay = INTERVAL_MS;
    try {
      const supported = this.deps.supported ??
        (async () => (await exporterCapabilities())?.capabilities.includes("pricing-refresh-v1") ?? false);
      if (await supported()) {
        if (!run.signal.aborted)
          await (this.deps.refresh ?? ((signal) => refreshExporterPrices(TIMEOUT_MS, signal)))(run.signal);
        // An aborted round says nothing about the network.
        if (run.signal.aborted) delay = 0;
        this.failures = 0;
        this.reported = null;
      } else {
        // An older exporter downloads inside its scans. Look again soon: it
        // can be replaced under a running daemon.
        delay = RETRY_MS;
      }
    } catch (err) {
      if (run.signal.aborted) delay = 0;
      else {
        delay = Math.min(INTERVAL_MS, RETRY_MS * 2 ** this.failures++);
        const message = err instanceof Error ? err.message : String(err);
        if (message !== this.reported) report(message);
        this.reported = message;
      }
    } finally {
      this.checkedAt = this.now();
      this.nextAt = this.checkedAt + delay;
      this.running = null;
    }
  }
}

/** One per process: a rebind overlaps two listeners, not two downloads. */
export const priceRefresher = new PriceRefresher();
