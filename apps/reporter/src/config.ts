/**
 * Reporter config (D7): lives at $BURN_CONFIG_DIR/config.json, defaulting to
 * XDG on Linux/WSL and the platform app-data dir on Windows. Stores machine
 * identity and parser settings; tailnet membership authorizes phone access.
 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";
import { TOKSCALE_PIN } from "@burn/sync-api";
import { z } from "zod";

export const configSchema = z
  .object({
    environmentSlug: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/, "slug must be kebab-case"),
    environmentName: z.string().min(1),
    /** `windows` and `wsl` on one physical box should share a hostGroup. */
    hostGroup: z.string().nullable().default(null),
    osKind: z.enum(["windows", "wsl", "linux", "macos"]).default("linux"),
    /** Timezone evidence attached to rows; bucketing happens on the phone (D8). */
    reportingTimezone: z.string().default("Asia/Kolkata"),
    tokscalePin: z.string().default(TOKSCALE_PIN).transform(atLeastCheckoutPin),
    /** Opt-in machine controls (ADR 0004). Absent means every control is off;
     * optional so configs without it are not rewritten on load. */
    controls: z.object({ powerMode: z.boolean().optional() }).optional(),
    /** Port the daemon listens on. Absent means 8787; fresh WSL installs get
     * 8788 because mirrored networking shares the Windows reporter's address. */
    port: z.number().int().min(1).max(65535).optional(),
    /** Owner's say on which providers are self-hosted (`burn-report local`);
     * anything unlisted is decided from harness configs (local-models.ts). */
    localProviders: z
      .object({ local: z.array(z.string()).optional(), paid: z.array(z.string()).optional() })
      .optional(),
  });

export const DEFAULT_PORT = 8787;
export const WSL_DEFAULT_PORT = 8788;
/** Further WSL distros share the address too, so `install-service` moves a
 * fresh one up to the next free port; peer discovery probes these. */
export const WSL_LAST_PORT = 8790;

/** `--port` when given, else the saved port, else the default. */
export function reporterPort(config: Pick<BurnConfig, "port">, flag?: string): number {
  if (flag === undefined) return config.port ?? DEFAULT_PORT;
  const port = Number(flag);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("--port must be an integer between 1 and 65535");
  return port;
}

/**
 * `init` saves the pin it ran with, but a checkout builds burn-events at one
 * pin, so a saved pin older than the checkout's would only make the reporter
 * reject its own exporter after an upgrade. Older pins move forward on load;
 * a newer saved pin (checkout rolled back) is kept and still fails loudly.
 */
function atLeastCheckoutPin(saved: string): string {
  const parts = (version: string) => version.split(".").map(Number);
  const [a, b] = [parts(saved), parts(TOKSCALE_PIN)];
  if (a.some(Number.isNaN)) return saved;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta < 0 ? TOKSCALE_PIN : saved;
  }
  return saved;
}

export type BurnConfig = z.infer<typeof configSchema>;

export function detectOsKind(): BurnConfig["osKind"] {
  if (platform() === "win32") return "windows";
  if (platform() === "darwin") return "macos";
  if (process.env["WSL_DISTRO_NAME"]) return "wsl";
  return "linux";
}

/**
 * Identity for a machine nobody has named: its hostname. Slugs must differ
 * per install, and the phone keeps one history per slug, so the installs
 * that commonly share a hostname get a suffix: WSL reports its Windows
 * host's name (`-wsl-<distro>`, so two distros stay two machines), and a
 * dual-boot box is often given one name on both sides (`-windows`). Windows
 * and WSL share the name as their host group.
 */
