import { describe, expect, test } from "bun:test";
import type { BurnConfig } from "../src/config.js";
import { createLiveFetch, type LiveDeps } from "../src/serve.js";
import { PowerModeController } from "../src/power-mode.js";
import { parsePowerModeState } from "@burn/sync-api";

const CONFIG: BurnConfig = {
  environmentSlug: "lenovo-windows",
  environmentName: "Lenovo Windows",
  hostGroup: null,
  osKind: "windows",
  reportingTimezone: "Asia/Kolkata",
  tokscalePin: "4.15.1",
};

// Exporter wire shape (EventExportRow): snake_case, numeric cost, tokens object.
const EXPORTER_ROW_WITH_KEY = {
  client: "codex",
  provider_id: "openai",
  model_id: "gpt-5.2",
  session_id: "sess-1",
  session_title: null,
  workspace_key: null,
  workspace_label: null,
  agent: null,
  timestamp: 1725599000000,
  date: "2024-09-06",
  tokens: {
    input: 100,
    output: 10,
    cache_read: 5,
    cache_write: 0,
    reasoning: 0,
  },
  cost: 0.000123,
  cost_source: "provider_reported",
  duration_ms: 900,
  message_count: 1,
  is_turn_start: true,
  dedup_key: "v1:codex:sess-1:1725599000000:1",
};
const EXPORTER_ROW_WITHOUT_KEY = {
  ...EXPORTER_ROW_WITH_KEY,
  session_id: "sess-2",
  timestamp: 1725599500000,
  cost: 0,
  cost_source: "unknown",
  is_turn_start: false,
  dedup_key: null,
};

