import type { DiscoveredMachine } from "./direct";

type Discover = (onFound: (machines: DiscoveredMachine[]) => void) => Promise<unknown>;

/** The add sheet's list of other machines on the tailnet. Rows appear as each
 * registered machine answers, so one that is switched off holds back neither
 * them nor an add. Later finds go above earlier ones: the sheet is anchored to
 * the bottom and grows upwards, so rows already shown stay under the finger. */
export class PeerSearch {
  private found: DiscoveredMachine[] = [];
  private readonly added = new Set<string>();
  private run = 0;
  private looking = false;
  private closed = false;
  constructor(
    private readonly discover: Discover,
    private readonly onChange: (found: DiscoveredMachine[], looking: boolean) => void,
  ) {}

  /** Ask again. Resolves true if this search ended with nothing to offer;
   * false when there is, when a newer search took over, or after `close`. */
  async search(): Promise<boolean> {
    const run = ++this.run;
    this.publish((this.looking = true));
    try {
      // An overtaken search still adds what it finds: it is just as true.
      await this.discover((machines) => {
        const fresh = machines.filter(
          ({ slug }) => !this.added.has(slug) && !this.found.some((other) => other.slug === slug),
        );
        if (fresh.length === 0) return;
        this.found = [...fresh, ...this.found];
        this.publish(this.looking);
      });
    } catch {
      /* nothing more to offer */
    }
    if (this.closed || run !== this.run) return false;
    this.publish((this.looking = false));
    return this.found.length === 0;
  }

  /** This machine is registered now: drop its row, whoever still lists it. */
  registered(slug: string): void {
    this.added.add(slug);
    this.found = this.found.filter((machine) => machine.slug !== slug);
  }

  close(): void {
    this.closed = true;
  }

  private publish(looking: boolean): void {
    if (!this.closed) this.onChange(this.found, looking);
  }
}
