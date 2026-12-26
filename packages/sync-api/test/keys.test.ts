import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { liveEventId, sha256HexUtf8 } from "../src/keys";

/**
 * The live-pull merge depends on this hash being byte-identical to Postgres
 * `encode(sha256(convert_to(s, 'utf8')), 'hex')`. node:crypto is the oracle.
 */
describe("sha256HexUtf8", () => {
  const vectors: [string, string][] = [
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ];
  for (const [input, expected] of vectors) {
    test(`published vector: ${JSON.stringify(input.slice(0, 12))}`, () => {
      expect(sha256HexUtf8(input)).toBe(expected);
      expect(createHash("sha256").update(input, "utf8").digest("hex")).toBe(expected);
    });
  }

  test("matches node:crypto across lengths around block boundaries", () => {
    for (const length of [0, 1, 31, 32, 55, 56, 63, 64, 65, 111, 119, 120, 127, 128, 1000]) {
      const input = randomBytes(length).toString("hex");
      expect(sha256HexUtf8(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
    }
  });

  test("matches node:crypto for multi-byte UTF-8 (client names, session ids)", () => {
    const inputs = [
      "claude|v1:claude:session|1",
      "zcode|v1:zcode:セッション-01|2",
      "opencode|v1:oe:\u00e9\u00fc\u4e2d\u6587|3",
      "pi|v1:pi:\ud83d\ude80\ud83d\udd25|4", // surrogate pairs
      "|client-with-empty-slug|5",
    ];
    for (const input of inputs) {
      expect(sha256HexUtf8(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
    }
  });

  test("ASCII of every length up to four blocks, and long strings, match node:crypto", () => {
    // Includes 55, 56, 63, 64, 65, 119 and 120, where the padding moves.
    const lengths = [...Array.from({ length: 257 }, (_, i) => i), 4_095, 65_537, 300_000];
    for (const length of lengths) {
      const input = String.fromCharCode(...Array.from({ length: 128 }, (_, i) => (i * 37 + length) & 127))
        .repeat(Math.ceil(length / 128))
        .slice(0, length);
      expect(sha256HexUtf8(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
    }
  });

  test("one non-ASCII character at any position of a boundary-length string matches node:crypto", () => {
    for (const length of [55, 56, 63, 64, 65, 119, 120])
      for (const char of ["\u007f", "\u0080", "\u00e9", "\u07ff", "\u0800", "\uffff", "\ud83d\ude80"])
        for (const at of [0, 1, length >> 1, length - 1]) {
          const input = "a".repeat(at) + char + "b".repeat(length - at - 1);
          expect(sha256HexUtf8(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
        }
  });

  test("lone surrogates keep the ids already stored: encoded as three bytes, not U+FFFD", () => {
    const threeBytes = (code: number) => [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)];
    const cases: [string, number[]][] = [
      ["\ud83d", threeBytes(0xd83d)],
      ["\ude80", threeBytes(0xde80)],
      ["a\ud83db", [97, ...threeBytes(0xd83d), 98]],
      ["\ude80\ud83d", [...threeBytes(0xde80), ...threeBytes(0xd83d)]],
    ];
    for (const [input, bytes] of cases)
      expect(sha256HexUtf8(input)).toBe(createHash("sha256").update(Uint8Array.from(bytes)).digest("hex"));
  });

  test("a digest does not depend on what was hashed before it", () => {
    const inputs = ["", "short", "x".repeat(64), "y".repeat(500), "caf\u00e9", "z".repeat(56)];
    const alone = new Map(inputs.map((s) => [s, createHash("sha256").update(s, "utf8").digest("hex")]));
    for (const first of inputs)
      for (const second of inputs) {
        sha256HexUtf8(first);
        expect(sha256HexUtf8(second)).toBe(alone.get(second)!);
      }
  });
});

describe("liveEventId", () => {
  test("uses the stable identity recipe: slug | '|' | client | '|' | dedup_key", () => {
    const slug = "lenovo-windows";
    const client = "codex";
    const dedupKey = "v1:codex:abc123:1725600000000:1";
    expect(liveEventId(slug, client, dedupKey)).toBe(
      createHash("sha256").update(`${slug}|${client}|${dedupKey}`, "utf8").digest("hex"),
    );
  });

  test("empty client normalizes to 'unknown' for compatibility with existing event ids", () => {
    const slug = "cachyos";
    const dedupKey = "v1:opencode:s:1:1";
    expect(liveEventId(slug, "", dedupKey)).toBe(liveEventId(slug, "unknown", dedupKey));
  });

  test("different slug, client, or dedup_key yields different ids", () => {
    const base = liveEventId("slug", "codex", "k");
    expect(base).not.toBe(liveEventId("slug2", "codex", "k"));
    expect(base).not.toBe(liveEventId("slug", "claude", "k"));
    expect(base).not.toBe(liveEventId("slug", "codex", "k2"));
  });
});
