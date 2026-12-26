/**
 * Peer discovery (ADR 0005): which other machines on this tailnet run a burn
 * reporter. The phone cannot list tailnet devices itself, so once it knows
 * one machine it asks that machine, and the rest are offered in the add sheet
 * instead of being typed in one by one.
 *
 * The only addresses contacted are the peers Tailscale itself reports for
 * this node (and this node's own address), on this reporter's port and the
 * default ports 8787–8790, with `GET /ping`. Nothing from the request
 * chooses a target. The default ports matter because Windows and its WSL
 * distros share one tailnet address under mirrored networking.
 */
import { parseLivePing, sameInstallation, type LivePeer } from "@burn/sync-api";
import { spawnRunner } from "./tokscale.js";

export interface PeerDeps {
  now?: () => number;
  /** Online peers' tailnet IPv4 addresses. */
  listPeers?: () => Promise<string[]>;
  fetchImpl?: typeof fetch;
  /** This node's tailnet address, probed on the other ports only. */
  self?: string | null;
}

/** A machine's default and the ports its WSL distros take (see config.ts). */
export const DEFAULT_REPORTER_PORTS = [8787, 8788, 8789, 8790] as const;

/** Online peers from `tailscale status --json`; empty when the CLI is absent.
 * Under WSL with mirrored networking Tailscale runs on Windows, so, as for
 * the address (serve.ts `tailscaleIp`), the Windows CLI answers when the
 * distro has no working Tailscale of its own. A distro CLI that answers is
 * that node's view, even with no peer online; it is never mixed with the
 * Windows node's. */
export async function tailscalePeers(
  timeoutMs = 5_000,
  run: typeof spawnRunner = spawnRunner,
  wsl: boolean = Boolean(process.env["WSL_DISTRO_NAME"]),
): Promise<string[]> {
  for (const command of wsl ? ["tailscale", "tailscale.exe"] : ["tailscale"]) {
    try {
      const { stdout } = await run({ command, prefix: [] }, ["status", "--json"], timeoutMs);
      const status = JSON.parse(stdout) as { Peer?: Record<string, { Online?: boolean; TailscaleIPs?: unknown }> | null };
      const addresses: string[] = [];
      for (const peer of Object.values(status.Peer ?? {})) {
        if (peer.Online !== true || !Array.isArray(peer.TailscaleIPs)) continue;
        const ipv4 = peer.TailscaleIPs.find((ip): ip is string => typeof ip === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(ip));
        if (ipv4) addresses.push(ipv4);
      }
      return addresses;
    } catch {
      /* no CLI, Tailscale stopped, or unreadable output: try the next one */
    }
  }
  return [];
}

/** Sent by reporters checking /ping themselves (peer discovery, the listener's
 * self-check, `pair`), so only a phone's ping counts as someone asking for
 * usage. Reporters from before it count as a phone, which costs scans only. */
export const PROBE_HEADER = "x-burn-probe";
export const PROBE_HEADERS = { [PROBE_HEADER]: "1" };

const MAX_PEERS = 64;
const CACHE_MS = 60_000;

export class PeerDirectory {
  private cached: { at: number; peers: LivePeer[] } | null = null;
  private pending: Promise<LivePeer[]> | null = null;
  constructor(
    private readonly port: number,
    private readonly deps: PeerDeps = {},
  ) {}

  list(): Promise<LivePeer[]> {
    const now = (this.deps.now ?? Date.now)();
    if (this.cached && now >= this.cached.at && now - this.cached.at < CACHE_MS) return Promise.resolve(this.cached.peers);
    if (this.pending) return this.pending;
    const pending = this.probe()
      .then((peers) => {
        this.cached = { at: (this.deps.now ?? Date.now)(), peers };
        return peers;
      })
      .finally(() => {
        if (this.pending === pending) this.pending = null;
      });
    this.pending = pending;
    return pending;
  }

  private async probe(): Promise<LivePeer[]> {
    const addresses = (await (this.deps.listPeers ?? tailscalePeers)()).slice(0, MAX_PEERS);
    const ports = [...new Set([this.port, ...DEFAULT_REPORTER_PORTS])];
    const targets = addresses.flatMap((address) => ports.map((port) => `http://${address}:${port}`));
    const self = this.deps.self;
    if (self) for (const port of ports) if (port !== this.port) targets.push(`http://${self}:${port}`);
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const found = await Promise.all(
      targets.map(async (url): Promise<LivePeer | null> => {
        try {
          const response = await fetchImpl(`${url}/ping`, {
            headers: { accept: "application/json", ...PROBE_HEADERS },
            // A peer answers /ping itself; a redirect would send this machine
            // to an address Tailscale never listed.
            redirect: "manual",
            signal: AbortSignal.timeout(1_500),
          });
          if (!response.ok) return null;
          // Anything else listening on the port fails validation and is skipped.
          const ping = parseLivePing(await response.json());
          return {
            url, slug: ping.slug, displayName: ping.displayName, osKind: ping.osKind,
            ...(ping.installId === undefined ? {} : { installId: ping.installId }),
          };
        } catch {
          return null;
        }
      }),
    );
    // Two machines may share a name; one machine may answer on two ports.
    const peers: LivePeer[] = [];
    for (const peer of found)
      if (peer !== null && !peers.some((other) => sameInstallation(other, peer))) peers.push(peer);
    return peers.sort((a, b) => a.slug.localeCompare(b.slug));
  }
}
