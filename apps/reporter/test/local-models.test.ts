import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { TOKSCALE_PIN, UNPRICED_SAVINGS } from "@burn/sync-api";
import { exportRowsToMachineInputs, parseEventsJsonl } from "../src/events.js";
import {
  classifyProviders,
  harnessEndpoints,
  hermesEndpoints,
  isPrivateEndpoint,
  parseJsonc,
} from "../src/local-models.js";

describe("private endpoints", () => {
  test("loopback, LAN, tailnet and local names are private", () => {
    for (const url of [
      "http://127.0.0.1:1234/v1",
      "http://localhost:11434",
      "http://192.168.29.41:1234/v1",
      "http://10.0.0.5:8000/v1",
      "http://172.20.1.1/v1",
      "http://100.101.102.103:8080/v1",
      "http://hp.tailf29a78.ts.net:8080/v1",
      "http://gpu-box.local:8000",
      "http://hp:8080/v1",
      "http://[::1]:8080",
      "http://[fd7a:115c:a1e0::1]:8080",
    ]) expect([url, isPrivateEndpoint(url)]).toEqual([url, true]);
  });

  test("public hosts and garbage are not", () => {
    for (const url of [
      "https://api.openai.com/v1",
      "https://openrouter.ai/api/v1",
      "http://172.32.0.1/v1",
      "http://100.128.0.1/v1",
      "http://8.8.8.8",
      "not a url",
    ]) expect([url, isPrivateEndpoint(url)]).toEqual([url, false]);
  });
});

describe("harness configs", () => {
  test("reads OpenCode, Pi, Codex and Hermes endpoints from their own files", () => {
    const home = mkdtempSync(join(tmpdir(), "burn-local-"));
    try {
      mkdirSync(join(home, ".config", "opencode"), { recursive: true });
      writeFileSync(join(home, ".config", "opencode", "opencode.jsonc"), `{
        // comments and trailing commas are fine
        "provider": {
          "lmstudio": { "options": { "baseURL": "http://127.0.0.1:1234/v1", }, },
          "openrouter": { "models": {} },
        },
      }`);
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({
        "hp-qwen": { baseUrl: "http://hp.tailf29a78.ts.net:8080/v1", models: [] },
      }));
      mkdirSync(join(home, ".codex"));
      writeFileSync(join(home, ".codex", "config.toml"), `model = "x"\n[model_providers.box]\nbase_url = "http://10.0.0.9:8000/v1"\n`);
      mkdirSync(join(home, ".hermes"));
      writeFileSync(join(home, ".hermes", "config.yaml"), "model:\n  default: liquid/lfm2.5-1.2b\n  provider: custom\n  base_url: http://192.168.29.41:1234/v1\nagent:\n  max_turns: 60\n");
      const found = harnessEndpoints({}, home).map(({ provider, url }) => [provider, url]);
      expect(found).toEqual([
        ["lmstudio", "http://127.0.0.1:1234/v1"],
        ["hp-qwen", "http://hp.tailf29a78.ts.net:8080/v1"],
        ["box", "http://10.0.0.9:8000/v1"],
        ["custom", "http://192.168.29.41:1234/v1"],
      ]);
      // A broken file costs only its own detections.
      writeFileSync(join(home, ".pi", "agent", "models.json"), "{ nope");
      expect(harnessEndpoints({}, home).map(({ provider }) => provider)).toEqual(["lmstudio", "box", "custom"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("JSONC keeps comment markers inside strings", () => {
    expect(parseJsonc('{"a": "http://x//y", /* c */ "b": [1,],}')).toEqual({ a: "http://x//y", b: [1] });
  });

  test("Hermes reads only its model block", () => {
    expect(hermesEndpoints("auxiliary:\n  provider: auto\n  base_url: ''\n", "h")).toEqual([]);
  });
});

describe("classification", () => {
  const endpoint = (provider: string, url: string) => ({ provider, url, source: "test" });

  test("endpoints decide, a public one wins, API providers need an explicit say", () => {
    const { providers, memory } = classifyProviders({}, [
      endpoint("hp-qwen", "http://hp.tailf29a78.ts.net:8080/v1"),
      endpoint("shared", "http://127.0.0.1:4000"),
      endpoint("shared", "https://gateway.example.com/v1"),
      // A local proxy in front of Anthropic still bills Anthropic.
      endpoint("anthropic", "http://127.0.0.1:8317"),
    ], {});
    expect(providers.isLocal("hp-qwen")).toBe(true);
    expect(providers.isLocal("HP_QWEN")).toBe(true);
    expect(providers.isLocal("shared")).toBe(false);
    expect(providers.isLocal("anthropic")).toBe(false);
    expect(providers.isLocal("ollama")).toBe(true);
    expect(providers.isLocal("homelab")).toBe(false);
    expect(Object.keys(memory)).toEqual(["hp-qwen"]);
  });

  test("a provider removed from the harness stays local; overrides win", () => {
    const remembered = { "old-box": { url: "http://10.0.0.2:8000", source: "gone" } };
    const { providers, memory } = classifyProviders(
      { local: ["lfm3-local"], paid: ["lmstudio"] },
      [],
      remembered,
    );
    expect(providers.isLocal("old-box")).toBe(true);
    expect(providers.isLocal("lfm3-local")).toBe(true);
    expect(providers.isLocal("lmstudio")).toBe(false);
    expect(memory).toEqual(remembered);
    const again = classifyProviders({ paid: ["lmstudio"] }, [], remembered).providers;
    expect(again.signature).not.toBe(providers.signature);
  });
});

describe("local rows on the wire", () => {
  const row = (provider: string) => JSON.stringify({
    client: "pi", provider_id: provider, model_id: "mimo-v2.6-distill-qwen-9b", session_id: "s",
    timestamp: 1_790_000_000_000, date: "2026-09-21",
    tokens: { input: 10, output: 5, cache_read: 1000, cache_write: 0, reasoning: 0 },
    cost: 0.9, cost_source: "estimated", cache_savings: 0.3, dedup_key: `k-${provider}`,
  });

  test("self-hosted rows carry no cost and no savings", () => {
    const rows = parseEventsJsonl([row("hp-qwen"), row("deepinfra")].join("\n"));
    const [local, paid] = exportRowsToMachineInputs(rows, TOKSCALE_PIN, (p) => p === "hp-qwen");
    expect(local).toMatchObject({ cost: "0.000000", costSource: "unknown", costIsComplete: false, cacheSavings: UNPRICED_SAVINGS });
    expect(paid).toMatchObject({ cost: "0.900000", costSource: "estimated", costIsComplete: true, cacheSavings: "0.300000" });
  });
});
