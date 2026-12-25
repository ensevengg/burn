import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { clientMatcher, EventRows, type ExporterOutput } from "../src/event-rows.js";
import { exportRowsToMachineInputs, parseEventsJsonl, type IsLocalProvider } from "../src/events.js";

/** What a scan did before rows were reused: everything, from scratch. */
function fromScratch(text: string, pin: string, isLocal?: IsLocalProvider) {
  const events = exportRowsToMachineInputs(parseEventsJsonl(text), pin, isLocal).sort(
    (a, b) =>
      a.occurredAtMs - b.occurredAtMs ||
      a.client.localeCompare(b.client) ||
      a.dedupKey.localeCompare(b.dedupKey),
  );
  return { events, contentHash: createHash("sha256").update(JSON.stringify(events)).digest("hex") };
}

const row = (i: number, extra: Record<string, unknown> = {}) => ({
  client: i % 3 ? "codex" : "claude",
  provider_id: i % 5 ? "openai" : "homelab",
  model_id: "m",
  session_id: `s${i % 40}`,
  session_title: i % 7 ? null : "naïve 日本 🚀",
  // Several rows share an instant, so the tie-breaks matter.
  timestamp: 1_725_599_000_000 + Math.floor(i / 3) * 60_000,
  date: "2024-09-06",
  tokens: { input: i, output: 1, cache_read: 0, cache_write: 0, reasoning: 0 },
  cost: i / 1000,
  cost_source: "estimated",
  dedup_key: `k${i}`,
  ...extra,
});
const line = (i: number, extra?: Record<string, unknown>) => JSON.stringify(row(i, extra));
const history = (count = 3_500) => Array.from({ length: count }, (_, i) => line(i));
/** Pipe chunks of a size that splits lines and multibyte characters. */
function chunked(text: string, size = 777): Uint8Array[] {
  const bytes = Buffer.from(text);
  return Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
}

/** One reader across all steps, each compared with a scan from scratch. */
function checker() {
  const rows = new EventRows();
  return async (lines: string[], pin = "1.0.0", isLocal?: IsLocalProvider, signature = "") => {
    const text = lines.join("\n") + "\n";
    const expected = fromScratch(text, pin, isLocal);
    for (const output of [chunked(text), text] satisfies ExporterOutput[]) {
      const actual = await rows.read(output, pin, isLocal, signature);
      expect(JSON.stringify(actual.events)).toBe(JSON.stringify(expected.events));
      expect(actual.contentHash).toBe(expected.contentHash);
    }
  };
}

test("reused rows give exactly the events and hash of a scan from scratch", async () => {
  const check = checker();
  let lines = history();
  await check(lines);
  lines.push(...Array.from({ length: 25 }, (_, i) => line(4_000 + i)));
  await check(lines); // appended
  lines.push(line(9_000, { timestamp: 1_725_599_000_001 }));
  await check(lines); // a late event at the start of history
  lines = lines.map((text, i) => (i % 377 === 5 ? JSON.stringify({ ...JSON.parse(text), cost: 1.25 }) : text));
  await check(lines); // repriced
  lines = lines.filter((_, i) => i % 91 !== 0);
  await check(lines); // deleted
  lines = lines.slice(0, 1_000);
  await check(lines); // truncated to exactly one hash batch
  lines.reverse();
  await check(lines); // reordered
  lines.push(lines[3]!, lines[3]!, line(8_000), line(8_000));
  await check(lines); // duplicate lines, known and new
  await check([...lines.slice(0, 5), "", "  \r", ...lines.slice(5)]); // blank lines
  await check([]);
  await check(history(2_000));
});

test("a provider or pin change remaps every reused row", async () => {
  const check = checker();
  const lines = history(200);
  const homelab: IsLocalProvider = (provider) => provider === "homelab";
  await check(lines);
  await check(lines, "1.0.0", homelab, "homelab");
  await check(lines);
  await check(lines, "2.0.0");
});

test("a changed UTC offset remaps rows that carry none of their own", async () => {
  const rows = new EventRows();
  const real = Date.prototype.getTimezoneOffset;
  try {
    for (const offset of [-330, 60]) {
      Date.prototype.getTimezoneOffset = () => offset;
      const { events } = await rows.read(line(1), "1.0.0");
      expect(events[0]!.sourceOffsetMinutes).toBe(-offset);
    }
  } finally {
    Date.prototype.getTimezoneOffset = real;
  }
});

test("rows without a dedup key keep keys derived from their whole session", async () => {
  const check = checker();
  const keyless = [3, 1, 2].map((i) => line(i, { session_id: "s", timestamp: 1_725_599_000_000, dedup_key: null }));
  await check([...history(50), ...keyless]);
  // A new sibling that sorts first shifts the ordinals of unchanged lines.
  await check([...history(50), ...keyless, line(0, { session_id: "s", timestamp: 1_725_599_000_000, dedup_key: "" })]);
  await check(history(50));
});

