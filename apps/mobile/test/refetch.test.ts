import { describe, expect, test } from "bun:test";
import { mirrorRefetcher, type MirrorChange } from "../src/lib/sync-state";

const WINDOW = 20;
const windowClosed = () => new Promise((resolve) => setTimeout(resolve, WINDOW + 15));

/** Records what each refetch would have read from a mirror that keeps changing. */
function mirror() {
  let version = 0;
  const reads: Record<MirrorChange, number[]> = { events: [], quotas: [], machines: [], systems: [] };
  const refetcher = mirrorRefetcher((family) => reads[family].push(version), WINDOW);
  return {
    reads,
    flush: refetcher.flush,
    commit(kind: MirrorChange) {
      version++;
      refetcher.changed(kind);
      return version;
    },
  };
}

describe("mirror refetches", () => {
  test("a three-machine pull reads systems twice, and the last read sees the final state", async () => {
    const m = mirror();
    let last = 0;
    for (let machine = 0; machine < 3; machine++) {
      m.commit("machines");
      m.commit("quotas");
      m.commit("systems");
      m.commit("machines");
      last = m.commit("machines");
    }
    // Shown at once: the first change, and every machine-list change.
    expect(m.reads.systems).toEqual([1]);
    expect(m.reads.machines).toHaveLength(9);
    expect(m.reads.machines.at(-1)).toBe(last);
    expect(m.reads.quotas).toHaveLength(3);
    await windowClosed();
    expect(m.reads.systems).toEqual([1, last]);
    await windowClosed();
    expect(m.reads.systems).toHaveLength(2);
    expect(m.reads.events).toEqual([]);
  });

  test("events and systems do not hold each other back", async () => {
    const m = mirror();
    m.commit("events");
    m.commit("systems");
    m.commit("events");
    expect(m.reads.events).toEqual([1]);
    expect(m.reads.systems).toEqual([2]);
    await windowClosed();
    expect(m.reads.events).toEqual([1, 3]);
    expect(m.reads.systems).toEqual([2]);
  });

  test("teardown fetches a waiting change at once, and nothing when none waits", async () => {
    const m = mirror();
    m.commit("systems");
    const last = m.commit("systems");
    m.flush();
    expect(m.reads.systems).toEqual([1, last]);
    m.flush();
    await windowClosed();
    expect(m.reads.systems).toHaveLength(2);
  });
});