function deps(overrides: Partial<LiveDeps> = {}): LiveDeps {
  return {
    config: CONFIG,
    now: () => Date.parse("2026-09-07T10:05:00.000Z"),
    exporterCheck: async () => "4.15.1",
    exporterScan: async () =>
      `${JSON.stringify(EXPORTER_ROW_WITH_KEY)}\n${JSON.stringify(EXPORTER_ROW_WITHOUT_KEY)}\n`,
    usage: async () => [
      {
        provider: "codex",
        account: { id: "acc-1", label: "Personal", is_active: true },
        plan: "chatgpt_plus",
        metrics: [
          {
            label: "5h",
            used_percent: 12,
            remaining_percent: 88,
            remaining_label: "3h left",
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("live server", () => {
  test("/ping advertises identity, contract version, and full history availability", async () => {
    const res = await createLiveFetch(deps())(
      new Request("http://machine/ping"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.protocol).toBe(1);
    expect(body.slug).toBe("lenovo-windows");
    expect(body.displayName).toBe("Lenovo Windows");
    expect(body.osKind).toBe("windows");
    expect(body.reportingTimezone).toBe("Asia/Kolkata");
    expect(body.exportSchema).toBe(1);
    // Phones reconcile full history when this changes (parser re-keys rows).
    expect(body.tokscaleVersion).toBe("4.15.1");
    expect(body.sinceMs).toBe(0);
    expect(body.serverNowMs).toBe(Date.parse("2026-09-07T10:05:00.000Z"));
  });

  test("/live/events serves ingest-shaped rows with stable machine identities", async () => {
    const res = await createLiveFetch(deps())(
      new Request("http://machine/live/events"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sinceMs: number;
      events: Record<string, unknown>[];
    };
    expect(body.sinceMs).toBe(0);
    expect(body.events).toHaveLength(2);
    const [first, second] = body.events;
    // Decimal-string cost (D8), pinned parser version, identity fields.
    expect(first!.cost).toBe("0.000123");
    expect(first!.dedupKey).toBe("v1:codex:sess-1:1725599000000:1");
    expect(first!.parserVersion).toBe("tokscale-4.15.1");
    expect(first!.client).toBe("codex");
    expect(first!.inputTokens).toBe(100);
    // Missing dedup_key got the deterministic D2 fallback.
    expect(second!.dedupKey).toBe(`v1:codex:sess-2:1725599500000:1`);
    expect(second!.cost).toBe("0.000000");
    expect(second!.costSource).toBe("unknown");
    expect(second!.costIsComplete).toBe(false);
  });

  test("/live/events shares an in-flight scan and reuses its successful snapshot", async () => {
    let release!: () => void;
    const gate = new Promise<string>((resolve) => {
      release = () => resolve(`${JSON.stringify(EXPORTER_ROW_WITH_KEY)}\n`);
    });
    const fetcher = createLiveFetch(deps({ exporterScan: () => gate }));
    const first = fetcher(new Request("http://machine/live/events"));
    const second = fetcher(new Request("http://machine/live/events"));
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const after = await fetcher(new Request("http://machine/live/events"));
    expect(after.status).toBe(200);
  });

  test("/live/events reports a missing exporter as 503, a pin mismatch as 500", async () => {
    const missing = await createLiveFetch(
      deps({ exporterCheck: async () => null }),
    )(new Request("http://machine/live/events"));
    expect(missing.status).toBe(503);
    const mismatched = await createLiveFetch(
      deps({ exporterCheck: async () => "0.0.1" }),
    )(new Request("http://machine/live/events"));
    expect(mismatched.status).toBe(500);
    expect(((await mismatched.json()) as { error: string }).error).toContain(
      "pin",
    );
  });

  test("/live/events fails loudly on schema drift (D2), never serves unvalidated rows", async () => {
    const res = await createLiveFetch(
      deps({ exporterScan: async () => '{"client": "x"}\n' }),
    )(new Request("http://machine/live/events"));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("schema drift");
  });

  test("/live/events honors a ?since= cursor (direct mode) independently per phone", async () => {
    let scanned: number | null = null;
    const res = await createLiveFetch(
      deps({
        exporterScan: async (sinceMs) => {
          scanned = sinceMs;
          return `${JSON.stringify(EXPORTER_ROW_WITH_KEY)}\n`;
        },
      }),
    )(new Request("http://machine/live/events?since=1725590000000"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sinceMs: number };
    expect(body.sinceMs).toBe(1725590000000);
    expect(scanned!).toBe(0);
    // Invalid cursors fail explicitly instead of unexpectedly widening the pull.
    const fallback = await createLiveFetch(
      deps({
        exporterScan: async (sinceMs) => {
          scanned = sinceMs;
          return `${JSON.stringify(EXPORTER_ROW_WITH_KEY)}\n`;
        },
      }),
    )(new Request("http://machine/live/events?since=potato"));
    expect(fallback.status).toBe(400);
    expect(scanned!).toBe(0);
  });

  test("/live/quotas maps tokscale usage rows into ingest snapshots", async () => {
    const res = await createLiveFetch(deps())(
      new Request("http://machine/live/quotas"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { quotas: Record<string, unknown>[] };
    expect(body.quotas).toHaveLength(1);
    expect(body.quotas[0]).toMatchObject({
      provider: "codex",
      accountKey: "acc-1",
      accountLabel: "Personal",
      plan: "chatgpt_plus",
      metric: "5h",
      status: "ok",
    });
  });

  test("routing: unknown path 404, non-GET 405", async () => {
    const fetcher = createLiveFetch(deps());
    expect((await fetcher(new Request("http://machine/nope"))).status).toBe(
      404,
    );
    expect(
      (await fetcher(new Request("http://machine/ping", { method: "POST" })))
        .status,
    ).toBe(405);
  });
});

test("snapshot pages, cache TTL, conditional GETs and quota TTL work over real HTTP", async () => {
  const { startLiveServer } = await import("../src/serve");
  const { httpLiveApiFor } = await import("@burn/sync-api");
  let clock = Date.now();
  let scans = 0;
  let checks = 0;
  let quotaCalls = 0;
  const rows = Array.from({ length: 2501 }, (_, i) => ({
    ...EXPORTER_ROW_WITH_KEY,
    timestamp: EXPORTER_ROW_WITH_KEY.timestamp + i,
    dedup_key: `row-${i}`,
    session_title: "Project · résumé 🔥 ".repeat(8),
  }));
  const server = await startLiveServer(CONFIG, {
    bind: "127.0.0.1",
    port: 0,
    deps: deps({
      now: () => clock,
      exporterCheck: async () => {
        checks++;
        return CONFIG.tokscalePin;
      },
      exporterScan: async () => {
        scans++;
        return rows.map((r) => JSON.stringify(r)).join("\n");
      },
      usage: async () => {
        quotaCalls++;
        return [];
      },
    }),
  });
  try {
    const api = httpLiveApiFor(server.url);
    const [first, twin] = await Promise.all([
      api.events(0, undefined, { limit: 1000 }),
      api.events(0, undefined, { limit: 1000 }),
    ]);
    expect(first.events.length).toBe(1000);
    expect(twin.snapshotId).toBe(first.snapshotId);
    expect(scans).toBe(1);
    expect(checks).toBe(1);
    const second = await api.events(0, undefined, {
      limit: 1000,
      cursor: first.nextCursor!,
    });
    const third = await api.events(0, undefined, {
      limit: 1000,
      cursor: second.nextCursor!,
    });
    expect(third.events.length).toBe(501);
    expect(third.nextCursor).toBeNull();
    expect(
      new Set(
        [...first.events, ...second.events, ...third.events].map(
          (e) => e.dedupKey,
        ),
      ).size,
    ).toBe(2501);
    expect(
      (
        await api.events(0, undefined, {
          limit: 1000,
          knownHash: first.contentHash!,
        })
      ).notModified,
    ).toBe(true);
    const compressed = await fetch(
      `${server.url}/live/events?since=0&limit=1000`,
      { headers: { "accept-encoding": "gzip" } },
    );
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    const plain = await fetch(`${server.url}/live/events?since=0&limit=1000`, {
      headers: { "accept-encoding": "gzip;q=0" },
    });
    expect(plain.headers.get("content-encoding")).toBeNull();
    await Promise.all([api.quotas(), api.quotas()]);
    expect(quotaCalls).toBe(1);
    clock += 31_000;
    await api.events(0, undefined, { limit: 1000 });
    expect(scans).toBe(2);
    expect(checks).toBe(1);
    await api.quotas();
    expect(quotaCalls).toBe(1);
    clock += 15_000;
    await api.quotas();
    expect(quotaCalls).toBe(2);
    clock += 301_000;
    await expect(
      api.events(0, undefined, { limit: 1000, cursor: second.nextCursor! }),
    ).rejects.toMatchObject({ status: 410 });
    await api.events(0, undefined, { limit: 1000 });
    expect(checks).toBe(2);
  } finally {
    server.stop();
  }
});

test("newest-first pages cover the window once and their cursors keep that order", async () => {
  const { startLiveServer } = await import("../src/serve");
  const { httpLiveApiFor } = await import("@burn/sync-api");
  const rows = Array.from({ length: 2501 }, (_, i) => ({
    ...EXPORTER_ROW_WITH_KEY,
    timestamp: EXPORTER_ROW_WITH_KEY.timestamp + i,
    dedup_key: `row-${i}`,
  }));
  const server = await startLiveServer(CONFIG, {
    bind: "127.0.0.1",
    port: 0,
    deps: deps({
      now: Date.now,
      exporterScan: async () => rows.map((r) => JSON.stringify(r)).join("\n"),
    }),
  });
  try {
    const api = httpLiveApiFor(server.url);
    const first = await api.events(0, undefined, { limit: 1000, order: "desc" });
    expect(first.events[0]!.dedupKey).toBe("row-2500");
    expect(first.events[999]!.dedupKey).toBe("row-1501");
    expect(first.nextCursor).toEndWith(":desc");
    // The cursor, not a conflicting order parameter, decides continuation.
    const second = (await (
      await fetch(
        `${server.url}/live/events?since=0&limit=1000&order=asc&cursor=${first.nextCursor}`,
      )
    ).json()) as { events: { dedupKey: string }[]; nextCursor: string };
    expect(second.events[0]!.dedupKey).toBe("row-1500");
    const third = await api.events(0, undefined, {
      limit: 1000,
      cursor: second.nextCursor,
    });
    expect(third.events.map((e) => e.dedupKey).at(-1)).toBe("row-0");
    expect(third.nextCursor).toBeNull();
    expect(
      new Set(
        [...first.events, ...second.events, ...third.events].map((e) => e.dedupKey),
      ).size,
    ).toBe(2501);
    const tail = await api.events(rows[2000]!.timestamp, undefined, {
      limit: 1000,
      order: "desc",
    });
    expect(tail.events.map((e) => e.dedupKey)).toEqual(
      rows.slice(2000).reverse().map((r) => r.dedup_key),
    );
    expect(tail.nextCursor).toBeNull();
    expect(
      (await fetch(`${server.url}/live/events?since=0&limit=10&order=newest`)).status,
    ).toBe(400);
  } finally {
    server.stop();
  }
});

test("a cold scan longer than Bun's default idle deadline reaches the HTTP client", async () => {
  const { startLiveServer } = await import("../src/serve");
  const { httpLiveApiFor } = await import("@burn/sync-api");
  const server = await startLiveServer(CONFIG, {
    bind: "127.0.0.1",
    port: 0,
    deps: deps({
      now: Date.now,
      exporterScan: async () => {
        await new Promise((resolve) => setTimeout(resolve, 12_000));
        return JSON.stringify(EXPORTER_ROW_WITH_KEY);
      },
    }),
  });
  try {
    expect(
      (await httpLiveApiFor(server.url).events(0, undefined, { limit: 1000 }))
        .events.length,
    ).toBe(1);
  } finally {
    server.stop();
  }
}, 20_000);

test("encoded page cache bypasses repeated row serialization and preserves negotiated encoding", async () => {
  const { spyOn } = await import("bun:test");
  const handler = createLiveFetch(
    deps({
      exporterScan: async () =>
        Array.from({ length: 1000 }, (_, i) =>
          JSON.stringify({
            ...EXPORTER_ROW_WITH_KEY,
            dedup_key: `cached-${i}`,
          }),
        ).join("\n"),
    }),
  );
  const request = (encoding: string) =>
    new Request("http://machine/live/events?since=0&limit=1000", {
      headers: { "accept-encoding": encoding },
    });
  await (await handler(request("identity"))).text();
  const spy = spyOn(JSON, "stringify");
  try {
    const cached = await handler(request("gzip"));
    expect(spy).not.toHaveBeenCalled();
    expect(cached.headers.get("content-encoding")).toBe("gzip");
    const plain = await handler(request("gzip;q=0"));
    expect(plain.headers.get("content-encoding")).toBeNull();
  } finally {
    spy.mockRestore();
  }
});

test("health serves source samples even when usage scanning fails; WSL does not invent physical vitals", async () => {
  const { SystemMetricHistory } = await import("../src/system-metrics");
  const { parseLiveMetricsPage } = await import("@burn/sync-api");
  const sample = { capturedAtMs: 1000, cpuLoadPct: 1, cpuTempC: null, ramUsedPct: 50,
    ramTempC: null, gpuUtilPct: null, gpuTempC: null };
  let calls = 0;
  const metrics = new SystemMetricHistory(async () => { calls++; return sample; }, () => 1000);
  const fetch = createLiveFetch(deps({ metrics, exporterScan: async () => { throw new Error("scan failed"); } }));
  const page = parseLiveMetricsPage(await (await fetch(new Request("http://machine/live/metrics?since=0"))).json());
  expect(page.metrics).toEqual([sample]);
  expect((await fetch(new Request("http://machine/live/metrics?since=-1"))).status).toBe(400);
  const wsl = createLiveFetch(deps({ config: { ...CONFIG, osKind: "wsl" }, metrics }));
  expect(parseLiveMetricsPage(await (await wsl(new Request("http://machine/live/metrics"))).json()).metrics).toEqual([]);
  expect(calls).toBe(1);
});

test("source fingerprints retain main's warm cache across TTLs without changing pageable snapshots", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  let time = 1000;
  let scans = 0;
  let fingerprint = "same";
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    now: () => time, check: async () => CONFIG.tokscalePin,
    fingerprint: async () => fingerprint,
    scan: async () => { scans++; return JSON.stringify(EXPORTER_ROW_WITH_KEY); },
  });
  const original = await snapshots.get();
  time += 31_000;
  const [first, second] = await Promise.all([snapshots.get(), snapshots.get()]);
  expect(scans).toBe(1);
  expect(first).toBe(original);
  expect(second).toBe(original);
  expect(snapshots.pageSnapshot(original.id)).toBe(original);
  await snapshots.get(true);
  expect(scans).toBe(2);
  fingerprint = "changed";
  time += 31_000;
  await snapshots.get();
  expect(scans).toBe(3);
});

test("a provider changing sides rescans with unchanged sources and prices its rows unpriced", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  let time = 1000;
  let scans = 0;
  let local = false;
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    now: () => time, check: async () => CONFIG.tokscalePin,
    fingerprint: async () => "same",
    localProviders: () => ({ isLocal: () => local, signature: local ? "all" : "", decisions: [] }),
    scan: async () => { scans++; return JSON.stringify(EXPORTER_ROW_WITH_KEY); },
  });
  const before = await snapshots.get();
  time += 31_000;
  expect(await snapshots.get()).toBe(before);
  expect(scans).toBe(1);
  local = true;
  time += 31_000;
  const after = await snapshots.get();
  expect(scans).toBe(2);
  expect(after.contentHash).not.toBe(before.contentHash);
  expect(after.events[0]!.cost).toBe("0.000000");
});

test("a missing source fingerprint keeps scanning and a clock rollback renews scan boundaries", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  let time = 100_000;
  let scans = 0;
  let fingerprint: string | null = null;
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    now: () => time, check: async () => CONFIG.tokscalePin,
    fingerprint: async () => fingerprint,
    scan: async () => { scans++; return JSON.stringify(EXPORTER_ROW_WITH_KEY); },
  });
  await snapshots.get();
  time += 31_000;
  await snapshots.get();
  expect(scans).toBe(2);
  fingerprint = "stable";
  time += 31_000;
  await snapshots.get();
  time = 1000;
  const replay = await snapshots.get();
  expect(scans).toBe(4);
  expect(replay.startedAtMs).toBe(1000);
});

describe("power mode control (ADR 0004)", () => {
  function control(initial = "balanced") {
    let mode = initial;
    const sets: string[] = [];
    const powerMode = new PowerModeController({
      detect: async () => ({
        backend: "power-profiles-daemon",
        read: async () => ({ mode, modes: ["power-saver", "balanced", "performance"], degraded: null }),
        set: async (next: string) => {
          sets.push(next);
          mode = next;
        },
      }),
      fans: async () => [],
      sleep: async () => {},
    });
    return { powerMode, sets };
  }
  const enabled = { ...CONFIG, osKind: "linux" as const, controls: { powerMode: true } };
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request("http://machine/controls/power-mode", {
      method: "POST",
      headers: { "content-type": "application/json", "x-burn-control": "1", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("off by default: not advertised and every request is refused", async () => {
    const { powerMode, sets } = control();
    const fetcher = createLiveFetch(deps({ powerMode }));
    const ping = (await (await fetcher(new Request("http://machine/ping"))).json()) as { capabilities: string[] };
    expect(ping.capabilities).not.toContain("power-mode");
    expect((await fetcher(new Request("http://machine/controls/power-mode"))).status).toBe(404);
    expect((await fetcher(post({ mode: "performance" }))).status).toBe(404);
    expect(sets).toEqual([]);
  });

  test("enabled: advertised, readable and switchable", async () => {
    const { powerMode, sets } = control();
    const fetcher = createLiveFetch(deps({ config: enabled, powerMode }));
    const ping = (await (await fetcher(new Request("http://machine/ping"))).json()) as { capabilities: string[] };
    expect(ping.capabilities).toContain("power-mode");
    const read = parsePowerModeState(await (await fetcher(new Request("http://machine/controls/power-mode"))).json());
    expect(read.mode).toBe("balanced");
    const response = await fetcher(post({ mode: "performance" }));
    expect(response.status).toBe(200);
    expect(parsePowerModeState(await response.json()).mode).toBe("performance");
    expect(sets).toEqual(["performance"]);
  });

  test("browser-forgeable and malformed writes never reach the backend", async () => {
    const { powerMode, sets } = control();
    const fetcher = createLiveFetch(deps({ config: enabled, powerMode }));
    const cases: [Request, number][] = [
      [post({ mode: "performance" }, { origin: "http://evil.example" }), 403],
      [post({ mode: "performance" }, { "x-burn-control": "" }), 403],
      [post({ mode: "performance" }, { "content-type": "text/plain" }), 415],
      [post("{not json"), 400],
      [post({ mode: "performance", extra: 1 }), 400],
      [post({ mode: "Performance; reboot" }), 400],
      [post({ mode: "x".repeat(2_000) }), 413],
      [post({ mode: "max-power" }), 409],
      [new Request("http://machine/controls/power-mode", { method: "DELETE" }), 405],
    ];
    for (const [request, status] of cases) expect((await fetcher(request)).status).toBe(status);
    expect(sets).toEqual([]);
  });

  test("other endpoints stay read-only", async () => {
    const fetcher = createLiveFetch(deps({ config: enabled, powerMode: control().powerMode }));
    expect((await fetcher(new Request("http://machine/live/quotas", { method: "POST" }))).status).toBe(405);
  });
});

test("a warm store answers from the finished snapshot while the next scan runs", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  let time = 1000;
  let scans = 0;
  let release: (() => void) | null = null;
  let fail = false;
  const reported: string[] = [];
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    now: () => time, check: async () => CONFIG.tokscalePin,
    scan: async () => {
      const n = ++scans;
      if (n > 1) await new Promise<void>((resolve) => (release = resolve));
      if (fail) throw new Error("exporter crashed");
      return JSON.stringify({ ...EXPORTER_ROW_WITH_KEY, dedup_key: `k${n}` });
    },
  });
  const stop = snapshots.keepWarm(1_000_000, (message) => reported.push(message));
  // The daemon scans at startup, before any phone asks.
  const first = await snapshots.get();
  expect(scans).toBe(1);
  expect(snapshots.peek()).toBe(first);

  // Past the TTL a request is answered at once and starts the refresh itself.
  time += 31_000;
  expect(await snapshots.get()).toBe(first);
  expect(await snapshots.get()).toBe(first);
  expect(scans).toBe(2);
  release!();
  await Bun.sleep(1);
  const second = await snapshots.get();
  expect(second.events[0]!.dedupKey).toBe("k2");
  expect(snapshots.pageSnapshot(first.id)).toBe(first);

  // An explicit full refresh still waits for its own scan.
  const forced = snapshots.get(true);
  await Bun.sleep(1);
  release!();
  expect((await forced).events[0]!.dedupKey).toBe("k3");

  // A failed background scan is not hidden behind the old snapshot.
  fail = true;
  time += 31_000;
  expect((await snapshots.get()).events[0]!.dedupKey).toBe("k3");
  await Bun.sleep(1);
  release!();
  await Bun.sleep(1);
  const waiting = snapshots.get();
  await Bun.sleep(1);
  release!();
  await expect(waiting).rejects.toThrow("exporter crashed");
  fail = false;
  const recovered = snapshots.get();
  await Bun.sleep(1);
  release!();
  expect((await recovered).events[0]!.dedupKey).toBe("k6");
  stop();
});

test("the warm timer reports a failing scan once and stays quiet while it repeats", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  const reported: string[] = [];
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    check: async () => null,
    scan: async () => "",
  });
  const stop = snapshots.keepWarm(5, (message) => reported.push(message));
  await Bun.sleep(40);
  stop();
  expect(reported).toEqual(["burn-events exporter not found on this machine"]);
});

