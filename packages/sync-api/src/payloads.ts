/** One normalized machine event; the phone derives its stable event identity. */
export interface MachineEventInput {
  client: string;
  providerId: string;
  modelId: string;
  sessionId: string;
  sessionTitle: string | null;
  workspaceKey: string | null;
  workspaceLabel: string | null;
  agent: string | null;
  occurredAtMs: number;
  sourceOffsetMinutes: number | null;
  sourceTimezone: string | null;
  sourceLocalDate: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  messageCount: number;
  isTurnStart: boolean;
  durationMs: number | null;
  /** Decimal string — never a float on the wire. */
  cost: string;
  costSource: "unknown" | "provider_reported" | "estimated";
  /** Decimal string or UNPRICED_SAVINGS; absent from older exporters. */
  cacheSavings?: string;
  costIsComplete: boolean;
  modelAttributionConflicted: boolean;
  parserVersion: string;
  dedupKey: string;
}

export interface MachineQuotaInput {
  provider: string;
  accountKey: string;
  accountLabel: string | null;
  plan: string | null;
  metric: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  remainingLabel: string | null;
  /** Source instant or calendar date; date-only providers supply no reset clock. */
  resetsAt: string | null;
  creditStatus: Record<string, unknown> | null;
  spendControl: Record<string, unknown> | null;
  status: "ok" | "error";
  error: string | null;
  sourceOffsetMinutes: number | null;
  /** When the provider was actually read, if the source served an older cached
   * reading than the page's generatedAt. Absent means the page time applies. */
  fetchedAt?: string | null;
}

/** One physical-machine sample. Unsupported sensors are explicitly null. */
export interface MachineMetricInput {
  capturedAtMs: number;
  cpuLoadPct: number;
  cpuTempC: number | null;
  ramUsedPct: number;
  ramTempC: number | null;
  gpuUtilPct: number | null;
  gpuTempC: number | null;
}
