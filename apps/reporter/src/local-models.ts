/**
 * Self-hosted models have no API price. Tokscale prices by model name, so a
 * model served from LM Studio, Ollama, llama.cpp or vLLM on some machine is
 * billed at whatever public catalog row its name resembles, or is unpriced
 * only by luck. Usage rows do not say where the model ran, but the harness
 * that called it does: every custom provider it knows has an endpoint.
 *
 * A provider is local, in order of precedence:
 *   1. the owner said so in the reporter config (`burn-report local …`);
 *   2. a harness config points that provider at a private address (loopback,
 *      LAN, tailnet, `.local`, `.ts.net`, a bare host name), or at a public
 *      one, which makes it paid;
 *   3. it was detected local before and has since left the harness config
 *      (remembered in `local-providers.json`, so history keeps its label);
 *   4. its id is a local runtime's own (`lmstudio`, `ollama`, `llama.cpp`…).
 *
 * Endpoints of well-known API providers (`anthropic`, `openai`…) are not
 * trusted: a local proxy in front of a paid API is not a self-hosted model.
 * Those need an explicit `burn-report local add`.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { atomicJson, configDir } from "./config.js";

export type LocalReason = "configured" | "endpoint" | "remembered" | "runtime";

export interface ProviderEndpoint {
  provider: string;
  url: string;
  /** Harness config the endpoint came from, for `burn-report local`. */
  source: string;
}

export interface LocalDecision {
  provider: string;
  local: boolean;
  reason: LocalReason;
  detail?: string;
}

export interface LocalProviders {
  isLocal(provider: string): boolean;
  /** Changes whenever any decision does, so a snapshot can be reused only
   * while every row would come out the same. */
  signature: string;
  decisions: LocalDecision[];
}

/** Provider ids local runtimes record for themselves. */
export const LOCAL_RUNTIME_PROVIDERS = new Set([
  "lmstudio", "lm-studio",
  "ollama",
  "llama.cpp", "llamacpp", "llama-cpp", "llama.cpp-modal",
  "vllm", "sglang", "lemonade", "localai", "local-ai",
  "jan", "koboldcpp", "llamafile", "mlx", "mlx-lm", "tabbyapi", "text-generation-webui",
]);

/** API providers whose endpoint may be a local proxy to the paid service. */
const API_PROVIDERS = new Set([
  "anthropic", "openai", "openai-codex", "azure", "azure-openai", "bedrock", "amazon-bedrock",
  "google", "gemini", "google-vertex", "vertex", "vertex-ai", "openrouter", "xai", "mistral",
  "deepseek", "zhipu", "zai", "z-ai", "moonshot", "moonshotai", "kimi", "groq", "together",
  "fireworks", "huggingface", "github-copilot", "copilot", "opencode", "cerebras", "perplexity",
  "minimax", "qwen", "dashscope", "alibaba", "cohere", "nvidia", "baseten", "vercel", "cursor",
]);

/** Provider ids compare case-insensitively with `_` and `-` alike: harnesses
 * spell one provider both ways (OpenCode's `hp_qwen` is Pi's `hp-qwen`). */
export const normalizeProvider = (provider: string): string => provider.trim().toLowerCase().replace(/_/g, "-");

/** Loopback, private, link-local, CGNAT (Tailscale) and unique-local addresses,
 * plus names that only resolve inside a home network or tailnet. */
export function isPrivateEndpoint(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "" ) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/\.(local|lan|home|internal|intranet|home\.arpa|ts\.net)$/.test(host)) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(":")) {
    return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) ||
      host.startsWith("::ffff:") && isPrivateEndpoint(`http://${host.slice(7)}`);
  }
  // A bare host name (`hp`, `gpu-box`) resolves only through local DNS or MagicDNS.
  return !host.includes(".");
}

/** JSON with comments and trailing commas, as OpenCode accepts. */
export function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

/** `provider.<id>.options.baseURL` in opencode.json(c). */
export function opencodeEndpoints(config: unknown, source: string): ProviderEndpoint[] {
  return Object.entries(record(record(config)["provider"])).flatMap(([provider, entry]) => {
    const url = text(record(record(entry)["options"])["baseURL"]);
    return url ? [{ provider, url, source }] : [];
  });
}

/** `providers.<id>.baseUrl` in Pi's models.json (also accepted at the top level). */
export function piEndpoints(config: unknown, source: string): ProviderEndpoint[] {
  const root = record(config);
  const providers = "providers" in root ? record(root["providers"]) : root;
  return Object.entries(providers).flatMap(([provider, entry]) => {
    const url = text(record(entry)["baseUrl"]) ?? text(record(entry)["baseURL"]);
    return url ? [{ provider, url, source }] : [];
  });
}

/** `[model_providers.<id>] base_url` in Codex's config.toml. */
export function codexEndpoints(config: unknown, source: string): ProviderEndpoint[] {
  return Object.entries(record(record(config)["model_providers"])).flatMap(([provider, entry]) => {
    const url = text(record(entry)["base_url"]);
    return url ? [{ provider, url, source }] : [];
  });
}

/** Hermes keeps its active model in a top-level `model:` block of config.yaml:
 * `provider` (usually `custom` for an OpenAI-compatible server) and `base_url`.
 * Only that block is read, so no YAML library is needed. */
export function hermesEndpoints(yaml: string, source: string): ProviderEndpoint[] {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^model:\s*$/.test(line));
  if (start < 0) return [];
  const fields: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const field = line.match(/^\s+(provider|base_url):\s*['"]?([^'"#\s]+)['"]?\s*(#.*)?$/);
    if (field) fields[field[1]!] = field[2]!;
  }
  const provider = fields["provider"];
  const url = fields["base_url"];
  return provider && url ? [{ provider, url, source }] : [];
}

