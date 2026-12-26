import type { MachineEventInput } from "@burn/sync-api";

const plain: MachineEventInput = {
  client: "claude", dedupKey: "k", providerId: "anthropic", modelId: "model", sessionId: "s",
  sessionTitle: "Title", workspaceKey: null, workspaceLabel: null, agent: null,
  occurredAtMs: 1_780_000_000_000, sourceOffsetMinutes: 330, sourceTimezone: "UTC", sourceLocalDate: "2026-06-01",
  inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 0, messageCount: 1,
  isTurnStart: true, durationMs: 1200, cost: "0.010000", costSource: "estimated", cacheSavings: "0.020000",
  costIsComplete: true, modelAttributionConflicted: false, parserVersion: "tokscale-1",
};

const texts: Record<string, string> = {
  empty: "", spaces: "  ", quotes: `"double" 'single' \`tick\``, backslashes: "C:\\dir\\\\share\\", newlines: "a\nb\r\nc\td",
  controls: "\u0001\u0008\u001f\u007f", emoji: "\u{1f680}\u{1f469}\u200d\u{1f4bb} caf\u00e9 \u4e2d\u6587", separators: "\u2028\u2029\ufeff\uffff",
  "looks escaped": "\\u0000 \\ud83d \\n", "looks like JSON": `[1,{"a":null}]`, "JSON words": "null", "number text": "1e3", "decimal text": "007.50",
  "lone high surrogate": "a\ud83d", "lone low surrogate": "\ude80b", "swapped surrogates": "\ude80\ud83d",
  NUL: "a\u0000b", "leading NUL": "\u0000b", "trailing NUL": "a\u0000", long: `${"x".repeat(20_000)}\u{1f680}`,
};

/** One named row per value that a JSON round trip or column affinity could
 * store differently from binding it. Every value passes the wire validation. */
export const valueCases: [name: string, event: MachineEventInput][] = [
  ["plain", plain],
  ["nulls", {
    ...plain, sessionTitle: null, workspaceKey: null, workspaceLabel: null, agent: null, sourceOffsetMinutes: null,
    sourceTimezone: null, sourceLocalDate: null, durationMs: null, cacheSavings: null,
  }],
  ["savings not reported", { ...plain, cacheSavings: undefined }],
  ["savings unpriced", { ...plain, cacheSavings: "unpriced" }],
  ["booleans flipped", { ...plain, isTurnStart: false, costIsComplete: false, modelAttributionConflicted: true }],
  ...[0, 1, 2 ** 31 - 1, 2 ** 31, 2 ** 32 + 1, 2 ** 51 + 1, 2 ** 53 - 1].map((n): [string, MachineEventInput] => [
    `integer ${n}`,
    { ...plain, occurredAtMs: n, inputTokens: n, outputTokens: n, cacheReadTokens: n, cacheWriteTokens: n, reasoningTokens: n, durationMs: n },
  ]),
  ...[-330, -0, 0.1, 1.5, 0.1 + 0.2, 1234.000000001, 2 ** 53, 2 ** 53 + 2, 9.3e18, 1e21, 1.7976931348623157e308, 5e-324, 2.2250738585072014e-308]
    .map((n): [string, MachineEventInput] => [`number ${Object.is(n, -0) ? "-0" : n}`, { ...plain, durationMs: n, sourceOffsetMinutes: n }]),
  ...["0", "0.010000", "-1.50", "1234567890123456789.123456789012345678", "0.000000"].map((cost): [string, MachineEventInput] => [
    `money ${cost}`, { ...plain, cost, cacheSavings: cost },
  ]),
  ...Object.entries(texts).map(([name, text]): [string, MachineEventInput] => [
    `text ${name}`,
    {
      ...plain, providerId: text, modelId: `m${text}`, sessionId: `s${text}`, sessionTitle: text, workspaceKey: text,
      workspaceLabel: text, agent: text, sourceTimezone: text, sourceLocalDate: text, parserVersion: `p${text}`,
    },
  ]),
].map(([name, event], i) => [name as string, { ...(event as MachineEventInput), dedupKey: `case-${i}` }]);