test("stale-tolerant quotas answer immediately with their true collection time", async () => {
  const { QuotaSnapshots } = await import("../src/snapshots");
  let time = Date.parse("2026-09-07T10:00:00.000Z");
  let loads = 0;
  let release: (() => void) | null = null;
  const quotas = new QuotaSnapshots(async () => {
    if (++loads > 1) await new Promise<void>((resolve) => (release = resolve));
    return [];
  }, () => time, 600_000);
  const first = await quotas.get();
  time += 44_000;
  expect(await quotas.get()).toBe(first);
  expect(loads).toBe(1);
  // Stale but tolerable: answered now, refreshed behind the response.
  time += 60_000;
  const stale = await quotas.get();
  expect(stale).toBe(first);
  expect(stale.generatedAt).toBe("2026-09-07T10:00:00.000Z");
  expect(await quotas.get()).toBe(first);
  expect(loads).toBe(2);
  release!();
  await Bun.sleep(1);
  expect((await quotas.get()).generatedAt).toBe("2026-09-07T10:01:44.000Z");
  // Too old to show: the request waits for a real reading.
  time += 700_000;
  const waiting = quotas.get();
  await Bun.sleep(1);
  release!();
  expect((await waiting).generatedAt).toBe("2026-09-07T10:13:24.000Z");
  expect(loads).toBe(3);
});

