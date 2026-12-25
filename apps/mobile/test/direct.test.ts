import { describe, expect, test } from "bun:test";
import {
  LIVE_OVERLAP_MS,
  liveEventId,
  LiveError,
  LiveUnreachableError,
  type MachineEventInput,
  type LiveApi,
  type LiveEventsPage,
  type LivePing,
} from "@burn/sync-api";
import { querySystems, queryWindowOverview } from "../src/data/repository";
import { subscribePullProgress, type PullProgress } from "../src/lib/sync-state";
import { mirrorFixture } from "./mirror-fixture";
import {
  addDirectMachine,
  directEnvId,
  listDirectMachines,
  pullDirectFromMachines,
  removeDirectMachine,
  type DirectPullOptions,
} from "../src/lib/direct";

function ingestRow(over: Partial<MachineEventInput> = {}): MachineEventInput {
  return {
    client: "codex",
    providerId: "openai",
    modelId: "gpt-5.2",
    sessionId: "s1",
    sessionTitle: null,
    workspaceKey: null,
    workspaceLabel: null,
    agent: null,
    occurredAtMs: 1725599000000,
    sourceOffsetMinutes: 330,
    sourceTimezone: "Asia/Kolkata",
    sourceLocalDate: "2024-09-06",
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    messageCount: 1,
    isTurnStart: true,
    durationMs: 100,
    cost: "0.000123",
    costSource: "provider_reported",
    costIsComplete: true,
    modelAttributionConflicted: false,
    parserVersion: "tokscale-4.15.1",
    dedupKey: "v1:codex:s1:1725599000000:1",
    ...over,
  };
}

function ping(over: Partial<LivePing> = {}): LivePing {
  return {
    protocol: 1,
    slug: "win",
    displayName: "Win",
    hostGroup: null,
    osKind: "windows",
    reporterVersion: "0.1.0",
    tokscaleVersion: "4.15.1",
    exportSchema: 1,
    reportingTimezone: "Asia/Kolkata",
    sinceMs: null,
    serverNowMs: Date.now(),
    ...over,
  };
}

interface FakeEntry {
  ping?: LivePing;
  failPing?: Error;
  page?: LiveEventsPage;
  failEvents?: Error;
  quotas?: { generatedAt: string; quotas: Record<string, unknown>[] };
  seenSince: (number | null)[];
  seenPingSignal: AbortSignal | null;
}

function directApiFor(
  map: Record<string, FakeEntry>,
): NonNullable<DirectPullOptions["apiFor"]> {
  return (endpoint: string) => {
    const entry =
      map[endpoint] ??
      (map[endpoint] = { seenSince: [], seenPingSignal: null });
    return {
      ping: async (signal) => {
        entry.seenPingSignal = signal ?? null;
        if (signal?.aborted) throw new LiveUnreachableError("aborted");
        if (entry.failPing) throw entry.failPing;
        return entry.ping ?? ping();
      },
      events: async (sinceMs, signal) => {
        if (signal?.aborted) throw new LiveUnreachableError("aborted");
        entry.seenSince.push(sinceMs);
        if (entry.failEvents) throw entry.failEvents;
        if (!entry.page)
          return {
            sinceMs,
            generatedAt: "2026-09-07T10:00:00.000Z",
            events: [],
          };
        return entry.page;
      },
      quotas: async (signal) => {
        if (signal?.aborted) throw new LiveUnreachableError("aborted");
        if (!entry.quotas) throw new Error("no quotas configured");
        return entry.quotas as never;
      },
    } satisfies LiveApi;
  };
}

async function seedEnvironment(
  fx: { db: import("expo-sqlite").SQLiteDatabase },
  slug: string,
  id: string,
) {
  await fx.db.runAsync(
    `insert into environments (id, slug, display_name, os_kind, reporting_timezone)
     values (?, ?, ?, 'windows', 'Asia/Kolkata')`,
    [id, slug, slug],
  );
}