export function defaultIdentity(
  osKind: BurnConfig["osKind"] = detectOsKind(),
  host: string = hostname(),
  distro: string = process.env["WSL_DISTRO_NAME"] ?? "",
): Pick<BurnConfig, "environmentSlug" | "environmentName" | "hostGroup" | "reportingTimezone"> {
  const kebab = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const short = host.split(".")[0] || "machine";
  const base = kebab(short) || "machine";
  const distroSlug = kebab(distro);
  let zone = "Asia/Kolkata";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone || zone;
  } catch {
    /* keep the schema default */
  }
  return {
    environmentSlug: osKind === "wsl"
      ? (distroSlug ? `${base}-wsl-${distroSlug}` : `${base}-wsl`)
      : osKind === "windows" ? `${base}-windows` : base,
    environmentName: osKind === "wsl" ? (distro ? `${short} (WSL ${distro})` : `${short} (WSL)`) : short,
    hostGroup: osKind === "wsl" || osKind === "windows" ? base : null,
    reportingTimezone: zone,
  };
}

export function configDir(): string {
  const override = process.env["BURN_CONFIG_DIR"];
  if (override) return override;
  if (platform() === "win32") {
    return join(
      process.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"),
      "burn",
    );
  }
  return join(
    process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"),
    "burn",
  );
}

// Paths resolve lazily so BURN_CONFIG_DIR is honored at call time, not import time.
export const configPath = (): string => join(configDir(), "config.json");
export function atomicJson(path: string, data: unknown): void {
  mkdirSync(configDir(), { recursive: true });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data) + "\n", { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Read and validate the saved config, rewriting it in place when the schema
 * normalizes it (legacy credentials removed, an older tokscale pin advanced). */
export function loadConfig(): BurnConfig {
  const path = configPath();
  if (!existsSync(path)) {
    throw new Error(`No config at ${path}. Run: burn-report daemon (or burn-report init to choose a name)`);
  }
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue === undefined) throw new Error(`Invalid config at ${path}`);
    throw new Error(
      `Invalid config at ${path}: ${issue.path.join(".")} — ${issue.message}`,
    );
  }
  // Rewrite legacy configurations through the allowlisted schema so obsolete
  // destination credentials and upload settings are removed from disk.
  if (JSON.stringify(raw) !== JSON.stringify(parsed.data)) {
    atomicJson(path, parsed.data);
  }
  removeLegacySetup();
  return parsed.data;
}

/** The saved config, or one created from this machine's defaults: `daemon`
 * on a fresh machine needs no `init` first. */
export function loadOrInitConfig(): { config: BurnConfig; created: boolean } {
  if (existsSync(configPath())) return { config: loadConfig(), created: false };
  const osKind = detectOsKind();
  const config = configSchema.parse({
    ...defaultIdentity(osKind),
    osKind,
    ...(osKind === "wsl" ? { port: WSL_DEFAULT_PORT } : {}),
  });
  saveConfig(config);
  return { config, created: true };
}

export function saveConfig(config: BurnConfig): void {
  mkdirSync(configDir(), { recursive: true });
  atomicJson(configPath(), configSchema.parse(config));
  removeLegacySetup();
}

export const installIdPath = (): string => join(configDir(), "install-id");

/**
 * This installation's permanent id, created on first use (ADR 0007). It has
 * its own file so that `init` and older reporter versions, which rewrite
 * config.json, cannot drop it. Created whole and never replaced, so the
 * daemon and a command started beside it agree on one id. Null when it can be
 * neither read nor saved: an id that changed at every start would make the
 * phone see a new machine each time.
 */
export function installId(): string | null {
  const path = installIdPath();
  const saved = readInstallId(path);
  if (saved !== null) return saved;
  // A file that holds no id (say, a disk that filled up) is left alone.
  if (existsSync(path)) return null;
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(temporary, crypto.randomUUID() + "\n", { mode: 0o600 });
    try {
      linkSync(temporary, path); // fails if another process was first
    } catch {
      if (!existsSync(path)) renameSync(temporary, path); // no hard links here
    }
  } catch {
    /* read-only config: go without */
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return readInstallId(path);
}

function readInstallId(path: string): string | null {
  try {
    const text = readFileSync(path, "utf8").trim();
    return /^[0-9a-f-]{36}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

function removeLegacySetup(): void {
  const oldSetup = join(configDir(), "setup-tokens.sql");
  if (existsSync(oldSetup)) unlinkSync(oldSetup);
}
