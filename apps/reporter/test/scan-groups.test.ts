import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exporterSourceState, type GroupScan, type SourceState } from "../src/exporter.js";
import type { LocalProviders } from "../src/local-models.js";
import { FULL_SCAN_MS, MachineSnapshots } from "../src/snapshots.js";

/** A machine with three tools, one of them in no scan group. */
function machine() {
  const versions: Record<string, number> = { claude: 1, codex: 1, qwen: 1, common: 1 };
  const scans: string[] = [];
  let time = 1_000_000;
  let local: LocalProviders = { isLocal: () => false, signature: "", decisions: [] };
  const state = {
    groups: true,
    /** Runs while an exporter reads, or makes it fail. */
    onScan: (_only?: GroupScan): void => {},
  };
  const row = (client: string) => JSON.stringify({
    client, provider_id: "p", model_id: "m", session_id: "s", timestamp: 1_725_599_000_000, date: "2024-09-06",
    tokens: { input: versions[client], output: versions["common"], cache_read: 0, cache_write: 0, reasoning: 0 },
    cost: 1, cost_source: "estimated", dedup_key: client,
  });
  const sources = async (): Promise<SourceState | null> => state.groups ? {
    common: `c${versions["common"]}`,
    other: `o${versions["qwen"]}`,
    groups: ["claude", "codex"].map((name) => ({ name, clients: [name], fingerprint: `${versions[name]}` })),
  } : null;
  const snapshots = new MachineSnapshots("1.0.0", {
    now: () => time, check: async () => "1.0.0", sources, fingerprint: async () => null, localProviders: () => local,
    scan: async (_since, only) => {
      scans.push(only ? only.groups.map((group) => group.name).join("+") : "all");
      const output = (only ? only.groups.map((group) => group.name) : ["claude", "codex", "qwen"]).map(row).join("\n");
      state.onScan(only);
      return output;
    },
  });
  return {
    versions, scans, state,
    advance: (ms: number) => { time += ms; },
    setLocal: (signature: string) => { local = { isLocal: () => true, signature, decisions: [] }; },
    /** What the next scan reads, and the versions it serves. */
    async rescan(force = false) {
      if (!force) time += 31_000;
      scans.length = 0;
      const { events } = await snapshots.get(force);
      return { scans: [...scans], served: Object.fromEntries(events.map((event) => [event.client, event.inputTokens])) };
    },
  };
}

test("a rescan reads only the tools that changed", async () => {
  const m = machine();
  expect((await m.rescan()).scans).toEqual(["all"]);
  expect((await m.rescan()).scans).toEqual([]);
  m.versions["claude"] = 2;
  expect(await m.rescan()).toEqual({ scans: ["claude"], served: { claude: 2, codex: 1, qwen: 1 } });
  m.versions["claude"] = 3;
  m.versions["codex"] = 3;
  expect(await m.rescan()).toEqual({ scans: ["claude+codex"], served: { claude: 3, codex: 3, qwen: 1 } });
  expect((await m.rescan()).scans).toEqual([]);
});

test("anything that can touch other tools' rows reads everything", async () => {
  const m = machine();
  await m.rescan();
  m.versions["claude"]!++;
  m.versions["qwen"]!++; // a tool in no group
  expect(await m.rescan()).toEqual({ scans: ["all"], served: { claude: 2, codex: 1, qwen: 2 } });
  m.versions["claude"]!++;
  m.versions["common"]!++; // prices, settings, timezone
  expect((await m.rescan()).scans).toEqual(["all"]);
  m.versions["claude"]!++;
  m.setLocal("homelab"); // a provider became self-hosted
  expect((await m.rescan()).scans).toEqual(["all"]);
  m.versions["claude"]!++;
  expect((await m.rescan(true)).scans).toEqual(["all"]); // a forced read
  m.versions["claude"]!++;
  m.advance(-20 * 60_000); // the clock went back
  expect((await m.rescan()).scans).toEqual(["all"]);
  m.versions["claude"]!++;
  m.state.groups = false; // the exporter was replaced by an older one
  expect((await m.rescan()).scans).toEqual(["all"]);
  m.state.groups = true;
  expect((await m.rescan()).scans).toEqual(["all"]);
  m.versions["claude"]!++;
  expect((await m.rescan()).scans).toEqual(["claude"]);
});

test("grouped scans do not put off the periodic full one", async () => {
  const m = machine();
  await m.rescan();
  let full = 0;
  const rounds = Math.ceil((3 * FULL_SCAN_MS) / 31_000);
  for (let i = 0; i < rounds; i++) {
    m.versions["claude"]!++;
    if ((await m.rescan()).scans[0] === "all") full++;
  }
  expect(full).toBeGreaterThanOrEqual(2);
  expect(full).toBeLessThanOrEqual(3);
});

test("a change during a scan is picked up by the next one", async () => {
  const m = machine();
  await m.rescan();
  m.versions["codex"] = 2;
  // Written after the fingerprints were taken: the scan's own tool and another.
  m.state.onScan = () => { m.versions["codex"] = 3; m.versions["claude"] = 3; m.state.onScan = () => {}; };
  expect((await m.rescan()).served).toEqual({ claude: 1, codex: 2, qwen: 1 });
  expect(await m.rescan()).toEqual({ scans: ["claude+codex"], served: { claude: 3, codex: 3, qwen: 1 } });
});

test("a failed grouped scan falls back to a full one, a failed full one is reported", async () => {
  const m = machine();
  await m.rescan();
  m.versions["claude"] = 2;
  m.state.onScan = (only) => { if (only) throw new Error("prices changed"); };
  expect(await m.rescan()).toEqual({ scans: ["claude", "all"], served: { claude: 2, codex: 1, qwen: 1 } });
  m.versions["claude"] = 3;
  m.state.onScan = () => { throw new Error("schema drift"); };
  await expect(m.rescan()).rejects.toThrow("schema drift");
  m.state.onScan = () => {};
  expect(await m.rescan()).toEqual({ scans: ["all"], served: { claude: 3, codex: 1, qwen: 1 } });
});

test.skipIf(process.platform === "win32")("an exporter without scan groups, or with odd output, means no groups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "burn-groups-"));
  const previous = process.env["BURN_EVENTS_BIN"];
  try {
    const answer = async (name: string, body: string) => {
      const file = join(dir, name);
      writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && { echo burn-events 1.0.0; exit; }\n${body}\n`);
      chmodSync(file, 0o755);
      process.env["BURN_EVENTS_BIN"] = file;
      return exporterSourceState();
    };
    expect(await answer("old", 'echo "unknown argument: $1" >&2; exit 2')).toBeNull();
    expect(await answer("odd", "echo '{\"common\":\"a\"}'")).toBeNull();
    const state = { common: "a", other: "b", groups: [{ name: "claude", clients: ["claude", "cc-mirror/*"], fingerprint: "c" }] };
    expect(await answer("new", `echo '${JSON.stringify(state)}'`)).toEqual(state);
  } finally {
    if (previous === undefined) delete process.env["BURN_EVENTS_BIN"];
    else process.env["BURN_EVENTS_BIN"] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