async function seedCachedEvent(
  fx: { db: import("expo-sqlite").SQLiteDatabase },
  envId: string,
  slug: string,
  row: MachineEventInput,
) {
  await fx.db.runAsync(
    `insert or replace into usage_events
     (event_id, environment_id, client, provider_id, model_id, session_id, session_title,
      workspace_key, workspace_label, agent, occurred_at_ms, source_offset_minutes, source_timezone,
      source_local_date, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, message_count, is_turn_start, duration_ms, cost, cost_source,
      cost_is_complete, model_attribution_conflicted, parser_version)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      liveEventId(slug, row.client, row.dedupKey),
      envId,
      row.client,
      row.providerId,
      row.modelId,
      row.sessionId,
      row.sessionTitle,
      row.workspaceKey,
      row.workspaceLabel,
      row.agent,
      row.occurredAtMs,
      row.sourceOffsetMinutes,
      row.sourceTimezone,
      row.sourceLocalDate,
      row.inputTokens,
      row.outputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      row.reasoningTokens,
      row.messageCount,
      row.isTurnStart ? 1 : 0,
      row.durationMs,
      row.cost,
      row.costSource,
      row.costIsComplete ? 1 : 0,
      row.modelAttributionConflicted ? 1 : 0,
      row.parserVersion,
    ],
  );
}

describe("direct mode registry", () => {
  test("add validates via /ping, registers, and mints a direct env row", async () => {
    const fx = mirrorFixture();
    const api = directApiFor({ "http://win:8787": { ping: ping() } });
    const added = await addDirectMachine(fx.db, "http://win:8787/", {
      apiFor: api,
      now: () => 1000,
    });
    expect(added).toEqual({
      id: directEnvId("win"),
      slug: "win",
      displayName: "Win",
    });
    const machines = await listDirectMachines(fx.db);
    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({
      slug: "win",
      baseUrl: "http://win:8787",
    });
    const env = await fx.db.getFirstAsync<Record<string, unknown>>(
      "select * from environments where id = ?",
      [directEnvId("win")],
    );
    expect(env!.slug).toBe("win");
    expect(env!.live_endpoint).toBe("http://win:8787");
  });

  test("adding reuses an existing cached environment id with the same slug", async () => {
    const fx = mirrorFixture();
    await seedEnvironment(fx, "win", "existing-uuid-win");
    const api = directApiFor({ "http://win:8787": { ping: ping() } });
    const added = await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: api,
    });
    expect(added.id).toBe("existing-uuid-win");
  });

  test("an unreachable endpoint is refused at add time", async () => {
    const fx = mirrorFixture();
    const api = directApiFor({
      "http://win:8787": { failPing: new LiveUnreachableError("timeout") },
    });
    await expect(
      addDirectMachine(fx.db, "http://win:8787", { apiFor: api }),
    ).rejects.toThrow(/no answer/);
    expect(await listDirectMachines(fx.db)).toHaveLength(0);
  });
});

describe("direct pull", () => {
  test("pull status carries the machine's advertised capabilities, never an impostor's", async () => {
    const fx = mirrorFixture();
    const seen: FakeEntry = { seenSince: [], seenPingSignal: null, ping: ping({ capabilities: ["paged-events", "power-mode"] }) };
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: directApiFor({ "http://win:8787": seen }) });
    const [live] = await pullDirectFromMachines(fx.db, { apiFor: directApiFor({ "http://win:8787": seen }) });
    expect(live!.capabilities).toEqual(["paged-events", "power-mode"]);

    seen.ping = ping({ slug: "other", capabilities: ["power-mode"] });
    const [skipped] = await pullDirectFromMachines(fx.db, { apiFor: directApiFor({ "http://win:8787": seen }) });
    expect(skipped!.state).toBe("skipped");
    expect(skipped!.capabilities).toBeUndefined();
  });

  test("advertised capabilities persist for offline launches and leave with the machine", async () => {
    const fx = mirrorFixture();
    const seen: FakeEntry = { seenSince: [], seenPingSignal: null, ping: ping({ capabilities: ["power-mode"] }) };
    const { id } = await addDirectMachine(fx.db, "http://win:8787", { apiFor: directApiFor({ "http://win:8787": seen }) });
    await pullDirectFromMachines(fx.db, { apiFor: directApiFor({ "http://win:8787": seen }) });
    // The machine then goes away; the stored advertisement survives the failed pull.
    seen.failPing = new LiveUnreachableError("offline");
    await pullDirectFromMachines(fx.db, { apiFor: directApiFor({ "http://win:8787": seen }), pingRetryDelayMs: 1, pingRetryWindowMs: 20 });
    const [system] = await querySystems(fx.db);
    expect(system).toMatchObject({ endpoint: "http://win:8787", capabilities: ["power-mode"] });
    await removeDirectMachine(fx.db, id);
    expect(await fx.db.getFirstAsync("select value from kv where key = ?", [`direct_caps_${id}`])).toBeNull();
  });

  test("first pull takes full history and atomically sets the cursor", async () => {
    const fx = mirrorFixture();
    const seen: FakeEntry = {
      seenSince: [],
      seenPingSignal: null,
      page: {
        sinceMs: null,
        generatedAt: "2026-09-07T10:00:00.000Z",
        events: [ingestRow()],
      },
    };
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => 5_000,
    });
    const statuses = await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => 10_000,
    });
    expect(statuses[0]).toMatchObject({
      state: "live",
      slug: "win",
      pulledEvents: 1,
      error: null,
    });
    // A new phone starts with full machine history.
    expect(seen.seenSince[0]).toBe(0); // first pull: full history
    const row = await fx.db.getFirstAsync<Record<string, unknown>>(
      "select * from usage_events where event_id = ?",
      [liveEventId("win", "codex", "v1:codex:s1:1725599000000:1")],
    );
    expect(row).not.toBeNull();
    expect(row!.environment_id).toBe(directEnvId("win"));
    const cursor = await fx.db.getFirstAsync<{ value: string }>(
      "select value from kv where key = 'direct_since_v3_" +
        directEnvId("win") +
        "'",
    );
    expect(Number(cursor!.value)).toBe(Date.parse("2026-09-07T10:00:00Z"));
  });

  test("the second pull passes cursor-minus-overlap and merges the fresh tail", async () => {
    const fx = mirrorFixture();
    const seen: FakeEntry = {
      seenSince: [],
      page: {
        sinceMs: null,
        generatedAt: "2026-09-07T10:00:00.000Z",
        events: [ingestRow()],
      },
    };
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => 10_000_000,
    });
    await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => 10_000_000,
    });
    const newer = ingestRow({
      sessionId: "s2",
      occurredAtMs: 1725599500000,
      dedupKey: "v1:codex:s2:1725599500000:1",
    });
    seen.page = {
      sinceMs: 1000,
      generatedAt: "2026-09-07T10:05:00.000Z",
      events: [newer],
    };
    let clock = 11_000_000;
    const statuses = await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => clock,
    });
    expect(statuses[0]!.pulledEvents).toBe(1);
    expect(seen.seenSince[1]).toBe(
      Date.parse("2026-09-07T10:00:00Z") - LIVE_OVERLAP_MS,
    );
    const row = await fx.db.getFirstAsync<Record<string, unknown>>(
      "select * from usage_events where event_id = ?",
      [liveEventId("win", "codex", "v1:codex:s2:1725599500000:1")],
    );
    expect(row).not.toBeNull();
    const first = await fx.db.getFirstAsync<{ n: number }>(
      "select count(*) as n from usage_events",
    );
    expect(first!.n).toBe(2);
  });

  test("the fixed cursor generation ignores a legacy tail-only first-pull cursor", async () => {
    const fx = mirrorFixture();
    const seen: FakeEntry = {
      seenSince: [],
      seenPingSignal: null,
      page: {
        sinceMs: 0,
        generatedAt: "2026-09-07T10:00:00.000Z",
        events: [ingestRow()],
      },
    };
    const id = directEnvId("win");
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => 10_000_000,
    });
    // The original direct-mode release advanced this key after fetching only
    // the reporter's recent tail. It must not suppress the corrective backfill.
    await fx.db.runAsync("insert into kv (key, value) values (?, ?)", [
      `direct_since_${id}`,
      "10000000",
    ]);

    await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({ "http://win:8787": seen }),
      now: () => 11_000_000,
    });

    expect(seen.seenSince[0]).toBe(0);
  });

  test("quotas upsert per-environment and never clobber other machines", async () => {
    const fx = mirrorFixture();
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": { seenSince: [] } }),
    });
    // Another machine's quota row must survive a win pull.
    await fx.db.runAsync(
      `insert into quota_snapshots (row_key, environment_id, provider, account_key, metric, status, fetched_at)
       values ('other-env|codex|acc|5h', 'other-env', 'codex', 'acc', '5h', 'ok', '2026-09-01T00:00:00.000Z')`,
    );
    const quotas = {
      generatedAt: "2026-09-07T11:00:00.000Z",
      quotas: [
        {
          provider: "codex",
          accountKey: "shared",
          accountLabel: "Personal",
          plan: null,
          metric: "5h",
          usedPercent: 40,
          remainingPercent: 60,
          remainingLabel: null,
          resetsAt: null,
          status: "ok",
          error: null,
          sourceOffsetMinutes: 330,
        },
      ],
    };
    const statuses = await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({ "http://win:8787": { seenSince: [], quotas } }),
      now: () => 10_000_000,
    });
    expect(statuses[0]!.pulledQuotas).toBe(1);
    const rows = await fx.db.getAllAsync<Record<string, unknown>>(
      "select row_key, environment_id from quota_snapshots order by row_key",
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.row_key)).toContain(
      JSON.stringify([directEnvId("win"), "codex", "shared", "5h", "ok"]),
    );
    expect(rows.map((r) => r.row_key)).toContain("other-env|codex|acc|5h");
  });

  test("direct merge always applies machine corrections to cached rows", async () => {
    const fx = mirrorFixture();
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": { seenSince: [] } }),
      now: () => 1_000,
    });
    const shared = ingestRow({ inputTokens: 777 });
    await seedCachedEvent(fx, directEnvId("win"), "win", shared);
    const statuses = await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({
        "http://win:8787": {
          seenSince: [],
          page: {
            sinceMs: null,
            generatedAt: "2026-09-07T10:00:00Z",
            events: [ingestRow({ inputTokens: 12345 })],
          },
        },
      }),
      now: () => 2_000,
    });
    expect(statuses[0]!.state).toBe("live");
    const row = await fx.db.getFirstAsync<Record<string, unknown>>(
      "select * from usage_events where event_id = ?",
      [liveEventId("win", "codex", "v1:codex:s1:1725599000000:1")],
    );
    expect(row!.input_tokens).toBe(12345);
  });

  test("remove cascades registry, env, events, quotas, and cursor", async () => {
    const fx = mirrorFixture();
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": { seenSince: [] } }),
      now: () => 1_000,
    });
    await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({
        "http://win:8787": {
          seenSince: [],
          page: {
            sinceMs: null,
            generatedAt: "2026-09-07T10:00:00Z",
            events: [ingestRow()],
          },
        },
      }),
      now: () => 2_000,
    });
    await removeDirectMachine(fx.db, directEnvId("win"));
    expect(await listDirectMachines(fx.db)).toHaveLength(0);
    for (const table of [
      "direct_machines",
      "usage_events",
      "quota_snapshots",
      "environments",
    ]) {
      const r = await fx.db.getFirstAsync<{ n: number }>(
        `select count(*) as n from ${table}`,
      );
      expect(r!.n).toBe(0);
    }
    const cursor = await fx.db.getFirstAsync<{ value: string }>(
      "select value from kv where key = 'direct_since_v3_" +
        directEnvId("win") +
        "'",
    );
    expect(cursor).toBeNull();
  });

  test("offline and slug-mismatch machines report without writing", async () => {
    const fx = mirrorFixture();
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": { seenSince: [] } }),
      now: () => 1_000,
    });
    await addDirectMachine(fx.db, "http://cachyos:8787", {
      apiFor: directApiFor({
        "http://win:8787": { seenSince: [] },
        "http://cachyos:8787": {
          seenSince: [],
          ping: ping({ slug: "cachyos" }),
          failEvents: new Error("boom"),
        },
      }),
      now: () => 1_000,
    });
    const statuses = await pullDirectFromMachines(fx.db, {
      apiFor: directApiFor({
        "http://win:8787": { seenSince: [] },
        "http://cachyos:8787": {
          seenSince: [],
          ping: ping({ slug: "cachyos" }),
          failEvents: new Error("boom"),
        },
      }),
      now: () => 2_000,
    });
    const byslug = Object.fromEntries(statuses.map((s) => [s.slug, s]));
    expect(byslug["win"]!.state).toBe("live");
    expect(byslug["cachyos"]!.state).toBe("error");
    const winEnv = await fx.db.getFirstAsync<{ n: number }>(
      "select count(*) as n from usage_events where environment_id = ?",
      [directEnvId("win")],
    );
    expect(winEnv!.n).toBe(0);
  });

  test("each machine publishes its own settle without waiting for slower machines", async () => {
    const fx = mirrorFixture();
    const apis = {
      "http://win:8787": { seenSince: [] },
      "http://cachyos:8787": { seenSince: [], ping: ping({ slug: "cachyos" }) },
    } satisfies Record<string, FakeEntry>;
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: directApiFor(apis), now: () => 1_000 });
    await addDirectMachine(fx.db, "http://cachyos:8787", { apiFor: directApiFor(apis), now: () => 1_000 });
    let releaseOffline!: () => void;
    const offlineGate = new Promise<void>((resolve) => (releaseOffline = resolve));
    const fast = directApiFor(apis);
    const events: PullProgress[] = [];
    const unsubscribe = subscribePullProgress((db, event) => {
      if (db === fx.db) events.push(event);
    });
    try {
      const pending = pullDirectFromMachines(fx.db, {
        apiFor: (endpoint) =>
          endpoint === "http://win:8787"
            ? {
                ...fast(endpoint),
                ping: async () => {
                  await offlineGate;
                  throw new LiveUnreachableError("timed out");
                },
              }
            : fast(endpoint),
        now: () => 2_000,
        pingRetryDelayMs: 1,
        pingRetryWindowMs: 20,
      });
      for (let i = 0; i < 50 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 1));
      expect(events).toEqual([
        { kind: "begin", machines: [directEnvId("win"), directEnvId("cachyos")] },
        { kind: "settled", environmentId: directEnvId("cachyos"), state: "live" },
      ]);
      releaseOffline();
      await pending;
      expect(events.at(-1)).toEqual({ kind: "settled", environmentId: directEnvId("win"), state: "offline" });
    } finally {
      unsubscribe();
    }
  });

  test("an aborted direct pull never commits", async () => {
    const fx = mirrorFixture();
    await addDirectMachine(fx.db, "http://win:8787", {
      apiFor: directApiFor({ "http://win:8787": { seenSince: [] } }),
      now: () => 1_000,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      pullDirectFromMachines(fx.db, {
        apiFor: directApiFor({
          "http://win:8787": {
            seenSince: [],
            page: {
              sinceMs: null,
              generatedAt: "2026-09-07T10:00:00Z",
              events: [ingestRow()],
            },
          },
        }),
        signal: controller.signal,
        now: () => 2_000,
      }),
    ).rejects.toThrow("cancelled");
    const cursor = await fx.db.getFirstAsync<{ value: string }>(
      "select value from kv where key = 'direct_since_v3_" +
        directEnvId("win") +
        "'",
    );
    expect(cursor).toBeNull();
  });
});

test("an aborted direct pull cannot commit a downloaded page queued behind another writer", async () => {
  const { withWriteLock } = await import("../src/lib/writelock");
  const fx = mirrorFixture();
  let downloaded!: () => void;
  const seen = new Promise<void>((resolve) => {
    downloaded = resolve;
  });
  let release!: () => void;
  let lock: Promise<void>;
  const api: LiveApi = {
    ping: async () => ping(),
    events: async () => {
      lock = withWriteLock(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      downloaded();
      return {
        sinceMs: 0,
        generatedAt: "2026-09-30T10:00:00Z",
        events: [ingestRow()],
      };
    },
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const controller = new AbortController();
  const pending = pullDirectFromMachines(fx.db, {
    apiFor: () => api,
    signal: controller.signal,
  }).catch(() => []);
  await seen;
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  release();
  await lock!;
  await pending;
  expect(
    await fx.db.getFirstAsync("select count(*) as n from usage_events"),
  ).toEqual({ n: 0 });
});

test("a downloaded page is hashed while another writer holds the lock, not after", async () => {
  const { withWriteLock } = await import("../src/lib/writelock");
  const fx = mirrorFixture();
  let release!: () => void;
  let lock: Promise<void> | undefined;
  const api: LiveApi = {
    ping: async () => ping(),
    events: async () => {
      lock = withWriteLock(() => new Promise<void>((resolve) => (release = resolve)));
      return { sinceMs: 0, generatedAt: "2026-09-30T10:00:00Z", events: [ingestRow()] };
    },
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  // The id's hash reads its input character by character.
  const identity = `win|${ingestRow().client}|${ingestRow().dedupKey}`;
  const original = String.prototype.charCodeAt;
  let hashed = false;
  String.prototype.charCodeAt = function (index: number) {
    if (String(this) === identity) hashed = true;
    return original.call(this, index);
  };
  let hashedBeforeRelease: boolean;
  let pending: Promise<unknown>;
  try {
    pending = pullDirectFromMachines(fx.db, { apiFor: () => api });
    await new Promise((resolve) => setTimeout(resolve, 20));
    hashedBeforeRelease = hashed;
  } finally {
    String.prototype.charCodeAt = original;
    release();
  }
  await lock;
  await pending;
  expect(hashedBeforeRelease).toBe(true);
  expect(await fx.db.getFirstAsync("select count(*) as n from usage_events")).toEqual({ n: 1 });
});

test("older direct quotas and later errors cannot evict the last successful quota", async () => {
  const fx = mirrorFixture();
  const q = {
    provider: "codex",
    accountKey: "acc",
    accountLabel: "Personal",
    plan: "Plus",
    metric: "weekly",
    usedPercent: 40,
    remainingPercent: 60,
    remainingLabel: null,
    resetsAt: null,
    creditStatus: null,
    spendControl: null,
    sourceOffsetMinutes: null,
    status: "ok" as const,
    error: null,
  };
  let page = { generatedAt: "2026-09-30T10:00:00Z", quotas: [q] };
  const api: LiveApi = {
    ping: async () => ping(),
    events: async () => ({
      sinceMs: 0,
      generatedAt: page.generatedAt,
      events: [],
    }),
    quotas: async () => page,
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  await pullDirectFromMachines(fx.db, { apiFor: () => api });
  page = {
    generatedAt: "2026-09-30T09:00:00Z",
    quotas: [{ ...q, usedPercent: 20 }],
  };
  await pullDirectFromMachines(fx.db, { apiFor: () => api });
  expect(
    await fx.db.getFirstAsync(
      "select used_percent from quota_snapshots where status='ok'",
    ),
  ).toEqual({ used_percent: 40 });
  const errorApi: LiveApi = {
    ...api,
    quotas: async () => ({
      generatedAt: "2026-09-30T11:00:00Z",
      quotas: [{ ...q, status: "error", error: "vendor unavailable" }],
    }),
  };
  await pullDirectFromMachines(fx.db, { apiFor: () => errorApi });
  expect(
    await fx.db.getFirstAsync(
      "select used_percent from quota_snapshots where status='ok'",
    ),
  ).toEqual({ used_percent: 40 });
});

test("a quota the machine served from its cache is stored at its real collection time", async () => {
  const fx = mirrorFixture();
  const q = {
    provider: "claude", accountKey: "acc", accountLabel: null, plan: null, metric: "5h",
    usedPercent: 40, remainingPercent: 60, remainingLabel: null, resetsAt: null,
    creditStatus: null, spendControl: null, sourceOffsetMinutes: null,
    status: "ok" as const, error: null,
  };
  const api: LiveApi = {
    ping: async () => ping(),
    events: async () => ({ sinceMs: 0, generatedAt: "2026-09-30T10:00:00Z", events: [] }),
    quotas: async () => ({
      generatedAt: "2026-09-30T10:00:00Z",
      quotas: [
        { ...q, fetchedAt: "2026-09-30T09:10:00.000Z" },
        // A claimed collection time after the page itself is not believed.
        { ...q, metric: "weekly", fetchedAt: "2026-09-30T12:00:00.000Z" },
      ],
    }),
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  await pullDirectFromMachines(fx.db, { apiFor: () => api });
  expect(
    await fx.db.getAllAsync("select metric, fetched_at from quota_snapshots order by metric"),
  ).toEqual([
    { metric: "5h", fetched_at: "2026-09-30T09:10:00.000Z" },
    { metric: "weekly", fetched_at: "2026-09-30T10:00:00Z" },
  ]);
});

test("paged direct backfill publishes partial rows, resumes, and checkpoints the scan rather than phone time", async () => {
  const fx = mirrorFixture();
  const seen: (string | undefined)[] = [];
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: 100_000 }),
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
    events: async (since, signal, request) => {
      seen.push(request?.cursor);
      return {
        slug: "win",
        sinceMs: since,
        generatedAt: "2026-09-30T10:00:00Z",
        scanStartedAtMs: 50_000,
        snapshotId: "snapshot",
        contentHash: "hash",
        events: [ingestRow({ dedupKey: request?.cursor ?? "first" })],
        nextCursor: request?.cursor ? null : "second",
      };
    },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const options = { apiFor: () => api, maxPages: 1, now: () => 999_999 };
  expect((await pullDirectFromMachines(fx.db, options))[0]!.hasMore).toBe(true);
  expect(
    await fx.db.getFirstAsync("select count(*) as n from usage_events"),
  ).toEqual({ n: 1 });
  expect(
    await fx.db.getFirstAsync(
      "select value from kv where key='direct_since_v3_direct-win'",
    ),
  ).toBeNull();
  expect((await pullDirectFromMachines(fx.db, options))[0]!.hasMore).toBe(
    false,
  );
  expect(seen).toEqual([undefined, "second"]);
  expect(
    await fx.db.getFirstAsync(
      "select value from kv where key='direct_since_v3_direct-win'",
    ),
  ).toEqual({ value: "50000" });
  expect(
    await fx.db.getFirstAsync("select count(*) as n from usage_events"),
  ).toEqual({ n: 2 });
});

test("an expired partial snapshot restarts safely without duplicating committed rows", async () => {
  const { LiveError } = await import("@burn/sync-api");
  const fx = mirrorFixture();
  let expired = false;
  const api: LiveApi = {
    ping: async () => ping(),
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
    events: async (since, signal, request) => {
      if (request?.cursor && !expired) {
        expired = true;
        throw new LiveError("expired", 410);
      }
      return {
        sinceMs: since,
        generatedAt: "2026-09-30T10:00:00Z",
        scanStartedAtMs: 50_000,
        snapshotId: expired ? "new" : "old",
        events: [ingestRow({ dedupKey: request?.cursor ?? "first" })],
        nextCursor: request?.cursor ? null : "second",
      };
    },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  await pullDirectFromMachines(fx.db, { apiFor: () => api, maxPages: 1 });
  const result = await pullDirectFromMachines(fx.db, {
    apiFor: () => api,
    maxPages: 3,
  });
  expect(result[0]!.state).toBe("live");
  expect(result[0]!.hasMore).toBe(false);
  expect(
    await fx.db.getFirstAsync("select count(*) as n from usage_events"),
  ).toEqual({ n: 2 });
});

test("machine corrections replace cached content and unchanged refreshes are no-ops", async () => {
  const fx = mirrorFixture();
  const row = ingestRow();
  const api: LiveApi = {
    ping: async () => ping(),
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
    events: async () => ({
      sinceMs: 0,
      generatedAt: "2026-09-30T10:00:00Z",
      events: [{ ...row, inputTokens: 123 }],
    }),
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  await seedCachedEvent(fx, directEnvId("win"), "win", row);
  await pullDirectFromMachines(fx.db, {
    apiFor: () => api,
  });
  expect(
    await fx.db.getFirstAsync("select input_tokens from usage_events"),
  ).toEqual({ input_tokens: 123 });
  expect(
    (
      await pullDirectFromMachines(fx.db, {
        apiFor: () => api,
      })
    )[0]!.pulledEvents,
  ).toBe(0);
});

test("machine clock rollback forces full reconciliation and resets the scan checkpoint", async () => {
  const fx = mirrorFixture();
  const seen: (number | null)[] = [];
  let serverClock = 500_000;
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: serverClock }),
    quotas: async () => ({
      generatedAt: new Date(serverClock).toISOString(),
      quotas: [],
    }),
    events: async (since) => {
      seen.push(since);
      return {
        sinceMs: since,
        scanStartedAtMs: serverClock,
        generatedAt: new Date(serverClock).toISOString(),
        events: [],
      };
    },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  await pullDirectFromMachines(fx.db, { apiFor: () => api });
  serverClock = 100_000;
  await pullDirectFromMachines(fx.db, { apiFor: () => api });
  expect(seen).toEqual([0, 0]);
  expect(
    await fx.db.getFirstAsync(
      "select value from kv where key='direct_since_v3_direct-win'",
    ),
  ).toEqual({ value: "100000" });
});

test("an add-machine ping released after reset cannot recreate the registry", async () => {
  const fx = mirrorFixture();
  const { advanceSyncGeneration } = await import("../src/lib/sync-state");
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const api: LiveApi = {
    ping: async () => {
      await gate;
      return ping();
    },
    events: async () => {
      throw new Error("unused");
    },
    quotas: async () => {
      throw new Error("unused");
    },
  };
  const pending = addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const result = pending.catch((err: Error) => err);
  advanceSyncGeneration(fx.db);
  release();
  try {
    expect(await result).toBeInstanceOf(Error);
    expect(await listDirectMachines(fx.db)).toEqual([]);
    expect(await fx.db.getAllAsync("select id from environments")).toEqual([]);
  } finally {
    await result;
    fx.native.close();
  }
});

test("refreshes for different machines queue instead of silently dropping the second target", async () => {
  const fx = mirrorFixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const started = new Promise<void>((r) => {
    entered = r;
  });
  let block = false;
  const calls: string[] = [];
  const apiFor = (url: string): LiveApi => ({
    ping: async () => {
      const slug = url.endsWith("/a") ? "a" : "b";
      if (block) {
        calls.push(slug);
        if (slug === "a") {
          entered();
          await gate;
        }
      }
      return ping({ slug });
    },
    events: async () => ({
      sinceMs: 0,
      generatedAt: new Date().toISOString(),
      events: [],
    }),
    quotas: async () => ({ generatedAt: new Date().toISOString(), quotas: [] }),
  });
  const a = await addDirectMachine(fx.db, "http://probe/a", { apiFor });
  const b = await addDirectMachine(fx.db, "http://probe/b", { apiFor });
  block = true;
  const first = pullDirectFromMachines(fx.db, { environmentId: a.id, apiFor });
  await started;
  const second = pullDirectFromMachines(fx.db, { environmentId: b.id, apiFor });
  release();
  try {
    expect((await second).map((s) => s.environmentId)).toEqual([b.id]);
    expect(calls).toEqual(["a", "b"]);
    await first;
  } finally {
    release();
    await Promise.allSettled([first, second]);
    fx.native.close();
  }
});

test("a queued targeted refresh is cancelled by reset before it can contact its machine", async () => {
  const { cancelDirectPull } = await import("../src/lib/direct");
  const { advanceSyncGeneration } = await import("../src/lib/sync-state");
  const fx = mirrorFixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const started = new Promise<void>((r) => {
    entered = r;
  });
  let block = false;
  const calls: string[] = [];
  const apiFor = (url: string): LiveApi => ({
    ping: async () => {
      const slug = url.endsWith("/a") ? "a" : "b";
      if (block) {
        calls.push(slug);
        entered();
        await gate;
      }
      return ping({ slug });
    },
    events: async () => ({
      sinceMs: 0,
      generatedAt: new Date().toISOString(),
      events: [],
    }),
    quotas: async () => ({ generatedAt: new Date().toISOString(), quotas: [] }),
  });
  const a = await addDirectMachine(fx.db, "http://probe/a", { apiFor });
  const b = await addDirectMachine(fx.db, "http://probe/b", { apiFor });
  block = true;
  const first = pullDirectFromMachines(fx.db, { environmentId: a.id, apiFor });
  const firstError = first.catch((e: Error) => e);
  await started;
  const second = pullDirectFromMachines(fx.db, { environmentId: b.id, apiFor });
  const secondError = second.catch((e: Error) => e);
  advanceSyncGeneration(fx.db);
  cancelDirectPull(fx.db);
  release();
  try {
    expect(await firstError).toBeInstanceOf(Error);
    expect(await secondError).toBeInstanceOf(Error);
    expect(calls).toEqual(["a"]);
  } finally {
    await Promise.allSettled([first, second]);
    fx.native.close();
  }
});

test("health publishes before a blocked event scan, remains idempotent, and removes with its machine", async () => {
  const { querySystems } = await import("../src/data/repository");
  const { subscribeMirrorChanges } = await import("../src/lib/sync-state");
  const fx = mirrorFixture();
  const now = Date.now();
  const metric = { capturedAtMs: now, cpuLoadPct: 12, cpuTempC: null, ramUsedPct: 50,
    ramTempC: 43, gpuUtilPct: 75, gpuTempC: 60 };
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const api: LiveApi = { ping: async () => ping(), quotas: async () => ({ generatedAt: new Date(now).toISOString(), quotas: [] }),
    metrics: async () => ({ generatedAt: new Date(now).toISOString(), metrics: [metric] }),
    events: async () => { await blocked; throw new Error("usage scan failed"); } };
  const { id } = await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  let healthPublished!: () => void;
  const published = new Promise<void>((resolve) => { healthPublished = resolve; });
  const unsubscribe = subscribeMirrorChanges((db, kind) => { if (db === fx.db && kind === "systems") healthPublished(); });
  const pending = pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => now });
  await published;
  expect((await querySystems(fx.db))[0]!.metrics[0]!.ramUsedPct).toBe(50);
  release();
  const status = (await pending)[0]!;
  expect(status.error).toContain("usage scan failed");
  expect(status.pulledMetrics).toBe(1);
  expect((await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => now }))[0]!.pulledMetrics).toBe(0);
  await removeDirectMachine(fx.db, id);
  expect(fx.native.query("select count(*) as count from machine_metrics").get()).toEqual({ count: 0 });
  unsubscribe();
  fx.native.close();
});

test("old reporters without health remain usable and invalid health never reaches SQLite", async () => {
  const fx = mirrorFixture();
  const api: LiveApi = { ping: async () => ping(), events: async () => ({ sinceMs: 0, generatedAt: new Date().toISOString(), events: [] }),
    quotas: async () => ({ generatedAt: new Date().toISOString(), quotas: [] }) };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  expect((await pullDirectFromMachines(fx.db, { apiFor: () => api }))[0]!.metricsError).toBeNull();
  api.metrics = async () => ({ generatedAt: new Date().toISOString(), metrics: [{ capturedAtMs: 1, cpuLoadPct: 2,
    cpuTempC: null, ramUsedPct: 150, ramTempC: null, gpuUtilPct: null, gpuTempC: null }] });
  expect((await pullDirectFromMachines(fx.db, { apiFor: () => api }))[0]!.metricsError).toContain("0–100");
  expect(fx.native.query("select count(*) as count from machine_metrics").get()).toEqual({ count: 0 });
  fx.native.close();
});

test("health downloaded after reset cannot repopulate the mirror", async () => {
  const { advanceSyncGeneration } = await import("../src/lib/sync-state");
  const { cancelDirectPull } = await import("../src/lib/direct");
  const fx = mirrorFixture();
  const now = Date.now();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const api: LiveApi = { ping: async () => ping(),
    events: async () => ({ generatedAt: new Date(now).toISOString(), sinceMs: 0, events: [] }),
    quotas: async () => ({ generatedAt: new Date(now).toISOString(), quotas: [] }),
    metrics: async () => { entered(); await blocked; return { generatedAt: new Date(now).toISOString(), metrics: [
      { capturedAtMs: now, cpuLoadPct: 12, cpuTempC: null, ramUsedPct: 50, ramTempC: null, gpuUtilPct: null, gpuTempC: null },
    ] }; } };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const pending = pullDirectFromMachines(fx.db, { apiFor: () => api });
  const outcome = pending.catch((err: Error) => err);
  await started;
  advanceSyncGeneration(fx.db);
  cancelDirectPull(fx.db);
  release();
  expect(await outcome).toBeInstanceOf(Error);
  expect((await outcome as Error).message).toContain("cancelled");
  expect(fx.native.query("select count(*) as count from machine_metrics").get()).toEqual({ count: 0 });
  fx.native.close();
});

  test("combines cost and every token bucket across direct machines", async () => {
    const fx = mirrorFixture();
    const apiFor = directApiFor({
      "http://win:8787": {
        ping: ping({ slug: "win", displayName: "Windows" }),
        seenSince: [],
        seenPingSignal: null,
        page: {
          sinceMs: 0,
          generatedAt: "2026-09-10T10:00:00.000Z",
          events: [ingestRow()],
        },
      },
      "http://cachyos:8787": {
        ping: ping({ slug: "cachyos", displayName: "CachyOS", osKind: "linux" }),
        seenSince: [],
        seenPingSignal: null,
        page: {
          sinceMs: 0,
          generatedAt: "2026-09-10T10:00:00.000Z",
          events: [ingestRow({
            inputTokens: 20,
            outputTokens: 4,
            cacheReadTokens: 6,
            cacheWriteTokens: 8,
            reasoningTokens: 10,
            cost: "0.000246",
          })],
        },
      },
    });
    await addDirectMachine(fx.db, "http://win:8787", { apiFor });
    await addDirectMachine(fx.db, "http://cachyos:8787", { apiFor });

    await pullDirectFromMachines(fx.db, { apiFor });

    const { totals } = await queryWindowOverview(fx.db, "UTC", null, "tokens", "yearly");
    expect(totals).toMatchObject({
      inputTokens: 30,
      outputTokens: 6,
      cacheReadTokens: 6,
      cacheWriteTokens: 8,
      reasoningTokens: 10,
      messages: 2,
    });
    expect(totals.cost).toBeCloseTo(0.000369, 9);
    fx.native.close();
  });

test("unchanged reconciliation pages neither evict caches nor refetch event screens", async () => {
  const { subscribeMirrorChanges } = await import("../src/lib/sync-state");
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let late = ingestRow({ dedupKey: "late", occurredAtMs: 1 });
  const orders: (string | undefined)[] = [];
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since, signal, request) => {
      if (!request?.cursor) orders.push(request?.order);
      return {
        slug: "win",
        sinceMs: since,
        generatedAt: new Date(clock).toISOString(),
        scanStartedAtMs: clock,
        snapshotId: `snapshot-${clock}`,
        events: request?.cursor ? [late] : [ingestRow({ dedupKey: "recent", occurredAtMs: 2 })],
        nextCursor: request?.cursor ? null : "older",
      };
    },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  let published = 0;
  const unsubscribe = subscribeMirrorChanges((db, kind) => {
    if (db === fx.db && kind === "events") published++;
  });
  try {
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(published).toBe(2);
    clock += 86_400_001;
    published = 0;
    const unchanged = await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(unchanged[0]!.pulledEvents).toBe(0);
    expect(published).toBe(0);
    clock += 86_400_001;
    late = { ...late, cost: "0.000999" };
    expect((await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock }))[0]!.pulledEvents).toBe(1);
    expect(published).toBe(1);
    expect(orders).toEqual(["desc", "desc", "desc"]);
  } finally {
    unsubscribe();
    fx.native.close();
  }
});

test("a tokscale pin change reconciles and replaces re-keyed rows without dropping pruned history", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let version = "4.15.1";
  // A pin bump re-keys session s1 (derived ordinal -> provider response id).
  // Session s0 is history whose transcript the machine has since pruned.
  const rows = () =>
    version === "4.15.1"
      ? [
          ingestRow({ sessionId: "s0", dedupKey: "v1:pi:s0:1", occurredAtMs: 1 }),
          ingestRow({ sessionId: "s1", dedupKey: "v1:pi:s1:2", occurredAtMs: 2 }),
        ]
      : [
          ingestRow({ sessionId: "s1", dedupKey: "pi:response:r2", occurredAtMs: 2, parserVersion: "tokscale-4.21.0" }),
          ingestRow({ sessionId: "s2", dedupKey: "muse:s2:1", occurredAtMs: 3, parserVersion: "tokscale-4.21.0" }),
        ];
  const sinces: (number | null)[] = [];
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since) => {
      sinces.push(since);
      return {
        sinceMs: since,
        generatedAt: new Date(clock).toISOString(),
        scanStartedAtMs: clock,
        events: version === "4.15.1" ? rows() : rows().filter((row) => row.occurredAtMs >= (since ?? 0)),
      };
    },
  };
  const sessions = async () =>
    (await fx.db.getAllAsync<{ session_id: string; parser_version: string }>(
      "select session_id, parser_version from usage_events order by session_id",
    )).map((row) => `${row.session_id}@${row.parser_version}`);
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    clock += 60_000;
    // Same pin, recent pass: incremental, nothing to reconcile.
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(sinces[1]).toBeGreaterThan(0);

    version = "4.21.0";
    clock += 60_000;
    // Well inside the daily reconciliation window, the pin change alone
    // forces a full-history pass and retires the old s1 key.
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(sinces[2]).toBe(0);
    expect(await sessions()).toEqual(["s0@tokscale-4.15.1", "s1@tokscale-4.21.0", "s2@tokscale-4.21.0"]);

    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(sinces[3]).toBeGreaterThan(0);
  } finally {
    fx.native.close();
  }
});

test("an empty snapshot after a pin change keeps reconciliation pending until rows return", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let version = "4.15.1";
  let empty = false;
  const sinces: (number | null)[] = [];
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since) => {
      sinces.push(since);
      return {
        sinceMs: since,
        generatedAt: new Date(clock).toISOString(),
        scanStartedAtMs: clock,
        events: empty
          ? []
          : version === "4.15.1"
            ? [ingestRow({ sessionId: "s1", dedupKey: "v1:pi:s1:2", occurredAtMs: 2 })]
            : [ingestRow({ sessionId: "s1", dedupKey: "pi:response:r2", occurredAtMs: 2, parserVersion: "tokscale-4.21.0" })],
      };
    },
  };
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });

    // The upgraded reporter answers before its sources are readable.
    version = "4.21.0";
    empty = true;
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(sinces[1]).toBe(0);
    // Nothing is deleted on the strength of an empty snapshot.
    expect(await fx.db.getFirstAsync("select count(*) as n from usage_events")).toEqual({ n: 1 });

    empty = false;
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(sinces[2]).toBe(0);
    expect(
      await fx.db.getAllAsync("select parser_version from usage_events"),
    ).toEqual([{ parser_version: "tokscale-4.21.0" }]);
  } finally {
    fx.native.close();
  }
});

test("a pin change replaces unfinished incremental progress with full reconciliation", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let version = "4.15.1";
  let incremental = false;
  const requests: string[] = [];
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since, _signal, request) => {
      requests.push(`${since}${request?.cursor ? `@${request.cursor}` : ""}`);
      const page = (events: MachineEventInput[], nextCursor: string | null) => ({
        sinceMs: since,
        generatedAt: new Date(clock).toISOString(),
        scanStartedAtMs: clock,
        snapshotId: version,
        events,
        nextCursor,
      });
      if (version === "4.21.0")
        return page([ingestRow({ sessionId: "s1", dedupKey: "pi:response:r2", occurredAtMs: 2, parserVersion: "tokscale-4.21.0" })], null);
      // The incremental window spans two pages; only the first is fetched.
      return page([ingestRow({ sessionId: "s1", dedupKey: "v1:pi:s1:2", occurredAtMs: 2 })], incremental ? "inc-2" : null);
    },
  };
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    incremental = true;
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock, maxPages: 1 });
    expect(
      JSON.parse((await fx.db.getFirstAsync<{ value: string }>(
        "select value from kv where key = 'direct_backfill_direct-win'",
      ))!.value).reconciliation,
    ).toBe(false);

    version = "4.21.0";
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock, continuation: true });
    // The saved incremental cursor is never resumed: the pass starts from full history.
    expect(requests.slice(2)).toEqual(["0"]);
    expect(await fx.db.getAllAsync("select parser_version from usage_events")).toEqual([
      { parser_version: "tokscale-4.21.0" },
    ]);
    expect(
      await fx.db.getFirstAsync(
        "select count(*) as n from kv where key in ('direct_backfill_direct-win', 'direct_reparse_direct-win')",
      ),
    ).toEqual({ n: 0 });
  } finally {
    fx.native.close();
  }
});

test("re-adding a cached machine after a pin change still forces reconciliation", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let version = "4.15.1";
  const sinces: (number | null)[] = [];
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since) => {
      sinces.push(since);
      return {
        sinceMs: since,
        generatedAt: new Date(clock).toISOString(),
        scanStartedAtMs: clock,
        events: [
          version === "4.15.1"
            ? ingestRow({ sessionId: "s1", dedupKey: "v1:pi:s1:2", occurredAtMs: 2 })
            : ingestRow({ sessionId: "s1", dedupKey: "pi:response:r2", occurredAtMs: 2, parserVersion: "tokscale-4.21.0" }),
        ],
      };
    },
  };
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    version = "4.21.0";
    clock += 60_000;
    // A new endpoint for the same machine stores the new pin at registration.
    await addDirectMachine(fx.db, "http://win.tailnet", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(sinces).toEqual([0, 0]);
    expect(await fx.db.getAllAsync("select parser_version from usage_events")).toEqual([
      { parser_version: "tokscale-4.21.0" },
    ]);
  } finally {
    fx.native.close();
  }
});

test("a partly retained session keeps old rows that have no content-equal replacement", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let version = "4.15.1";
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since) => ({
      sinceMs: since,
      generatedAt: new Date(clock).toISOString(),
      scanStartedAtMs: clock,
      events:
        version === "4.15.1"
          ? [
              ingestRow({ dedupKey: "v1:pi:s1:1", occurredAtMs: 1, inputTokens: 10 }),
              ingestRow({ dedupKey: "v1:pi:s1:2", occurredAtMs: 2, inputTokens: 20 }),
            ]
          : // The client compacted s1: only its re-keyed first message remains.
            [ingestRow({ dedupKey: "pi:response:r1", occurredAtMs: 1, inputTokens: 10, parserVersion: "tokscale-4.21.0" })],
    }),
  };
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    version = "4.21.0";
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    expect(
      await fx.db.getAllAsync("select input_tokens, parser_version from usage_events order by input_tokens"),
    ).toEqual([
      { input_tokens: 10, parser_version: "tokscale-4.21.0" },
      { input_tokens: 20, parser_version: "tokscale-4.15.1" },
    ]);
  } finally {
    fx.native.close();
  }
});

test("equal-token events are retired one-to-one against rows the reconciliation inserted", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  let version = "4.15.1";
  const v21 = { parserVersion: "tokscale-4.21.0" };
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since) => ({
      sinceMs: since,
      generatedAt: new Date(clock).toISOString(),
      scanStartedAtMs: clock,
      events:
        version === "4.15.1"
          ? [
              ingestRow({ sessionId: "s1", dedupKey: "v1:s1:1", occurredAtMs: 1 }),
              ingestRow({ sessionId: "s1", dedupKey: "v1:s1:2", occurredAtMs: 2 }),
              ingestRow({ sessionId: "s2", dedupKey: "s2-kept", occurredAtMs: 3 }),
              ingestRow({ sessionId: "s2", dedupKey: "v1:s2:4", occurredAtMs: 4 }),
              ingestRow({ sessionId: "s3", dedupKey: "v1:s3:5", occurredAtMs: 5 }),
              ingestRow({ sessionId: "s3", dedupKey: "v1:s3:6", occurredAtMs: 6 }),
            ]
          : [
              // s1: one message re-keyed, its equal-token sibling compacted away.
              ingestRow({ sessionId: "s1", dedupKey: "pi:response:r1", occurredAtMs: 1, ...v21 }),
              // s2: an unchanged key (updated in place) and a compacted sibling.
              ingestRow({ sessionId: "s2", dedupKey: "s2-kept", occurredAtMs: 3, ...v21 }),
              // s3: the reverse of s1, the earlier sibling compacted and the later re-keyed.
              ingestRow({ sessionId: "s3", dedupKey: "pi:response:r6", occurredAtMs: 6, ...v21 }),
            ],
    }),
  };
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    version = "4.21.0";
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    const rows = (await fx.db.getAllAsync<{ s: string; at: number; v: string }>(
      "select session_id as s, occurred_at_ms as at, parser_version as v from usage_events order by s, at",
    )).map((row) => `${row.s}:${row.at}@${row.v.slice("tokscale-".length)}`);
    // One replacement retires exactly one equal-token old row; an in-place
    // update is no replacement, so the compacted s2 message keeps its history.
    // The same-instant sibling is the one retired, whichever order they arrived in.
    expect(rows).toEqual([
      "s1:1@4.21.0", "s1:2@4.15.1",
      "s2:3@4.21.0", "s2:4@4.15.1",
      "s3:5@4.15.1", "s3:6@4.21.0",
    ]);
    expect(await fx.db.getFirstAsync("select count(*) as n from reconcile_new_events")).toEqual({ n: 0 });
  } finally {
    fx.native.close();
  }
});

test("a reconciliation that finishes after a re-registration keeps the newer pin pending", async () => {
  const fx = mirrorFixture();
  let clock = Date.parse("2026-10-01T00:00:00Z");
  const sinces: string[] = [];
  let reRegister: (() => Promise<unknown>) | null = null;
  const endpoint = (version: string): LiveApi => ({
    ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
    quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
    events: async (since) => {
      sinces.push(`${version}:${since}`);
      // The phone re-registers the upgraded endpoint while this scan is in flight.
      const pending = reRegister;
      reRegister = null;
      if (pending) await pending();
      return {
        sinceMs: since,
        generatedAt: new Date(clock).toISOString(),
        scanStartedAtMs: clock,
        events: [
          version === "4.15.1"
            ? ingestRow({ dedupKey: "v1:pi:s1:2", occurredAtMs: 2 })
            : ingestRow({ dedupKey: "pi:response:r2", occurredAtMs: 2, parserVersion: "tokscale-4.21.0" }),
        ],
      };
    },
  });
  const apiFor = (url: string) => endpoint(url === "http://win.next" ? "4.21.0" : "4.15.1");
  try {
    await addDirectMachine(fx.db, "http://win", { apiFor, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
    clock += 60_000;
    reRegister = () => addDirectMachine(fx.db, "http://win.next", { apiFor, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor, now: () => clock, full: true });
    expect(
      await fx.db.getFirstAsync("select value from kv where key = 'direct_reparse_direct-win'"),
    ).toEqual({ value: "4.21.0" });

    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor, now: () => clock });
    expect(sinces).toEqual(["4.15.1:0", "4.15.1:0", "4.21.0:0"]);
    expect(await fx.db.getAllAsync("select parser_version from usage_events")).toEqual([
      { parser_version: "tokscale-4.21.0" },
    ]);
  } finally {
    fx.native.close();
  }
});

describe("a reconciliation restarted after an expired cursor", () => {
  // Session x spans pages: its newest row reached the phone from the expired
  // snapshot, its older old-parser row did not, and the replacement snapshot no
  // longer has x at all (source pruned in between). Only y is superseded.
  async function run(replacement: MachineEventInput[]) {
    const fx = mirrorFixture();
    const env = directEnvId("win");
    let clock = Date.parse("2026-10-01T00:00:00Z");
    let version = "4.15.1";
    let expired = false;
    const sinces: (number | null)[] = [];
    const v21 = { parserVersion: "tokscale-4.21.0" };
    const api: LiveApi = {
      ping: async () => ping({ serverNowMs: clock, tokscaleVersion: version }),
      quotas: async () => ({ generatedAt: new Date(clock).toISOString(), quotas: [] }),
      events: async (since, _signal, request) => {
        if (!request?.cursor) sinces.push(since);
        const page = (events: MachineEventInput[], snapshotId: string, nextCursor: string | null) => ({
          sinceMs: since,
          generatedAt: new Date(clock).toISOString(),
          scanStartedAtMs: clock,
          snapshotId,
          events,
          nextCursor,
        });
        if (version === "4.15.1")
          return page([
            ingestRow({ sessionId: "x", dedupKey: "x-new", occurredAtMs: 30 }),
            ingestRow({ sessionId: "x", dedupKey: "v1:x:10", occurredAtMs: 10 }),
            ingestRow({ sessionId: "y", dedupKey: "v1:y:20", occurredAtMs: 20 }),
          ], "old", null);
        if (request?.cursor === "a2") throw new LiveError("expired", 410);
        if (!expired) {
          expired = true;
          return page([ingestRow({ sessionId: "x", dedupKey: "x-new", occurredAtMs: 30, ...v21 })], "a", "a2");
        }
        return page(replacement.map((row) => ({ ...row, ...v21 })), "b", null);
      },
    };
    await addDirectMachine(fx.db, "http://win", { apiFor: () => api, now: () => clock });
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    version = "4.21.0";
    clock += 60_000;
    await pullDirectFromMachines(fx.db, { apiFor: () => api, now: () => clock });
    const rows = (await fx.db.getAllAsync<{ dedup: string; v: string }>(
      "select session_id || ':' || occurred_at_ms as dedup, parser_version as v from usage_events order by session_id, occurred_at_ms",
    )).map((row) => `${row.dedup}@${row.v.slice("tokscale-".length)}`);
    const pending = await fx.db.getFirstAsync("select value from kv where key = ?", [`direct_reparse_${env}`]);
    const tracked = await fx.db.getFirstAsync("select count(*) as n from reconcile_sessions");
    fx.native.close();
    return { rows, pending, tracked, sinces };
  }

  test("a nonempty replacement retires only sessions it reported", async () => {
    const result = await run([ingestRow({ sessionId: "y", dedupKey: "pi:response:y", occurredAtMs: 20 })]);
    expect(result.rows).toEqual(["x:10@4.15.1", "x:30@4.21.0", "y:20@4.21.0"]);
    expect(result.pending).toBeNull();
    expect(result.tracked).toEqual({ n: 0 });
  });

  test("an empty replacement deletes nothing and keeps the reparse pending", async () => {
    const result = await run([]);
    expect(result.rows).toEqual(["x:10@4.15.1", "x:30@4.21.0", "y:20@4.15.1"]);
    expect(result.pending).toEqual({ value: "4.21.0" });
    // First pull, the reconciliation, and its restart all start from full history.
    expect(result.sinces).toEqual([0, 0, 0]);
  });
});

test("continuation passes resume pending machines only and reuse their quota and health results", async () => {
  const fx = mirrorFixture();
  const now = Date.now();
  const calls = { quotas: 0, metrics: 0, eventsA: 0, eventsB: 0 };
  const apiFor = (endpoint: string): LiveApi => {
    const slug = endpoint === "http://a" ? "a" : "b";
    return {
      ping: async () => ping({ slug, displayName: slug }),
      quotas: async () => {
        calls.quotas++;
        return { generatedAt: new Date(now).toISOString(), quotas: [{
          provider: "codex", accountKey: "acct", accountLabel: null, plan: null, metric: "5h",
          usedPercent: 10, remainingPercent: 90, remainingLabel: null, resetsAt: null,
          creditStatus: null, spendControl: null, status: "ok", error: null, sourceOffsetMinutes: null,
        }] };
      },
      metrics: async () => {
        calls.metrics++;
        return { generatedAt: new Date(now).toISOString(), metrics: [] };
      },
      events: async (since, signal, request) => {
        if (slug === "a") calls.eventsA++;
        else calls.eventsB++;
        const more = slug === "a" && !request?.cursor;
        return {
          slug,
          sinceMs: since,
          generatedAt: new Date(now).toISOString(),
          scanStartedAtMs: now,
          snapshotId: `${slug}-snapshot`,
          events: [ingestRow({ dedupKey: `${slug}-${request?.cursor ?? "first"}` })],
          nextCursor: more ? "next" : null,
        };
      },
    };
  };
  await addDirectMachine(fx.db, "http://a", { apiFor });
  await addDirectMachine(fx.db, "http://b", { apiFor });
  const first = await pullDirectFromMachines(fx.db, { apiFor, maxPages: 1 });
  expect(first.find((s) => s.slug === "a")!.hasMore).toBe(true);
  expect(calls).toEqual({ quotas: 2, metrics: 2, eventsA: 1, eventsB: 1 });
  const resumed = await pullDirectFromMachines(fx.db, { apiFor, maxPages: 1, continuation: true });
  expect(resumed.map((s) => s.slug)).toEqual(["a"]);
  expect(resumed[0]).toMatchObject({ hasMore: false, pulledQuotas: 1, quotaError: null });
  expect(calls).toEqual({ quotas: 2, metrics: 2, eventsA: 2, eventsB: 1 });
  expect(await pullDirectFromMachines(fx.db, { apiFor, continuation: true })).toEqual([]);
  fx.native.close();
});

test("a regular refresh queued behind a continuation still refreshes quotas", async () => {
  const fx = mirrorFixture();
  let quotaCalls = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let resumed = false;
  const api: LiveApi = {
    ping: async () => ping(),
    quotas: async () => {
      quotaCalls++;
      return { generatedAt: new Date().toISOString(), quotas: [] };
    },
    events: async (since, signal, request) => {
      if (request?.cursor && !resumed) {
        resumed = true;
        await blocked;
      }
      return {
        sinceMs: since,
        generatedAt: new Date().toISOString(),
        scanStartedAtMs: 1,
        snapshotId: "snapshot",
        events: [ingestRow({ dedupKey: request?.cursor ?? "first" })],
        nextCursor: request?.cursor ? null : "next",
      };
    },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  await pullDirectFromMachines(fx.db, { apiFor: () => api, maxPages: 1 });
  expect(quotaCalls).toBe(1);
  const continuation = pullDirectFromMachines(fx.db, { apiFor: () => api, continuation: true });
  const refresh = pullDirectFromMachines(fx.db, { apiFor: () => api });
  expect(refresh).not.toBe(continuation);
  release();
  await Promise.all([continuation, refresh]);
  expect(quotaCalls).toBe(2);
  fx.native.close();
});

test("health refreshes request only samples from the newest stored capture onward", async () => {
  const fx = mirrorFixture();
  const now = Date.parse("2026-10-01T12:00:00Z");
  let serverNowMs = now;
  const seen: number[] = [];
  const sample = (capturedAtMs: number) => ({ capturedAtMs, cpuLoadPct: 5, cpuTempC: null,
    ramUsedPct: 40, ramTempC: null, gpuUtilPct: null, gpuTempC: null });
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs }),
    quotas: async () => ({ generatedAt: new Date(now).toISOString(), quotas: [] }),
    events: async () => ({ sinceMs: 0, generatedAt: new Date(now).toISOString(), events: [] }),
    metrics: async (since) => {
      seen.push(since);
      return { generatedAt: new Date(now).toISOString(), metrics: [sample(now - 60_000), sample(now - 30_000)] };
    },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const options = { apiFor: () => api, now: () => now };
  await pullDirectFromMachines(fx.db, options);
  await pullDirectFromMachines(fx.db, options);
  serverNowMs = now - 3_600_000;
  await pullDirectFromMachines(fx.db, options);
  expect(seen).toEqual([now - 86_400_000, now - 30_000, now - 86_400_000]);
  fx.native.close();
});

test("a machine name or tailnet address is enough to add a machine", async () => {
  const { normalizeMachineUrl } = await import("../src/lib/direct");
  expect(normalizeMachineUrl(" cachyos ")).toBe("http://cachyos:8787");
  expect(normalizeMachineUrl("100.101.102.103")).toBe("http://100.101.102.103:8787");
  expect(normalizeMachineUrl("cachyos.tail1234.ts.net")).toBe("http://cachyos.tail1234.ts.net:8787");
  expect(normalizeMachineUrl("cachyos:9000")).toBe("http://cachyos:9000");
  expect(normalizeMachineUrl("[fd7a:115c:a1e0::1]")).toBe("http://[fd7a:115c:a1e0::1]:8787");
  // Anything typed as a URL is used as written.
  expect(normalizeMachineUrl("http://cachyos/")).toBe("http://cachyos");
  expect(normalizeMachineUrl("https://cachyos.tail1234.ts.net")).toBe("https://cachyos.tail1234.ts.net");
  expect(normalizeMachineUrl("http://100.101.102.103:8787/")).toBe("http://100.101.102.103:8787");
  expect(() => normalizeMachineUrl("ftp://cachyos")).toThrow("http:// or https://");
  expect(() => normalizeMachineUrl("  ")).toThrow("name or address");
  expect(() => normalizeMachineUrl("two words")).toThrow("not a machine name");

  const fx = mirrorFixture();
  const seen: string[] = [];
  await addDirectMachine(fx.db, "win", {
    apiFor: (endpoint) => {
      seen.push(endpoint);
      return { ping: async () => ping(), events: async () => ({ sinceMs: 0, generatedAt: "2026-09-30T10:00:00Z", events: [] }), quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }) };
    },
  });
  expect(seen).toEqual(["http://win:8787"]);
  expect(await fx.db.getFirstAsync("select base_url from direct_machines")).toEqual({ base_url: "http://win:8787" });
});

test("reconciling a page asks which rows exist a few times, not once per insert batch", async () => {
  const fx = mirrorFixture();
  const events = Array.from({ length: 1000 }, (_, i) => ingestRow({ dedupKey: `k${i}`, occurredAtMs: 1_700_000_000_000 + i }));
  const api: LiveApi = {
    ping: async () => ping(),
    events: async () => ({ sinceMs: 0, generatedAt: "2026-09-30T10:00:00Z", scanStartedAtMs: 1, events }),
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const lookups: number[] = [];
  const getAll = fx.db.getAllAsync.bind(fx.db);
  (fx.db as unknown as { getAllAsync: unknown }).getAllAsync = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("select event_id from usage_events where event_id in")) lookups.push(params.length);
    return (getAll as (sql: string, params: unknown[]) => Promise<unknown[]>)(sql, params);
  };
  expect((await pullDirectFromMachines(fx.db, { apiFor: () => api }))[0]!.pulledEvents).toBe(1000);
  expect(lookups).toEqual([500, 500]);
  expect(await fx.db.getFirstAsync("select count(*) as n from usage_events")).toEqual({ n: 1000 });
});

test("a cached quota answer is followed by one later request for the fresh reading", async () => {
  const fx = mirrorFixture();
  const serverNow = Date.parse("2026-09-30T10:05:00Z");
  const q = {
    provider: "claude", accountKey: "acc", accountLabel: null, plan: null, metric: "5h",
    usedPercent: 40, remainingPercent: 60, remainingLabel: null, resetsAt: null,
    creditStatus: null, spendControl: null, sourceOffsetMinutes: null, status: "ok" as const, error: null,
  };
  let calls = 0;
  const api: LiveApi = {
    ping: async () => ping({ serverNowMs: serverNow }),
    events: async () => ({ sinceMs: 0, generatedAt: "2026-09-30T10:05:00Z", events: [] }),
    // First answer is the reporter's four-minute-old reading; it refreshes behind it.
    quotas: async () =>
      ++calls === 1
        ? { generatedAt: "2026-09-30T10:01:00Z", quotas: [q] }
        : { generatedAt: "2026-09-30T10:05:02Z", quotas: [{ ...q, usedPercent: 75 }] },
  };
  await addDirectMachine(fx.db, "http://win", { apiFor: () => api });
  const used = () => fx.db.getFirstAsync("select used_percent from quota_snapshots");
  const [status] = await pullDirectFromMachines(fx.db, { apiFor: () => api, quotaFollowUpMs: 5 });
  // The pass itself does not wait for the second reading.
  expect(status!.pulledQuotas).toBe(1);
  expect(calls).toBe(1);
  expect(await used()).toEqual({ used_percent: 40 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(calls).toBe(2);
  expect(await used()).toEqual({ used_percent: 75 });
  // A fresh answer needs no second request, and without the option none is made.
  await pullDirectFromMachines(fx.db, { apiFor: () => api, quotaFollowUpMs: 5 });
  await pullDirectFromMachines(fx.db, { apiFor: () => ({ ...api, quotas: async () => { calls++; return { generatedAt: "2026-09-30T10:01:00Z", quotas: [q] }; } }) });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(calls).toBe(4);
});

test("coalesce runs the first request at once and folds a burst into one trailing run", async () => {
  const { coalesce } = await import("../src/lib/sync-state");
  let runs = 0;
  const limited = coalesce(() => runs++, 20);
  limited.request();
  expect(runs).toBe(1);
  for (let i = 0; i < 10; i++) limited.request();
  expect(runs).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 35));
  expect(runs).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 35));
  expect(runs).toBe(2);
  limited.request();
  expect(runs).toBe(3);
  limited.request();
  limited.cancel();
  await new Promise((resolve) => setTimeout(resolve, 35));
  expect(runs).toBe(3);
});

test("registered machines reveal the unregistered reporters on the tailnet", async () => {
  const { discoverPeerMachines } = await import("../src/lib/direct");
  const fx = mirrorFixture();
  const base = (slug: string): LiveApi => ({
    ping: async () => ping({ slug, displayName: slug.toUpperCase() }),
    events: async () => ({ sinceMs: 0, generatedAt: "2026-09-30T10:00:00Z", events: [] }),
    quotas: async () => ({ generatedAt: "2026-09-30T10:00:00Z", quotas: [] }),
  });
  const peer = (slug: string) => ({ url: `http://100.64.0.${slug.length}:8787`, slug, displayName: slug.toUpperCase(), osKind: "linux" as const });
  const apis: Record<string, LiveApi> = {
    // Sees both itself-registered sibling and two new machines.
    "http://a": { ...base("a"), peers: async () => ({ peers: [peer("b"), peer("ccc"), peer("dddd")] }) },
    // Older reporter: no endpoint.
    "http://b": base("b"),
  };
  expect(await discoverPeerMachines(fx.db, { apiFor: (endpoint) => apis[endpoint]! })).toEqual([]);
  await addDirectMachine(fx.db, "http://a", { apiFor: (endpoint) => apis[endpoint]! });
  await addDirectMachine(fx.db, "http://b", { apiFor: (endpoint) => apis[endpoint]! });
  expect(await discoverPeerMachines(fx.db, { apiFor: (endpoint) => apis[endpoint]! })).toEqual([peer("ccc"), peer("dddd")]);
  // An unreachable machine or a malformed list contributes nothing.
  apis["http://a"] = { ...base("a"), peers: async () => { throw new Error("offline"); } };
  expect(await discoverPeerMachines(fx.db, { apiFor: (endpoint) => apis[endpoint]! })).toEqual([]);
  apis["http://a"] = { ...base("a"), peers: async () => ({ peers: [{ ...peer("ccc"), url: "http://evil.example/x" }] }) };
  expect(await discoverPeerMachines(fx.db, { apiFor: (endpoint) => apis[endpoint]! })).toEqual([]);
});

