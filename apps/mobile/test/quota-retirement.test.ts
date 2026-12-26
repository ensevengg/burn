/** A provider can withdraw a limit (a promotional model tier ends). The phone
 * must stop showing it instead of keeping its last reading forever. */
import { expect, test } from "bun:test";
import { QUOTA_HIDDEN_AFTER_MS, queryQuotas } from "../src/data/repository";
import { mirrorFixture } from "./mirror-fixture";
import { addDirectMachine, pullDirectFromMachines } from "../src/lib/direct";
import type { LiveApi, LivePing, MachineQuotaInput } from "@burn/sync-api";

const MINUTE = 60_000;

function ping(slug: string, serverNowMs: number): LivePing {
  return {
    protocol: 1, slug, displayName: slug, hostGroup: null, osKind: "linux",
    reporterVersion: "0.1.0", tokscaleVersion: "4.21.0", exportSchema: 1,
    reportingTimezone: "UTC", sinceMs: 0, serverNowMs,
  };
}

function quota(metric: string, over: Partial<MachineQuotaInput> = {}): MachineQuotaInput {
  return {
    provider: "claude", accountKey: "no-account", accountLabel: null, plan: "pro", metric, usedPercent: 20,
    remainingPercent: null, remainingLabel: null, resetsAt: null, creditStatus: null, spendControl: null,
    status: "ok", error: null, sourceOffsetMinutes: 0, ...over,
  };
}

/** One reporter; `readings` is what its next quota response holds. */
function machine(slug: string, clock: () => number) {
  const state = { quotas: [] as MachineQuotaInput[], generatedAtMs: null as number | null, offline: false };
  const api: LiveApi = {
    ping: async () => {
      if (state.offline) throw new Error("offline");
      return ping(slug, clock());
    },
    events: async (since) => ({
      sinceMs: since, generatedAt: new Date(clock()).toISOString(), scanStartedAtMs: clock(), events: [],
    }),
    quotas: async () => ({
      generatedAt: new Date(state.generatedAtMs ?? clock()).toISOString(),
      quotas: state.quotas,
    }),
  };
  return { api, state };
}

const metrics = async (db: Parameters<typeof queryQuotas>[0]) =>
  (await queryQuotas(db)).map((card) => `${card.provider}/${card.accountKey}/${card.metric}`).sort();

test("a metric the provider stopped reporting leaves the mirror on the next pull", async () => {
  const fx = mirrorFixture();
  let clock = Date.now() - 3 * 60 * MINUTE;
  const cachy = machine("cachy", () => clock);
  const apiFor = () => cachy.api;
  await addDirectMachine(fx.db, "http://cachy", { apiFor });

  cachy.state.quotas = [
    quota("session"), quota("weekly"), quota("weekly_fable"),
    quota("tokens", { provider: "zai", accountKey: "no-account" }),
  ];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual([
    "claude/no-account/session", "claude/no-account/weekly", "claude/no-account/weekly_fable", "zai/no-account/tokens",
  ]);

  // Fable access ends; Z.ai's check fails this time.
  clock += 10 * MINUTE;
  cachy.state.quotas = [
    quota("session"), quota("weekly"),
    quota("unknown", { provider: "zai", accountKey: "no-account", status: "error", error: "timeout" }),
  ];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual(["claude/no-account/session", "claude/no-account/weekly", "zai/no-account/tokens"]);
  expect(
    await fx.db.getFirstAsync("select count(*) as n from quota_snapshots where metric = 'weekly_fable'"),
  ).toEqual({ n: 0 });
});

test("a stale quota response cannot retire a metric read after it", async () => {
  const fx = mirrorFixture();
  const clock = Date.now() - 60 * MINUTE;
  const cachy = machine("cachy", () => clock);
  const apiFor = () => cachy.api;
  await addDirectMachine(fx.db, "http://cachy", { apiFor });
  cachy.state.quotas = [quota("session"), quota("weekly_fable")];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });

  // The reporter answers with a reading collected before the stored one.
  cachy.state.generatedAtMs = clock - 30 * MINUTE;
  cachy.state.quotas = [quota("session")];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual(["claude/no-account/session", "claude/no-account/weekly_fable"]);
});

