import { expect, test } from "bun:test";
import { parseLiveEventsPage, parseLiveQuotasPage, parseLivePing, httpLiveApiFor, LiveError, LiveUnreachableError } from "../src/live";

test("weak conditional validators preserve the snapshot content hash", async () => {
  const fetchImpl = (async (
    _url: string | URL | Request,
    _init?: RequestInit,
  ) =>
    new Response(null, {
      status: 304,
      headers: {
        etag: 'W/"abcdef"',
        "x-generated-at": "2026-09-30T10:00:00Z",
        "x-scan-started-at-ms": "1000",
        "x-burn-slug": "machine",
      },
    })) as typeof fetch;
  const page = await httpLiveApiFor("http://machine", fetchImpl).events(
    0,
    undefined,
    { knownHash: "abcdef" },
  );
  expect(page.contentHash).toBe("abcdef");
  expect(page.notModified).toBe(true);
  expect(page.events).toEqual([]);
});

test("validated live adapters are reused and injected adapters still pass through the schema gate", async () => {
  const { validateLiveApi } = await import("../src/live");
  const api = httpLiveApiFor(
    "http://machine",
    (async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          generatedAt: "2026-10-01T00:00:00Z",
          sinceMs: 0,
          events: [],
        }),
      )) as typeof fetch,
  );
  expect(validateLiveApi(api)).toBe(api);
  const injected = validateLiveApi({
    ping: async () => ({ protocol: 999 }),
    events: async () => ({ events: [{}] }),
    quotas: async () => ({ quotas: "bad" }),
  });
  await expect(injected.ping()).rejects.toThrow("Unsupported live protocol");
  await expect(injected.events(0)).rejects.toThrow();
  await expect(injected.quotas()).rejects.toThrow();
});

const generatedAt = "2026-10-01T00:00:00Z";
const event = {
  client: "codex", providerId: "openai", modelId: "gpt", sessionId: "s",
  occurredAtMs: 1000, inputTokens: 1, outputTokens: 2, cacheReadTokens: 0,
  cacheWriteTokens: 0, reasoningTokens: 0, parserVersion: "pin",
  cost: "0.000001", dedupKey: "row",
};

test("machine events reject malformed money, booleans, tokens and missing content", () => {
  expect(parseLiveEventsPage({ generatedAt, events: [event] }).events[0]!.cost).toBe("0.000001");
  for (const bad of [
    { cost: "NaN" }, { inputTokens: -1 }, { inputTokens: 1.5 },
    { occurredAtMs: Number.MAX_SAFE_INTEGER + 1 }, { costIsComplete: "true" },
    { sessionId: "" }, { costSource: "free" },
  ]) expect(() => parseLiveEventsPage({ generatedAt, events: [{ ...event, ...bad }] })).toThrow();
  for (const key of Object.keys(event)) {
    const malformed: Record<string, unknown> = { ...event };
    delete malformed[key];
    expect(() => parseLiveEventsPage({ generatedAt, events: [malformed] })).toThrow();
  }
  expect(() => parseLivePing({ protocol: 2 })).toThrow("Unsupported live protocol");
});

test("cache savings are a decimal, unpriced, or absent from older reporters", () => {
  const savings = (over: object) =>
    parseLiveEventsPage({ generatedAt, events: [{ ...event, ...over }] }).events[0]!;
  expect(savings({ cacheSavings: "-0.100000" }).cacheSavings).toBe("-0.100000");
  expect(savings({ cacheSavings: "unpriced" }).cacheSavings).toBe("unpriced");
  expect("cacheSavings" in savings({})).toBe(false);
  for (const cacheSavings of [null, 0.1, "free", ""]) expect(() => savings({ cacheSavings })).toThrow();
});

test("machine quota percentages require finite numbers", () => {
  const quota = { provider: "codex", accountKey: "a", metric: "weekly" };
  for (const usedPercent of [true, false, "", " ", [], {}, "NaN", "12.50"])
    expect(() => parseLiveQuotasPage({ generatedAt, quotas: [{ ...quota, usedPercent }] })).toThrow();
  expect(parseLiveQuotasPage({ generatedAt, quotas: [{ ...quota, usedPercent: 12.5 }] }).quotas[0]!.usedPercent).toBe(12.5);
});

test("machine timestamp gates reject impossible dates and timezone-free instants", () => {
  for (const invalid of ["2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-10-01T00:00:00", "2026-10-01T24:00:00Z"])
    expect(() => parseLiveQuotasPage({ generatedAt: invalid, quotas: [] })).toThrow();
  expect(parseLiveQuotasPage({ generatedAt: "2024-02-29T00:00:00+05:30", quotas: [] }).generatedAt).toBe("2024-02-29T00:00:00+05:30");
});

test("vendor quota calendar reset dates survive validation without inventing a reset time", () => {
  const quota = { provider: "Copilot", accountKey: "a", metric: "premium", resetsAt: "2026-11-01" };
  expect(parseLiveQuotasPage({ generatedAt, quotas: [quota] }).quotas[0]!.resetsAt).toBe("2026-11-01");
  for (const invalid of ["2026-02-29", "2026-04-31", "2026-13-01", "2026-01-00", "tomorrow"])
    expect(() => parseLiveQuotasPage({ generatedAt, quotas: [{ ...quota, resetsAt: invalid }] })).toThrow();
});

test("a proxy's empty gateway error means the reporter is unreachable, not a bad payload", async () => {
  const answer = (status: number, body = "") =>
    httpLiveApiFor("https://machine.ts.net", (async () => new Response(body, { status })) as unknown as typeof fetch);
  for (const status of [502, 503, 504]) {
    const err = await answer(status).ping().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LiveUnreachableError);
    expect((err as Error).message).toContain(`HTTP ${status}`);
  }
  const notFound = await answer(404, "<html>nope</html>").ping().catch((e: unknown) => e);
  expect(notFound).toBeInstanceOf(LiveError);
  expect(notFound).not.toBeInstanceOf(LiveUnreachableError);
  expect((notFound as LiveError).status).toBe(404);
  // A reporter's own JSON errors keep their message and status.
  const own = await answer(503, JSON.stringify({ error: "exporter not found" })).ping().catch((e: unknown) => e);
  expect(own).not.toBeInstanceOf(LiveUnreachableError);
  expect((own as Error).message).toContain("exporter not found");
});

test("a body cut off mid-transfer means the reporter is unreachable", async () => {
  const api = httpLiveApiFor("http://100.64.0.7:8787", (async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"events":['));
        controller.error(new Error("connection reset"));
      },
    });
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch);
  const err = await api.events(0).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(LiveUnreachableError);
  expect((err as Error).message).toContain("connection reset");
});