describe("first pull after the phone wakes", () => {
  /** Unreachable for the first `misses` pings, as a tailnet path coming up is. */
  function waking(misses: number) {
    const entry: FakeEntry = { seenSince: [], seenPingSignal: null };
    let pings = 0;
    const base = directApiFor({ "http://win:8787": entry })("http://win:8787");
    const api: LiveApi = {
      ...base,
      ping: async (signal) => {
        if (++pings <= misses) throw new LiveUnreachableError("http://win:8787/ping: timed out after 2500ms");
        return base.ping(signal);
      },
    };
    return { api, pings: () => pings };
  }
  const fast = { pingRetryDelayMs: 1, pingRetryWindowMs: 60 };

  test("a machine that answered last time is pinged again until it answers", async () => {
    const fx = mirrorFixture();
    const machine = waking(0);
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: () => machine.api });
    // Fails at once four times (VPN not up, then a proxy's 502), then answers.
    const wake = waking(4);
    const [status] = await pullDirectFromMachines(fx.db, { apiFor: () => wake.api, ...fast });
    expect(status!.state).toBe("live");
    expect(wake.pings()).toBe(5);
  });

  test("a machine already marked unreachable settles on its first miss", async () => {
    const fx = mirrorFixture();
    const machine = waking(0);
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: () => machine.api });
    const down = waking(Infinity);
    // The first miss keeps pinging until the window closes...
    expect((await pullDirectFromMachines(fx.db, { apiFor: () => down.api, ...fast }))[0]!.state).toBe("offline");
    const firstPass = down.pings();
    expect(firstPass).toBeGreaterThan(2);
    // ...but once marked unreachable, the next pass settles on one ping.
    expect((await pullDirectFromMachines(fx.db, { apiFor: () => down.api, ...fast }))[0]!.state).toBe("offline");
    expect(down.pings()).toBe(firstPass + 1);
  });

  test("a quota error on the last pass does not count as unreachable", async () => {
    const fx = mirrorFixture();
    const machine = waking(0);
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: () => machine.api });
    // The machine answers, but its quota check fails (no quotas configured).
    const [first] = await pullDirectFromMachines(fx.db, { apiFor: () => machine.api, ...fast });
    expect(first!.state).toBe("live");
    expect(first!.quotaError).not.toBeNull();
    expect((await listDirectMachines(fx.db))[0]!.lastError).not.toBeNull();
    const wake = waking(2);
    expect((await pullDirectFromMachines(fx.db, { apiFor: () => wake.api, ...fast }))[0]!.state).toBe("live");
    expect(wake.pings()).toBe(3);
  });

  test("a first ping that hangs until its timeout is retried", async () => {
    const fx = mirrorFixture();
    const machine = waking(0);
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: () => machine.api });
    let pings = 0;
    const hanging: LiveApi = {
      ...machine.api,
      ping: (signal) => {
        if (++pings > 1) return machine.api.ping(signal);
        // The tailnet path is not up yet: the request never answers.
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(new LiveUnreachableError("timed out")), { once: true }),
        );
      },
    };
    const [status] = await pullDirectFromMachines(fx.db, { apiFor: () => hanging, pingTimeoutMs: 20, ...fast });
    expect(status!.state).toBe("live");
    expect(pings).toBe(2);
  });

  test("a malformed answer is not retried", async () => {
    const fx = mirrorFixture();
    const machine = waking(0);
    await addDirectMachine(fx.db, "http://win:8787", { apiFor: () => machine.api });
    let pings = 0;
    const broken: LiveApi = {
      ...machine.api,
      ping: async () => {
        pings += 1;
        throw new LiveError("http://win:8787/ping: response was not valid JSON");
      },
    };
    expect((await pullDirectFromMachines(fx.db, { apiFor: () => broken, ...fast }))[0]!.state).toBe("error");
    expect(pings).toBe(1);
  });
});