test("health requests reuse the resident sampler's reading instead of probing each time", async () => {
  const { SystemMetricHistory } = await import("../src/system-metrics");
  let now = 100_000;
  let calls = 0;
  const history = new SystemMetricHistory(async () => {
    calls++;
    return { capturedAtMs: now, cpuLoadPct: 1, cpuTempC: null, ramUsedPct: 2, ramTempC: null, gpuUtilPct: null, gpuTempC: null };
  }, () => now);
  expect(await history.since(0)).toHaveLength(1);
  now += 20_000;
  expect(await history.since(0)).toHaveLength(1);
  expect(calls).toBe(1);
  now += 20_000;
  expect(await history.since(0)).toHaveLength(2);
  expect(calls).toBe(2);
});

test("/live/digests lists one digest per UTC day and only a changed day's digest moves", async () => {
  const { parseLiveDigestsPage, parseLivePing } = await import("@burn/sync-api");
  const DAY = 86_400_000;
  const row = (key: string, timestamp: number, cost = 0.1) => ({ ...EXPORTER_ROW_WITH_KEY, dedup_key: key, timestamp, cost });
  let rows = [row("a", 100 * DAY + 5), row("b", 100 * DAY + 9), row("c", 101 * DAY + 1), row("d", 103 * DAY)];
  let time = Date.parse("2026-09-07T10:05:00.000Z");
  const fetch = createLiveFetch(deps({ now: () => time, exporterScan: async () => rows.map((r) => JSON.stringify(r)).join("\n") }));
  const digests = async () => parseLiveDigestsPage(await (await fetch(new Request("http://machine/live/digests"))).json());
  expect(parseLivePing(await (await fetch(new Request("http://machine/ping"))).json()).capabilities).toContain("day-digests");

  const first = await digests();
  expect(first.days.map(([day]) => day)).toEqual([100, 101, 103]);
  expect(new Set(first.days.map(([, digest]) => digest)).size).toBe(3);
  // The list names the snapshot the event pages come from.
  const page = (await (await fetch(new Request("http://machine/live/events?limit=10"))).json()) as { snapshotId: string; contentHash: string };
  expect(first.snapshotId).toBe(page.snapshotId);
  expect(first.contentHash).toBe(page.contentHash);

  // A correction on day 101 and a new day leave days 100 and 103 untouched.
  rows = [rows[0]!, rows[1]!, row("c", 101 * DAY + 1, 0.2), rows[3]!, row("e", 104 * DAY)];
  time += 31_000;
  const second = await digests();
  const by = (page: typeof first) => Object.fromEntries(page.days);
  expect(by(second)[100]).toBe(by(first)[100]!);
  expect(by(second)[103]).toBe(by(first)[103]!);
  expect(by(second)[101]).not.toBe(by(first)[101]);
  expect(second.days.map(([day]) => day)).toEqual([100, 101, 103, 104]);
  expect(second.snapshotId).not.toBe(first.snapshotId);

  // A phone composes the first page of a day's window itself, on the snapshot
  // its digests describe: still the old day 101 after the rescan. Phones in
  // use depend on this format, spelled out here on purpose.
  const window = async (cursor: string) => {
    const response = await fetch(new Request(`http://machine/live/events?since=${101 * DAY}&limit=2&cursor=${encodeURIComponent(cursor)}`));
    return { status: response.status, body: (await response.json()) as { snapshotId: string; nextCursor: string; events: { dedupKey: string; cost: string }[] } };
  };
  const ascending = await window(`${first.snapshotId}:${101 * DAY}:0`);
  expect(ascending.body.snapshotId).toBe(first.snapshotId);
  expect(ascending.body.events.map((e) => [e.dedupKey, Number(e.cost)])).toEqual([["c", 0.1], ["d", 0.1]]);
  const newest = await window(`${second.snapshotId}:${101 * DAY}:0:desc`);
  expect(newest.body.events.map((e) => e.dedupKey)).toEqual(["e", "d"]);
  expect(newest.body.nextCursor).toBe(`${second.snapshotId}:${101 * DAY}:2:desc`);
  expect((await window(`gone-1:${101 * DAY}:0`)).status).toBe(410);

  expect(() => parseLiveDigestsPage({ ...second, days: [[5, "x"], [5, "y"]] })).toThrow("ascend");
  expect(() => parseLiveDigestsPage({ ...second, days: [[5]] })).toThrow("expected [day, digest]");
});

