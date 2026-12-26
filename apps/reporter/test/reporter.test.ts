import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { platform } from "node:os";
import { join } from "node:path";
import { TOKSCALE_PIN } from "@burn/sync-api";
import { configSchema, loadConfig, saveConfig, configPath } from "../src/config.js";
import { fetchUsage, prepareTokscale, usageReportSchema } from "../src/tokscale.js";
import { createLiveFetch } from "../src/serve.js";
import { MachineSnapshots } from "../src/snapshots.js";
import { detectOsKind, tokscaleQuotaInputs, runInit } from "../src/commands.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "burn-report-"));
  process.env["BURN_CONFIG_DIR"] = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env["BURN_CONFIG_DIR"];
});

const baseConfig = {
  environmentSlug: "cachyos",
  environmentName: "CachyOS",
  hostGroup: "nerve",
  osKind: "linux" as const,
  reportingTimezone: "Asia/Kolkata",
  tokscalePin: TOKSCALE_PIN,
};

describe("config", () => {
  test("round-trips through saveConfig/loadConfig", () => {
    saveConfig(configSchema.parse(baseConfig));
    const loaded = loadConfig();
    expect(loaded.environmentSlug).toBe("cachyos");
    expect(loaded.tokscalePin).toBe(TOKSCALE_PIN);
  });

  test("rejects a bad slug", () => {
    const bad = { ...baseConfig, environmentSlug: "Bad Slug!" };
    expect(() => configSchema.parse(bad)).toThrow();
  });

  test("loadConfig throws with guidance when missing", () => {
    expect(() => loadConfig()).toThrow(/burn-report init/);
  });

  test("an older saved pin moves forward to the checkout's exporter pin", () => {
    writeFileSync(configPath(), JSON.stringify({ ...baseConfig, tokscalePin: "4.9.12" }));
    expect(loadConfig().tokscalePin).toBe(TOKSCALE_PIN);
    expect(JSON.parse(readFileSync(configPath(), "utf8")).tokscalePin).toBe(TOKSCALE_PIN);
  });

  test("a newer saved pin is kept so a rolled-back checkout still fails loudly", () => {
    writeFileSync(configPath(), JSON.stringify({ ...baseConfig, tokscalePin: "99.0.0" }));
    expect(loadConfig().tokscalePin).toBe("99.0.0");
  });
});

describe("tokscale adapter", () => {
  test("usage fixture validates and maps to quota inputs", () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/tokscale-usage.json"), "utf8"));
    const parsed = usageReportSchema.parse(fixture);
    expect(parsed).toHaveLength(2);

    const inputs = tokscaleQuotaInputs(parsed);
    const codex = inputs.filter((i) => i.provider === "Codex");
    expect(codex).toHaveLength(2);
    expect(codex[0]!.accountKey).toBe("acct_9f2c1e");
    expect(codex[0]!.metric).toBe("session_(5h)");

    const zai = inputs.filter((i) => i.provider === "Z.ai");
    expect(zai[0]!.accountKey).toBe("no-account");
    expect(zai[0]!.creditStatus).toEqual({
      balance: "$12.40",
      has_credits: true,
      unlimited: false,
      overage_limit_reached: false,
    });
  });

  test("a provider's prose reset time becomes unknown instead of poisoning the page", async () => {
    const { parseLiveQuotasPage } = await import("@burn/sync-api");
    const inputs = tokscaleQuotaInputs(
      usageReportSchema.parse([
        { provider: "Sakana", metrics: [{ label: "Weekly", used_percent: 10, remaining_percent: 90, resets_at: "June 22, 2026 at 9:58 AM" }] },
        { provider: "Copilot", metrics: [{ label: "Monthly", used_percent: 10, remaining_percent: 90, resets_at: "2026-12-01" }] },
        { provider: "Codex", metrics: [{ label: "Weekly", used_percent: 10, remaining_percent: 90, resets_at: "2026-09-09T00:00:00Z" }] },
      ]),
    );
    expect(inputs.map((i) => i.resetsAt)).toEqual([null, "2026-12-01", "2026-09-09T00:00:00Z"]);
    expect(parseLiveQuotasPage({ generatedAt: "2026-09-06T10:00:00.000Z", quotas: inputs }).quotas).toHaveLength(3);
  });

  test("a reading tokscale served from its cache keeps its collection time", async () => {
    const { parseLiveQuotasPage } = await import("@burn/sync-api");
    const fetched = Date.UTC(2026, 8, 6, 9, 10) / 1000;
    const inputs = tokscaleQuotaInputs(
      usageReportSchema.parse([
        { provider: "Claude", metrics: [{ label: "5h", used_percent: 10, remaining_percent: 90 }], freshness: { fetched_at: fetched, stale: true } },
        { provider: "Codex", metrics: [{ label: "5h", used_percent: 10, remaining_percent: 90 }] },
      ]),
    );
    expect(inputs[0]!.fetchedAt).toBe("2026-09-06T09:10:00.000Z");
    expect("fetchedAt" in inputs[1]!).toBe(false);
    const page = parseLiveQuotasPage({ generatedAt: "2026-09-06T10:00:00.000Z", quotas: inputs });
    expect(page.quotas[0]!.fetchedAt).toBe("2026-09-06T09:10:00.000Z");
  });

  test("schema drift fails loudly (D2)", () => {
    expect(() =>
      usageReportSchema.parse([
        {
          provider: "Codex",
          metrics: [{ label: "Session (5h)", used_percent: "42.0", remaining_percent: 58 }],
        },
      ]),
    ).toThrow();
  });
});

