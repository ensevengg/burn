/**
 * Domain types shared by the reporter and the phone.
 *
 * Money rule (D8): `cost` is a decimal string everywhere on the wire —
 * never a float. The phone mirror stores the decimal text unchanged.
 */

export type OsKind = "windows" | "wsl" | "linux" | "macos";
export type CostSource = "unknown" | "provider_reported" | "estimated";
/** `cacheSavings` of a row that used the cache but has no API rate to compare
 * against: local and free models, or a model the price catalogs don't know. */
export const UNPRICED_SAVINGS = "unpriced";

export interface EnvironmentInfo {
  id: string;
  slug: string;
  displayName: string;
  hostGroup: string | null;
  osKind: OsKind;
  reporterVersion: string | null;
  tokscaleVersion: string | null;
  exportSchema: number | null;
  reportingTimezone: string | null;
  lastHeartbeatAt: string | null; // ISO instant
  lastSuccessAt: string | null;
  lastError: string | null;
}

/** A normalized per-message usage row (tokscale UnifiedMessage projection). */
export interface UsageEvent {
  eventId: string;
  environmentId: string;
  client: string;
  providerId: string;
  modelId: string;
  sessionId: string;
  sessionTitle: string | null;
  workspaceKey: string | null;
  workspaceLabel: string | null;
  agent: string | null;
  /** Authoritative UTC instant, epoch ms. */
  occurredAtMs: number;
  sourceOffsetMinutes: number | null;
  sourceTimezone: string | null;
  /** Audit value: the calendar day the machine saw (YYYY-MM-DD). */
  sourceLocalDate: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  messageCount: number;
  isTurnStart: boolean;
  durationMs: number | null;
  /** Decimal string, e.g. "0.012345". */
  cost: string;
  costSource: CostSource;
  /** What prompt caching saved at API rates, net of cache-write premiums (so a
   * cache fill can be negative): a decimal string, or UNPRICED_SAVINGS.
   * Absent when the machine's exporter predates it; never read that as $0. */
  cacheSavings?: string;
  /** false = pricing incomplete — never render as "$0/free". */
  costIsComplete: boolean;
  modelAttributionConflicted: boolean;
  parserVersion: string;
}

/** Vendor-reported quota snapshot (tokscale usage --json projection). */
export interface QuotaSnapshot {
  environmentId: string | null;
  provider: string;
  /** Stable per-account identity; "no-account" when the provider has none. */
  accountKey: string;
  accountLabel: string | null;
  plan: string | null;
  /** Window label, e.g. "session_5h", "weekly", "tokens". */
  metric: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  remainingLabel: string | null;
  resetsAt: string | null;
  creditStatus: Record<string, unknown> | null;
  spendControl: Record<string, unknown> | null;
  status: "ok" | "error";
  error: string | null;
  fetchedAt: string;
  sourceOffsetMinutes: number | null;
}