test("a bad new line among known ones fails with its line number, then recovers", async () => {
  const rows = new EventRows();
  const lines = history(300);
  const good = await rows.read(lines.join("\n"), "1.0.0");
  const drifted = (bad: string) => [...lines.slice(0, 120), bad, ...lines.slice(120)].join("\n");
  for (const bad of ["{bad", line(5, { tokens: { input: -1, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 } }), line(5, { client: undefined })]) {
    const text = drifted(bad);
    let expected = "";
    try { parseEventsJsonl(text); } catch (err) { expected = (err as Error).message; }
    expect(expected).toContain("line 121");
    // Every time: a rejected line is never remembered as valid.
    await expect(rows.read(text, "1.0.0")).rejects.toThrow(expected);
    await expect(rows.read(text, "1.0.0")).rejects.toThrow(expected);
  }
  expect((await rows.read(lines.join("\n"), "1.0.0")).contentHash).toBe(good.contentHash);
});

test("unchanged lines are not parsed again and vanished ones are forgotten", async () => {
  const rows = new EventRows();
  const [first, second] = [line(1), line(2)];
  const before = await rows.read(`${first}\n${second}`, "1.0.0");
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = ((...args: Parameters<typeof parse>) => { parsed++; return parse(...args); }) as typeof parse;
  try {
    const again = await rows.read(`${first}\n${second}\n${line(3)}`, "1.0.0");
    expect(parsed).toBe(1);
    expect(again.events).toContain(before.events[0]!);
    await rows.read(second!, "1.0.0");
    await rows.read(`${first}\n${second}`, "1.0.0");
    expect(parsed).toBe(2);
  } finally {
    JSON.parse = parse;
  }
});

test("a long read lets waiting requests run", async () => {
  const text = history(20_000).join("\n");
  let turns = 0;
  const timer = setInterval(() => turns++, 1);
  await new EventRows().read(text, "1.0.0");
  clearInterval(timer);
  expect(turns).toBeGreaterThan(2);
});

test("replacing some clients' rows gives what a scan of everything gives", async () => {
  const clients = ["claude", "cc-mirror/a", "codex", "openclaw", "pi"];
  const groups = [["claude", "cc-mirror/*"], ["codex", "openclaw"], ["pi"]];
  let random = 7;
  const pick = (below: number) => ((random = (random * 48_271) % 2_147_483_647) % below);
  let next = 0;
  // Colliding times and keys across clients: order has to come out the same.
  const make = (client: string) =>
    line(next++, { client, timestamp: 1_725_599_000_000 + pick(400), dedup_key: `k${pick(900)}` });
  const files = new Map(clients.map((client) => [client, Array.from({ length: 700 }, () => make(client))]));
  const output = (names: string[]) => names.flatMap((name) => files.get(name)!).join("\n") + "\n";
  const rows = new EventRows();
  await rows.read(output(clients), "1.0.0");
  for (let round = 0; round < 40; round++) {
    const changed = groups.filter(() => pick(2) === 0);
    const matches = clientMatcher(changed.flat());
    const names = clients.filter(matches);
    for (const name of names) {
      const lines = files.get(name)!;
      if (pick(9) === 0) lines.length = 0;
      lines.splice(pick(lines.length + 1), pick(30), ...Array.from({ length: pick(30) }, () => make(name)));
    }
    const actual = await rows.read(chunked(output(names)), "1.0.0", undefined, "", matches);
    const expected = fromScratch(output(clients), "1.0.0");
    expect(JSON.stringify(actual.events)).toBe(JSON.stringify(expected.events));
    expect(actual.contentHash).toBe(expected.contentHash);
  }
});

test("rows that do not fit the kept ones are refused and change nothing", async () => {
  const rows = new EventRows();
  const lines = history(60);
  await rows.read(lines.join("\n"), "1.0.0");
  const codex = clientMatcher(["codex"]);
  const refused = (text: string, pin = "1.0.0", signature = "") =>
    expect(rows.read(text, pin, undefined, signature, codex)).rejects.toThrow();
  await refused(line(1), "2.0.0"); // the kept rows carry the old pin
  await refused(line(1), "1.0.0", "homelab"); // or the old providers
  await refused(line(0)); // a claude row
  await refused(line(1, { dedup_key: null })); // its key may count kept rows
  await refused("{bad");
  const left = lines.filter((text) => !codex((JSON.parse(text) as { client: string }).client));
  const actual = await rows.read("", "1.0.0", undefined, "", codex);
  expect(actual.contentHash).toBe(fromScratch(left.join("\n"), "1.0.0").contentHash);
});