test("a snapshot taken after the clock was set back stays pageable", async () => {
  let time = Date.parse("2026-09-07T10:05:00.000Z");
  let scans = 0;
  const fetch = createLiveFetch(deps({
    now: () => time,
    exporterScan: async () => {
      scans++;
      return ["a", "b", "c"].map((key, i) => JSON.stringify({ ...EXPORTER_ROW_WITH_KEY, dedup_key: key, timestamp: 1000 + i, cost: scans })).join("\n");
    },
  }));
  const page = async (query: string) => {
    const response = await fetch(new Request(`http://machine/live/events?since=0&limit=1${query}`));
    return { status: response.status, body: (await response.json()) as { nextCursor: string } };
  };
  for (let i = 0; i < 3; i++) {
    await page("&force=1");
    time += 1000;
  }
  time -= 3_600_000;
  for (let i = 0; i < 3; i++) {
    const first = await page("&force=1");
    expect((await page(`&cursor=${encodeURIComponent(first.body.nextCursor)}`)).status).toBe(200);
    time += 1000;
  }
});

test("a scan that keeps failing is retried less and less often by the warm timer", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  let time = 0;
  let scans = 0;
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    now: () => time, check: async () => CONFIG.tokscalePin,
    scan: async () => { scans++; throw new Error("schema drift"); },
  });
  const stop = snapshots.keepWarm(5, () => {});
  // Two real seconds of 5 ms ticks on a stopped clock: one attempt, then waiting.
  await Bun.sleep(60);
  expect(scans).toBe(1);
  // Attempts follow the doubling delay (10, 20, 40 ms ...), not every tick.
  for (const [advance, expected] of [[9, 1], [1, 2], [19, 2], [1, 3], [39, 3], [1, 4]] as const) {
    time += advance;
    await Bun.sleep(15);
    expect(scans).toBe(expected);
  }
  // A phone asking still gets an immediate attempt and its error.
  await expect(snapshots.get()).rejects.toThrow("schema drift");
  expect(scans).toBe(5);
  stop();
});

