import { describe, expect, test } from "bun:test";
import type { SeriesBucket } from "../src/data/repository";
import { bucketKey, bucketTitle } from "../src/lib/format";
import { bucketKeysBetween, fillSeries, monotonePath, resample, rollupYears, thinIndices } from "../src/lib/series";

const IST = "Asia/Kolkata";
const NY = "America/New_York";

function bucket(key: string, cost: number): SeriesBucket {
  return { key, label: key, tokens: cost * 10, cost, stacks: { a: cost }, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

describe("hourly buckets", () => {
  test("keys and titles live in the reporting timezone", () => {
    // 2026-09-04T20:30Z is 02:00 on Sep 5 in IST.
    expect(bucketKey(Date.parse("2026-09-04T20:30:00Z"), IST, "hourly")).toBe("2026-09-05T02");
    expect(bucketKey(Date.parse("2026-09-04T18:30:00Z"), IST, "hourly")).toBe("2026-09-05T00");
    expect(bucketTitle("2026-09-05T02", "hourly")).toBe("Sat 5 Sep, 02:00");
    expect(bucketTitle("2026-10-11", "daily")).toBe("Sun 11 Oct");
    expect(bucketTitle("2026-10", "monthly")).toBe("Oct 2026");
  });

  test("a 24h window spans 25 hour keys", () => {
    const now = Date.parse("2026-09-05T07:10:00Z");
    const keys = bucketKeysBetween(now - 86_400_000, now, IST, "hourly");
    expect(keys.length).toBe(25);
    expect(keys[0]).toBe("2026-09-04T12");
    expect(keys.at(-1)).toBe("2026-09-05T12");
  });

  test("a spring-forward day still yields one key per wall-clock hour", () => {
    const start = Date.parse("2026-03-08T04:00:00Z"); // 23:00 Mar 7 EST
    const keys = bucketKeysBetween(start, start + 5 * 3_600_000, NY, "hourly");
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("2026-03-08T03");
  });
});

describe("fillSeries", () => {
  test("idle days become zero buckets so the line drops instead of bridging", () => {
    const now = Date.parse("2026-10-05T06:00:00Z");
    const filled = fillSeries([bucket("2026-10-01", 5), bucket("2026-10-04", 7)], "daily", IST, now - 7 * 86_400_000, now);
    // The window opens at 11:30 IST on 28 Sep; that partial day is left off.
    expect(filled.map((b) => b.key)).toEqual([
      "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05",
    ]);
    expect(filled.map((b) => b.cost)).toEqual([0, 0, 5, 0, 0, 7, 0]);
  });

  test("a window that opens exactly on a bucket boundary keeps its first bucket", () => {
    const now = Date.parse("2026-10-05T06:00:00Z");
    const midnightIst = Date.parse("2026-09-27T18:30:00Z");
    const filled = fillSeries([bucket("2026-09-28", 3)], "daily", IST, midnightIst, now);
    expect(filled[0]).toMatchObject({ key: "2026-09-28", cost: 3 });
    expect(filled).toHaveLength(8);
    // A rolling 24 hours shows 24 whole hours, not 25 with a sliver in front.
    expect(fillSeries([], "hourly", IST, now - 86_400_000, now)).toHaveLength(24);
  });

  test("an unbounded window starts at the first month with data and keeps skewed future buckets", () => {
    const now = Date.parse("2026-02-10T00:00:00Z");
    const filled = fillSeries([bucket("2025-11", 1), bucket("2026-03", 2)], "monthly", IST, null, now);
    expect(filled.map((b) => b.key)).toEqual(["2025-11", "2025-12", "2026-01", "2026-02", "2026-03"]);
    expect(fillSeries([], "monthly", IST, null, now)).toEqual([]);
  });
});

test("rollupYears folds long monthly histories and leaves short ones alone", () => {
  const months = Array.from({ length: 40 }, (_, i) => bucket(`${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`, 1));
  const short = rollupYears(months.slice(0, 12));
  expect(short.granularity).toBe("monthly");
  const long = rollupYears(months);
  expect(long.granularity).toBe("yearly");
  expect(long.series.map((b) => [b.key, b.cost, b.stacks["a"]])).toEqual([
    ["2023", 12, 12], ["2024", 12, 12], ["2025", 12, 12], ["2026", 4, 4],
  ]);
});

test("resample keeps endpoints and interpolates between them", () => {
  expect(resample([0, 10], 3)).toEqual([0, 5, 10]);
  expect(resample([4], 3)).toEqual([4, 4, 4]);
  expect(resample([], 2)).toEqual([0, 0]);
  expect(resample([1, 2, 3], 1)).toEqual([3]);
});

test("monotone path never overshoots the data range", () => {
  // A spike between idle buckets: Catmull-Rom dips below the baseline here.
  const ys = [100, 100, 0, 100, 100, 5, 100];
  const d = monotonePath(ys.map((y, i) => ({ x: i * 10, y })));
  const numbers = d.replace(/[MC]/g, " ").trim().split(/\s+/).map(Number);
  const yValues = numbers.filter((_, i) => i % 2 === 1);
  expect(Math.max(...yValues)).toBeLessThanOrEqual(100);
  expect(Math.min(...yValues)).toBeGreaterThanOrEqual(0);
});

describe("thinIndices", () => {
  const day = Array.from({ length: 2880 }, (_, i) => 50 + 10 * Math.sin(i / 90));

  test("series that already fit are untouched, including empty and single-sample ones", () => {
    expect(thinIndices([], 144)).toEqual([]);
    expect(thinIndices([42], 144)).toEqual([0]);
    expect(thinIndices([3, 1, 2], 144)).toEqual([0, 1, 2]);
    expect(thinIndices(day.slice(0, 144), 144)).toEqual(day.slice(0, 144).map((_, i) => i));
  });

  test("one-sample extremes survive wherever they fall, with the endpoints, in order", () => {
    for (let at = 1; at < day.length - 2; at += 7) {
      const values = [...day];
      values[at] = 99;
      values[at + 1] = 1;
      const kept = thinIndices(values, 144);
      expect(kept.length).toBeLessThanOrEqual(144);
      expect(kept).toContain(at);
      expect(kept).toContain(at + 1);
      expect(kept[0]).toBe(0);
      expect(kept.at(-1)).toBe(values.length - 1);
      expect(kept.every((index, i) => i === 0 || index > kept[i - 1]!)).toBe(true);
    }
  });

  test("the drawn range matches the full series at every length just past the limit", () => {
    for (let n = 145; n < 600; n++) {
      const values = Array.from({ length: n }, (_, i) => (i * 7919) % 101);
      const kept = thinIndices(values, 144).map((i) => values[i]!);
      expect(kept.length).toBeLessThanOrEqual(144);
      expect(kept.every((value) => value !== undefined)).toBe(true);
      expect([Math.min(...kept), Math.max(...kept)]).toEqual([Math.min(...values), Math.max(...values)]);
    }
  });

  test("a flat series and one with missing readings removed keep their shape", () => {
    expect(thinIndices(new Array<number>(2880).fill(5), 144).length).toBeLessThanOrEqual(144);
    const sensor = day.map((value, i) => (i % 3 === 0 || (i > 900 && i < 1500) ? null : value));
    sensor[1501] = 97;
    // The tile drops nulls before drawing, so positions count readings, not time.
    const readings = sensor.flatMap((value) => (value === null ? [] : [value]));
    const kept = thinIndices(readings, 144).map((i) => readings[i]!);
    expect(kept).toContain(97);
    expect(kept[0]).toBe(readings[0]!);
    expect(kept.at(-1)).toBe(readings.at(-1)!);
  });
});