describe("init artifacts", () => {
  test("detectOsKind maps WSL via WSL_DISTRO_NAME", () => {
    // WSL_DISTRO_NAME only distinguishes wsl from linux on a Linux host; on
    // Windows proper the win32 check wins even if the variable leaks in.
    const expected = platform() === "win32" ? "windows" : "wsl";
    const previous = process.env["WSL_DISTRO_NAME"];
    process.env["WSL_DISTRO_NAME"] = "Ubuntu-24.04";
    expect(detectOsKind()).toBe(expected);
    if (previous === undefined) delete process.env["WSL_DISTRO_NAME"];
    else process.env["WSL_DISTRO_NAME"] = previous;
  });

  test("init requires only machine identity and creates no credentials or SQL", () => {
    runInit(new Map([["slug", "test-box"], ["name", "Test Box"]]));
    expect(loadConfig().environmentSlug).toBe("test-box");
    expect(Object.keys(JSON.parse(readFileSync(configPath(), "utf8")))).toEqual([
      "environmentSlug", "environmentName", "hostGroup", "osKind", "reportingTimezone", "tokscalePin",
    ]);
    expect(existsSync(join(dir, "setup-tokens.sql"))).toBe(false);
  });

  test("legacy reporter configs upgrade without reinitializing identity and discard credentials", () => {
    writeFileSync(configPath(), JSON.stringify({ ...baseConfig, mode: "cloud", supabaseUrl: "https://legacy.invalid", publishableKey: "old-key", ingestToken: "old-token", intervalMinutes: 10 }));
    writeFileSync(join(dir, "setup-tokens.sql"), "old setup");
    expect(loadConfig()).toEqual(baseConfig);
    expect(JSON.parse(readFileSync(configPath(), "utf8"))).toEqual(baseConfig);
    expect(existsSync(join(dir, "setup-tokens.sql"))).toBe(false);
  });
});

describe("spawnRunner", () => {
  test("keeps multibyte characters that straddle pipe chunks", async () => {
    const { spawnRunner } = await import("../src/tokscale");
    // 3-byte characters at every offset: any chunk boundary splits one.
    const script = `const line = "é" + "日本語".repeat(700) + "\\n"; for (let i = 0; i < 400; i++) process.stdout.write(line);`;
    const { stdout } = await spawnRunner({ command: process.execPath, prefix: [] }, ["-e", script], 30_000);
    expect(stdout.includes("�")).toBe(false);
    expect(stdout.length).toBe(400 * (1 + 2100 + 1));
  });
});

describe("exporter pin check", () => {
  test.skipIf(platform() === "win32")("sees an exporter rebuilt under a running daemon", async () => {
    const { exporterVersion, exporterCapabilities } = await import("../src/exporter");
    const bin = join(dir, "burn-events");
    const versionFile = join(dir, "version");
    writeFileSync(versionFile, "4.21.0");
    writeFileSync(
      bin,
      `#!/bin/sh\nv=$(cat "${versionFile}")\ncase "$1" in\n  --version) echo "burn-events $v";;\n  --capabilities) echo "{\\"protocol\\":2,\\"tokscale_version\\":\\"$v\\",\\"capabilities\\":[\\"fingerprint-v1\\"]}";;\nesac\n`,
    );
    chmodSync(bin, 0o755);
    const previous = process.env["BURN_EVENTS_BIN"];
    process.env["BURN_EVENTS_BIN"] = bin;
    try {
      expect(await exporterVersion()).toBe("4.21.0");
      writeFileSync(versionFile, "4.22.0");
      expect(await exporterVersion()).toBe("4.22.0");
      expect((await exporterCapabilities())?.tokscaleVersion).toBe("4.22.0");
    } finally {
      if (previous === undefined) delete process.env["BURN_EVENTS_BIN"];
      else process.env["BURN_EVENTS_BIN"] = previous;
    }
  });
});

