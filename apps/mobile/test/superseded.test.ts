/** dropSupersededEvents starts from the inserted rows' sessions. It must delete
 * exactly what the whole-machine query it replaced deleted, kept here as the
 * oracle, on random mirrors full of equal-token siblings. */
import { expect, test } from "bun:test";
import type { SQLiteDatabase } from "expo-sqlite";
import { dropSupersededEvents } from "../src/lib/mirror-writes";
import { mirrorFixture } from "./mirror-fixture";

const fields = [
  "client", "session_id", "model_id", "input_tokens", "output_tokens",
  "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
];
const content = fields.join(", ");
const same = (a: string, b: string) => fields.map((f) => `${a}.${f} = ${b}.${f}`).join(" and ");
const wholeMachineDelete = `with inserted as (
    select u.event_id, u.occurred_at_ms, ${fields.map((f) => `u.${f}`).join(", ")}
    from reconcile_new_events as tracked
    join usage_events as u on u.event_id = tracked.event_id
    where tracked.environment_id = ?1 and u.environment_id = ?1 and u.parser_version = ?2
  ),
  candidates as (
    select old.event_id, old.occurred_at_ms, ${fields.map((f) => `old.${f}`).join(", ")},
      exists (
        select 1 from inserted
        where ${same("inserted", "old")} and inserted.occurred_at_ms = old.occurred_at_ms
      ) as same_instant
    from usage_events as old
    where old.environment_id = ?1 and old.parser_version <> ?2
      and exists (
        select 1 from reconcile_sessions as reported
        where reported.environment_id = ?1
          and reported.client = old.client
          and reported.session_id = old.session_id)
  ),
  stale as (
    select event_id, ${content},
      row_number() over (
        partition by ${content}
        order by same_instant desc, occurred_at_ms, event_id) as nth
    from candidates
  ),
  replacements as (
    select ${content}, count(*) as available from inserted group by ${content}
  )
  delete from usage_events where event_id in (
    select stale.event_id from stale join replacements using (${content})
    where stale.nth <= replacements.available)`;

function random(seed: number): (n: number) => number {
  return (n) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}

test("superseded rows match the whole-machine query on random mirrors", async () => {
  const fx = mirrorFixture();
  const remaining = () =>
    (fx.native.query("select event_id from usage_events order by event_id").values() as string[][]).flat();
  const insert = fx.native.query(
    `insert into usage_events (event_id, environment_id, client, provider_id, model_id, session_id,
       occurred_at_ms, input_tokens, output_tokens, parser_version) values (?, ?, ?, 'p', ?, ?, ?, ?, ?, ?)`,
  );
  let deletingRounds = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const r = random(seed);
    fx.native.exec("delete from usage_events; delete from reconcile_new_events; delete from reconcile_sessions");
    for (let i = 0; i < 28; i++) {
      const environment = r(5) ? "e" : "other";
      const parser = r(3);
      const id = `${r(1_000_000)}-${i}`;
      insert.run(id, environment, `c${r(2)}`, `m${r(8) ? 0 : 1}`, `s${r(2)}`, r(5), r(2), r(8) ? 0 : 1, `p${parser}`);
      // Mostly current-parser rows, but an abandoned pass can leave others tracked.
      if (r(4) && (parser === 1 || !r(5)))
        fx.native.query("insert into reconcile_new_events values (?, ?)").run(environment, id);
    }
    for (const environment of ["e", "other"])
      for (const client of ["c0", "c1"])
        for (const session of ["s0", "s1"])
          if (r(4)) fx.native.query("insert into reconcile_sessions values (?, ?, ?)").run(environment, client, session);

    const before = remaining();
    fx.native.exec("begin");
    fx.native.query(wholeMachineDelete).run("e", "p1");
    const expected = remaining();
    fx.native.exec("rollback");
    const deleted = await dropSupersededEvents(fx.db, "e", "p1");
    expect({ seed, rows: remaining() }).toEqual({ seed, rows: expected });
    expect(deleted).toBe(before.length - expected.length);
    if (deleted > 0) deletingRounds++;
  }
  expect(deletingRounds).toBeGreaterThan(200);
  expect(fx.native.query("select count(*) as n from reconcile_new_events where environment_id = 'e'").get()).toEqual({ n: 0 });
});

test("a large tracked set is settled by one scan when nothing older exists, and still cleaned when something does", async () => {
  for (const older of [0, 2]) {
    const fx = mirrorFixture();
    fx.native.exec(`
      with recursive n(i) as (select 1 union all select i + 1 from n where i < 5001)
      insert into usage_events (event_id, environment_id, client, provider_id, model_id, session_id, occurred_at_ms, parser_version)
      select 'new' || i, 'e', 'c', 'p', 'm', 's', i, 'p1' from n;
      insert into reconcile_new_events select 'e', event_id from usage_events;
      insert into reconcile_sessions values ('e', 'c', 's');`);
    for (let i = 0; i < older; i++)
      fx.native
        .query("insert into usage_events (event_id, environment_id, client, provider_id, model_id, session_id, occurred_at_ms, parser_version) values (?, 'e', 'c', 'p', 'm', 's', 1, 'p0')")
        .run(`old${i}`);
    const statements: string[] = [];
    const db = {
      ...fx.db,
      runAsync: (sql: string, params: never[]) => (statements.push(sql), fx.db.runAsync(sql, params)),
    } as unknown as SQLiteDatabase;
    expect(await dropSupersededEvents(db, "e", "p1")).toBe(older);
    expect(statements.some((sql) => sql.includes("usage_events"))).toBe(older > 0);
    expect(fx.native.query("select count(*) as n from usage_events").get()).toEqual({ n: 5001 });
    expect(fx.native.query("select count(*) as n from reconcile_new_events").get()).toEqual({ n: 0 });
  }
});
