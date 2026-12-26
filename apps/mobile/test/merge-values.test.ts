/** Pages are bound as JSON. Stored values, their SQLite storage classes and
 * the changed counts must be what binding every value on its own produced,
 * which `mergeByValue` still does here. */
import { expect, test } from "bun:test";
import { liveEventId, type MachineEventInput } from "@burn/sync-api";
import { mergePeerEvents, preparePeerEvents } from "../src/lib/mirror-writes";
import { valueCases } from "./event-value-cases";
import { mirrorFixture } from "./mirror-fixture";

type Fixture = ReturnType<typeof mirrorFixture>;

const columnsOf = (fx: Fixture) =>
  (fx.native.query("select name from pragma_table_info('usage_events')").all() as { name: string }[]).map((c) => c.name);

function mergeByValue(fx: Fixture, events: MachineEventInput[], track = false): number {
  const columns = columnsOf(fx);
  let changed = 0;
  for (const e of events) {
    const id = liveEventId("m", e.client, e.dedupKey);
    if (track && !fx.native.query("select 1 from usage_events where event_id = ?").get(id))
      fx.native.query("insert or ignore into reconcile_new_events values ('e', ?)").run(id);
    changed += fx.native
      .query(
        `insert into usage_events (${columns.join(",")}) values (${columns.map(() => "?").join(",")})
         on conflict(event_id) do update set ${columns.slice(1).map((c) => `${c}=excluded.${c}`).join(",")}
         where (${columns.slice(1).join(",")}) is not (${columns.slice(1).map((c) => `excluded.${c}`).join(",")})`,
      )
      .run(
        id, "e", e.client, e.providerId, e.modelId, e.sessionId, e.sessionTitle, e.workspaceKey, e.workspaceLabel, e.agent,
        e.occurredAtMs, e.sourceOffsetMinutes, e.sourceTimezone, e.sourceLocalDate, e.inputTokens, e.outputTokens,
        e.cacheReadTokens, e.cacheWriteTokens, e.reasoningTokens, e.messageCount, e.isTurnStart ? 1 : 0, e.durationMs,
        e.cost, e.costSource, e.cacheSavings ?? null, e.costIsComplete ? 1 : 0, e.modelAttributionConflicted ? 1 : 0, e.parserVersion,
      ).changes;
  }
  return changed;
}

const merge = (fx: Fixture, events: MachineEventInput[], track = false) =>
  mergePeerEvents(fx.db, preparePeerEvents("e", "m", events), () => {}, track);

/** Every column as (storage class, bytes, value), in insertion order. */
const contents = (fx: Fixture) => ({
  rows: fx.native
    .query(`select ${columnsOf(fx).map((c) => `typeof(${c}), hex(${c}), ${c}`).join(",")} from usage_events order by rowid`)
    .values(),
  tracked: fx.native.query("select * from reconcile_new_events order by 1, 2").values(),
});

test("every awkward value is stored exactly as binding it alone stores it", async () => {
  for (const [name, event] of valueCases) {
    const [json, reference] = [mirrorFixture(), mirrorFixture()];
    expect({ name, changed: await merge(json, [event]) }).toEqual({ name, changed: mergeByValue(reference, [event]) });
    expect({ name, ...contents(json) }).toEqual({ name, ...contents(reference) });
    // Writing the same row again is no change, whatever its values.
    expect({ name, again: await merge(json, [event]) }).toEqual({ name, again: 0 });
  }
});

test("only rows JSON could alter fall back to binding each value", () => {
  const fallback = valueCases
    .filter(([, event]) => preparePeerEvents("e", "m", [event]).batches[0]!.json === null)
    .map(([name]) => name);
  expect(fallback).toEqual([
    "number 0.1", "number 1.5", "number 0.30000000000000004", "number 1234.000000001",
    "number 9007199254740992", "number 9007199254740994", "number 9300000000000000000", "number 1e+21",
    "number 1.7976931348623157e+308", "number 5e-324", "number 2.2250738585072014e-308",
    "text looks escaped", "text lone high surrogate", "text lone low surrogate", "text swapped surrogates",
    "text NUL", "text leading NUL", "text trailing NUL",
  ]);
});

test("random pages with repeats, corrections and fallback batches match binding by value", async () => {
  let seed = 7;
  const r = (n: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const [json, reference] = [mirrorFixture(), mirrorFixture()];
  const usual = valueCases.filter(([, event]) => preparePeerEvents("e", "m", [event]).batches[0]!.json !== null);
  for (let round = 0; round < 12; round++) {
    const pool = round % 3 === 0 ? valueCases : usual;
    // Fewer keys than rows: the same id repeats within a batch and across them.
    const page = Array.from({ length: 1 + r(700) }, () => ({
      ...pool[r(pool.length)]![1],
      dedupKey: `k${r(500)}`,
      cost: `0.0${r(3)}`,
    }));
    const track = r(2) === 0;
    expect(await merge(json, page, track)).toBe(mergeByValue(reference, page, track));
    expect(contents(json)).toEqual(contents(reference));
  }
});

test("cancelling between batches stops the page", async () => {
  const fx = mirrorFixture();
  const events = Array.from({ length: 1000 }, (_, i) => ({ ...valueCases[0]![1], dedupKey: `k${i}` }));
  await expect(
    mergePeerEvents(fx.db, preparePeerEvents("e", "m", events), () => {
      if (fx.writes.length >= 2) throw new Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  expect(fx.writes.length).toBe(2);
});