describe("the first scan of a long history", () => {
  /** An exporter whose scans take as long as the `scan` file says. */
  function slowExporter() {
    const bin = join(dir, "burn-events");
    const scan = join(dir, "scan");
    writeFileSync(bin, `#!/bin/sh
case "$1" in
  --version) echo "burn-events ${TOKSCALE_PIN}";;
  --capabilities) echo '{"protocol":2,"tokscale_version":"${TOKSCALE_PIN}","capabilities":["fingerprint-v1"]}';;
  --fingerprint) exit 1;;
  *) exec sleep "$(cat "${scan}")";;
esac
`);
    chmodSync(bin, 0o755);
    process.env["BURN_EVENTS_BIN"] = bin;
    return (seconds: number) => writeFileSync(scan, String(seconds));
  }
  afterEach(() => { delete process.env["BURN_EVENTS_BIN"]; });

  test.skipIf(platform() === "win32")("may outlast the usual limit; later ones may not", async () => {
    const takes = slowExporter();
    const store = new MachineSnapshots(TOKSCALE_PIN, { scanTimeouts: { first: 5_000, later: 150 } });
    takes(0.4);
    expect((await store.get()).events).toEqual([]);
    await expect(store.get(true)).rejects.toThrow("timed out after 150ms");
    // Even after a failure: the parse cache is there.
    await expect(store.get(true)).rejects.toThrow("timed out after 150ms");
  });

  test.skipIf(platform() === "win32")("still ends and is reported when the exporter hangs, while /ping answers", async () => {
    slowExporter()(30);
    const store = new MachineSnapshots(TOKSCALE_PIN, { scanTimeouts: { first: 400, later: 150 } });
    const live = createLiveFetch({
      config: configSchema.parse({ environmentSlug: "box", environmentName: "Box" }),
      exporterCheck: async () => TOKSCALE_PIN,
      exporterScan: async () => { await store.get(); return ""; },
      usage: async () => [],
    });
    const reports: string[] = [];
    const stop = store.keepWarm(10_000, (message) => reports.push(message));
    try {
      const events = live(new Request("http://box/live/events"));
      const ping = await Promise.race([live(new Request("http://box/ping")), events]);
      expect(await ping.json()).toMatchObject({ slug: "box", ready: false });
      expect((await events).status).toBe(500);
      expect(reports).toEqual([expect.stringContaining("timed out after 400ms")]);
    } finally {
      stop();
    }
  });
});

test.skipIf(platform() === "win32")("tokscale is found ahead of the first quota request, which looks again if that failed", async () => {
  const log = join(dir, "log");
  const path = process.env["PATH"];
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  for (const name of ["bun", "npx", "tokscale"]) {
    writeFileSync(join(dir, name), `#!/bin/sh
echo "${name} $*" >> "${log}"
[ -e "${dir}/online" ] || exit 1
case "$*" in *--version*) echo "tokscale 9.9.9";; *) echo "[]";; esac
`);
    chmodSync(join(dir, name), 0o755);
  }
  process.env["PATH"] = `${dir}:/usr/bin:/bin`;
  try {
    prepareTokscale("9.9.9");
    while (calls().length < 3) await Bun.sleep(5);
    expect(calls()).toEqual(["bun x tokscale@9.9.9 --version", "npx -y tokscale@9.9.9 --version", "tokscale --version"]);
    await Bun.sleep(20);
    writeFileSync(join(dir, "online"), "");
    prepareTokscale("9.9.9");
    while (calls().length < 4) await Bun.sleep(5);
    // Shares or reuses that lookup: nothing is probed twice.
    expect(await fetchUsage("9.9.9")).toEqual([]);
    expect(calls().slice(3)).toEqual(["bun x tokscale@9.9.9 --version", "bun x tokscale@9.9.9 usage --json"]);
  } finally {
    process.env["PATH"] = path;
  }
});