test("a forced read scans again instead of joining an unforced scan in flight", async () => {
  const { MachineSnapshots } = await import("../src/snapshots");
  let time = 1000;
  let scans = 0;
  let release: (() => void) | null = null;
  let probing = false;
  const snapshots = new MachineSnapshots(CONFIG.tokscalePin, {
    now: () => time, check: async () => CONFIG.tokscalePin,
    // The unforced refresh is still probing sources when the forced read arrives.
    fingerprint: async () => {
      if (probing) await new Promise<void>((resolve) => (release = resolve));
      return "same";
    },
    scan: async () => JSON.stringify({ ...EXPORTER_ROW_WITH_KEY, dedup_key: `k${++scans}` }),
  });
  const first = await snapshots.get();
  time += 31_000;
  probing = true;
  const unforced = snapshots.get();
  await Bun.sleep(1);
  probing = false;
  const forced = snapshots.get(true);
  release!();
  // The unforced one reuses the snapshot by fingerprint; the forced one does not.
  expect(await unforced).toBe(first);
  expect((await forced).events[0]!.dedupKey).toBe("k2");
  expect(scans).toBe(2);
});

test("health never serves readings stamped after the machine's current time", async () => {
  const { SystemMetricHistory } = await import("../src/system-metrics");
  let now = 10 * 3_600_000;
  const history = new SystemMetricHistory(async () => ({
    capturedAtMs: now, cpuLoadPct: 1, cpuTempC: null, ramUsedPct: 2, ramTempC: null, gpuUtilPct: null, gpuTempC: null,
  }), () => now);
  await history.sample();
  now += 30_000;
  await history.sample();
  // NTP pulls the clock back five and a half hours while the daemon runs.
  now -= 5.5 * 3_600_000;
  const served = await history.since(0);
  expect(served).toHaveLength(1);
  expect(served[0]!.capturedAtMs).toBe(now);
  now += 40_000;
  expect((await history.since(0)).map((sample) => sample.capturedAtMs)).toEqual([now - 40_000, now]);
});

test("/ping advertises cache savings only while the served rows carry them", async () => {
  const { parseLiveEventsPage, parseLivePing } = await import("@burn/sync-api");
  for (const [row, expected] of [
    [EXPORTER_ROW_WITH_KEY, undefined],
    [{ ...EXPORTER_ROW_WITH_KEY, cache_savings: 0.25 }, "0.250000"],
    [{ ...EXPORTER_ROW_WITH_KEY, cache_savings: null }, "unpriced"],
  ] as const) {
    const fetch = createLiveFetch(deps({ exporterScan: async () => JSON.stringify(row) }));
    const page = parseLiveEventsPage(await (await fetch(new Request("http://machine/live/events"))).json());
    expect(page.events[0]!.cacheSavings).toBe(expected);
    const ping = parseLivePing(await (await fetch(new Request("http://machine/ping"))).json());
    expect(ping.capabilities!.includes("cache-savings")).toBe(expected !== undefined);
  }
});
