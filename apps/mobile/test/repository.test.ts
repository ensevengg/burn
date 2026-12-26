import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { MachineEventInput } from "@burn/sync-api";
import { eventTokens, queryGranularityMax, queryWindowOverview } from "../src/data/repository";
import { mergePeerEvents, preparePeerEvents } from "../src/lib/mirror-writes";
import { mirrorFixture } from "./mirror-fixture";

const IST = "Asia/Kolkata";
const UTC = "UTC";

afterEach(() => { setSystemTime(); });

/** A mirror holding these events; only aggregation-relevant fields vary. */
async function mirror(...events: (Partial<MachineEventInput> & { at: string })[]) {
  setSystemTime(new Date("2026-09-10T00:00:00Z"));
  const fx = mirrorFixture();
  await mergePeerEvents(fx.db, preparePeerEvents("env-1", "one", events.map(({ at, ...over }, i) => ({
    client: "codex", providerId: "openai", modelId: "gpt-5.2-codex", sessionId: `s${i}`, sessionTitle: null,
    workspaceKey: null, workspaceLabel: null, agent: null, occurredAtMs: Date.parse(at), sourceOffsetMinutes: 0,
    sourceTimezone: "UTC", sourceLocalDate: at.slice(0, 10), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0, messageCount: 1, isTurnStart: false, durationMs: null, cost: "0",
    costSource: "estimated", costIsComplete: true, modelAttributionConflicted: false,
    parserVersion: "tokscale-4.21.0", dedupKey: `k${i}`, ...over,
  }))), () => {});
  return fx.db;
}

describe("eventTokens", () => {
  test("sums the five buckets once, for everyone", () => {
    expect(
      eventTokens({
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 1000,
        cacheWriteTokens: 50,
        reasoningTokens: 5,
      }),
    ).toBe(1165);
  });
});

describe("overview series", () => {
  const series = async (db: Awaited<ReturnType<typeof mirror>>, zone: string) =>
    (await queryWindowOverview(db, zone, null, "daily")).series;

  test("day buckets respect the reporting timezone, not the device", async () => {
    // 2026-09-04T20:30Z is Sep 5 in IST, Sep 4 in UTC.
    const db = await mirror({ at: "2026-09-04T20:30:00Z", inputTokens: 10 });
    expect((await series(db, IST)).map((b) => b.key)).toEqual(["2026-09-05"]);
    expect((await series(db, UTC)).map((b) => b.key)).toEqual(["2026-09-04"]);
  });

  test("aggregates tokens, cost, and the cache splits per day", async () => {
    const db = await mirror(
      { at: "2026-09-05T06:00:00Z", inputTokens: 100, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 20, cost: "0.5" },
      { at: "2026-09-05T07:00:00Z", inputTokens: 10, outputTokens: 5, cost: "0.25" },
    );
    expect(await series(db, IST)).toEqual([{
      key: "2026-09-05", label: expect.any(String), tokens: 585, cost: 0.75, stacks: { All: 585 },
      inputTokens: 110, cacheReadTokens: 400, cacheWriteTokens: 20,
    }]);
  });
});

describe("historical peak", () => {
  const history = () => mirror(
    { at: "2026-08-20T06:00:00Z", inputTokens: 3_000_000 },
    { at: "2026-09-04T06:00:00Z", inputTokens: 700_000 },
    { at: "2026-09-05T06:00:00Z", inputTokens: 2_600_000 },
  );
  test("the daily peak covers all history", async () => {
    expect(await queryGranularityMax(await history(), IST, "daily")).toMatchObject({ tokens: 3_000_000 });
  });
  test("monthly buckets sum days before taking the peak", async () => {
    expect(await queryGranularityMax(await history(), IST, "monthly")).toMatchObject({ tokens: 3_300_000 });
  });
});
