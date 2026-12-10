/**
 * Pairing codes: `burn-report pair` prints a QR code holding
 * `burn://add?url=<machine URL>`. The same link opens the app from another
 * scanner. Plain machine URLs are accepted too. Nothing here registers a
 * machine: the add flow still validates it with /ping (D4).
 */
import { normalizeMachineUrl } from "./direct";

/** The `url` parameter of a link's query, or null when absent or malformed.
 * Parsed by hand: React Native's URLSearchParams throws on malformed percent
 * escapes (an uncaught throw in a link handler closes the app) and cuts a
 * value at its first `=`, unlike the WHATWG parser the tests run against. */
function urlParameter(query: string): string | null {
  for (const pair of query.split("&")) {
    const at = pair.indexOf("=");
    const name = at === -1 ? pair : pair.slice(0, at);
    if (name !== "url") continue;
    try {
      return decodeURIComponent(pair.slice(at + 1).replace(/\+/g, " "));
    } catch {
      return null;
    }
  }
  return null;
}

/** The machine URL in a scanned code or opened link, or null for anything else. */
export function parsePairingCode(text: string): string | null {
  const trimmed = text.trim();
  let candidate = trimmed;
  const link = /^burn:\/\/add\/?\?([^#]*)/i.exec(trimmed);
  if (link) {
    const url = urlParameter(link[1]!);
    if (url === null) return null;
    candidate = url;
  } else if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  try {
    const normalized = normalizeMachineUrl(candidate);
    return /^https?:\/\//i.test(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

const RELEASES = "https://github.com/ensevengg/burn/releases/latest/download";
/** One line per machine; each installs the reporter, starts it with the
 * machine and prints the pairing QR code. */
export const INSTALL_COMMANDS = {
  unix: `curl -fsSL ${RELEASES}/install.sh | sh`,
  windows: `irm ${RELEASES}/install.ps1 | iex`,
} as const;