test("an offline machine's reading of a withdrawn metric is hidden once the account moves on", async () => {
  const fx = mirrorFixture();
  let clock = Date.now() - 6 * 60 * MINUTE;
  const windows = machine("windows", () => clock);
  const cachy = machine("cachy", () => clock);
  const apis: Record<string, LiveApi> = { "http://windows": windows.api, "http://cachy": cachy.api };
  const apiFor = (endpoint: string) => apis[endpoint]!;
  await addDirectMachine(fx.db, "http://windows", { apiFor });
  await addDirectMachine(fx.db, "http://cachy", { apiFor });

  // Both sides of a dual-boot box read Fable; then the box boots into CachyOS.
  windows.state.quotas = cachy.state.quotas = [quota("session"), quota("weekly_fable")];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  windows.state.offline = true;

  // Within the hour, the withdrawal could still be a reading in flight.
  clock += 30 * MINUTE;
  cachy.state.quotas = [quota("session")];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual(["claude/no-account/session", "claude/no-account/weekly_fable"]);

  clock += 60 * MINUTE;
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual(["claude/no-account/session"]);

  // A machine that still reads the metric brings it back.
  windows.state.offline = false;
  clock += MINUTE;
  windows.state.quotas = [quota("session"), quota("weekly_fable")];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual(["claude/no-account/session", "claude/no-account/weekly_fable"]);
});

test("two id-less accounts on different plans are not one account", async () => {
  const fx = mirrorFixture();
  let clock = Date.now() - 6 * 60 * MINUTE;
  const lite = machine("lite", () => clock);
  const pro = machine("pro", () => clock);
  const apis: Record<string, LiveApi> = { "http://lite": lite.api, "http://pro": pro.api };
  const apiFor = (endpoint: string) => apis[endpoint]!;
  await addDirectMachine(fx.db, "http://lite", { apiFor });
  await addDirectMachine(fx.db, "http://pro", { apiFor });
  // Two people's Z.ai plans; neither provider reading carries an account id.
  const zai = (metric: string, plan: string) => quota(metric, { provider: "zai", accountKey: "no-account", plan });
  lite.state.quotas = [zai("tokens", "lite")];
  pro.state.quotas = [zai("tokens", "pro"), zai("web_searches", "pro")];
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });

  // The pro machine sleeps for hours; its plan's extra limit stays visible.
  pro.state.offline = true;
  clock += 3 * 60 * MINUTE;
  await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  expect(await metrics(fx.db)).toEqual(["zai/no-account/tokens", "zai/no-account/web_searches"]);
});

test("a limit nobody has read for a week is hidden, and returns with the next reading", async () => {
  const fx = mirrorFixture();
  let clock = Date.UTC(2026, 10, 1);
  const laptop = machine("laptop", () => clock);
  const apiFor = () => laptop.api;
  const shown = async () => (await queryQuotas(fx.db, clock)).map((card) => card.provider).sort();
  const read = async (...providers: string[]) => {
    laptop.state.quotas = providers.map((provider) => quota("weekly", { provider, accountKey: provider }));
    await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
  };
  await addDirectMachine(fx.db, "http://laptop", { apiFor });
  await read("claude", "grok");

  // Grok's login is gone: its last reading only gets older.
  clock += QUOTA_HIDDEN_AFTER_MS;
  await read("claude");
  expect(await shown()).toEqual(["claude", "grok"]);
  clock += 1;
  expect(await shown()).toEqual(["claude"]);

  await read("claude", "grok");
  expect(await shown()).toEqual(["claude", "grok"]);
});