function readIf(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/** Every provider endpoint the supported harnesses on this machine declare.
 * Unreadable or malformed files are skipped: they only cost a detection. */
export function harnessEndpoints(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): ProviderEndpoint[] {
  const found: ProviderEndpoint[] = [];
  const attempt = (path: string, parse: (body: string) => ProviderEndpoint[]) => {
    const body = readIf(path);
    if (body === null) return;
    try {
      found.push(...parse(body));
    } catch {
      /* a harness's own config error is not the reporter's */
    }
  };
  const xdg = env["XDG_CONFIG_HOME"] || join(home, ".config");
  const opencodeFiles = [
    env["OPENCODE_CONFIG"],
    join(xdg, "opencode", "opencode.jsonc"),
    join(xdg, "opencode", "opencode.json"),
    join(xdg, "opencode", "config.json"),
  ].filter((path): path is string => Boolean(path));
  for (const path of opencodeFiles) attempt(path, (body) => opencodeEndpoints(parseJsonc(body), path));
  const piDir = env["PI_CODING_AGENT_DIR"] || join(home, ".pi", "agent");
  attempt(join(piDir, "models.json"), (body) => piEndpoints(parseJsonc(body), join(piDir, "models.json")));
  const codexDir = env["CODEX_HOME"] || join(home, ".codex");
  attempt(join(codexDir, "config.toml"), (body) => codexEndpoints(Bun.TOML.parse(body), join(codexDir, "config.toml")));
  const hermesDir = env["HERMES_HOME"] || join(home, ".hermes");
  attempt(join(hermesDir, "config.yaml"), (body) => hermesEndpoints(body, join(hermesDir, "config.yaml")));
  return found;
}

const memorySchema = z.record(z.string(), z.object({ url: z.string(), source: z.string() }));
export type LocalMemory = z.infer<typeof memorySchema>;
const memoryPath = (): string => join(configDir(), "local-providers.json");

export function loadLocalMemory(): LocalMemory {
  const body = readIf(memoryPath());
  if (body === null) return {};
  try {
    return memorySchema.parse(JSON.parse(body));
  } catch {
    return {};
  }
}

export interface LocalOverrides {
  /** Always local, whatever the endpoint says. */
  local?: string[] | undefined;
  /** Never local: a local proxy in front of a paid API, or a runtime name reused. */
  paid?: string[] | undefined;
}

/**
 * Decide every provider the evidence mentions. Returns the decisions and the
 * memory to persist (endpoints currently detected as local, plus earlier ones
 * no harness mentions any more).
 */
export function classifyProviders(
  overrides: LocalOverrides,
  endpoints: ProviderEndpoint[],
  memory: LocalMemory,
): { providers: LocalProviders; memory: LocalMemory } {
  const decisions = new Map<string, LocalDecision>();
  const local = new Set((overrides.local ?? []).map(normalizeProvider));
  const paid = new Set((overrides.paid ?? []).map(normalizeProvider));
  const nextMemory: LocalMemory = {};

  // Several harnesses may name one provider; any public endpoint wins, so a
  // shared id is never hidden from the cost totals by guesswork.
  const byProvider = new Map<string, ProviderEndpoint[]>();
  for (const endpoint of endpoints) {
    const key = normalizeProvider(endpoint.provider);
    if (API_PROVIDERS.has(key)) continue;
    byProvider.set(key, [...(byProvider.get(key) ?? []), endpoint]);
  }
  for (const [provider, found] of byProvider) {
    const publicOne = found.find((endpoint) => !isPrivateEndpoint(endpoint.url));
    const chosen = publicOne ?? found[0]!;
    decisions.set(provider, {
      provider,
      local: publicOne === undefined,
      reason: "endpoint",
      detail: `${chosen.url} (${chosen.source})`,
    });
    if (publicOne === undefined) nextMemory[provider] = { url: chosen.url, source: chosen.source };
  }
  for (const [provider, seen] of Object.entries(memory)) {
    const key = normalizeProvider(provider);
    if (decisions.has(key)) continue;
    decisions.set(key, { provider: key, local: true, reason: "remembered", detail: `${seen.url} (${seen.source}, no longer configured)` });
    nextMemory[key] = seen;
  }
  for (const provider of LOCAL_RUNTIME_PROVIDERS) {
    if (!decisions.has(provider)) decisions.set(provider, { provider, local: true, reason: "runtime" });
  }
  for (const provider of local) decisions.set(provider, { provider, local: true, reason: "configured" });
  for (const provider of paid) decisions.set(provider, { provider, local: false, reason: "configured" });

  const localSet = new Set([...decisions.values()].filter((d) => d.local).map((d) => d.provider));
  const sorted = [...decisions.values()].sort((a, b) => (a.provider < b.provider ? -1 : 1));
  return {
    providers: {
      isLocal: (provider) => localSet.has(normalizeProvider(provider)),
      signature: [...localSet].sort().join(","),
      decisions: sorted,
    },
    memory: nextMemory,
  };
}

/** Read this machine's harness configs, decide, and remember new local
 * endpoints. Reading takes a few small files, so it runs before every scan. */
export function detectLocalProviders(overrides: LocalOverrides = {}): LocalProviders {
  const before = loadLocalMemory();
  const { providers, memory } = classifyProviders(overrides, harnessEndpoints(), before);
  if (JSON.stringify(memory) !== JSON.stringify(before)) {
    try {
      atomicJson(memoryPath(), memory);
    } catch {
      /* detection still applies to this scan */
    }
  }
  return providers;
}
