/** Pure keep-awake helpers (ADR 0007), kept free of React Native for tests. */

/** Durations offered on the phone, in minutes. */
export const HOLD_CHOICES = [60, 120, 240, 480] as const;

export function holdChoiceLabel(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/**
 * The hold's end on the phone's clock. The machine states `until` on its own
 * clock, so a phone a few seconds behind would read "2h 1m left" for a fresh
 * 2h hold; the span from the machine's `generatedAt` is anchored to when the
 * phone received it instead.
 */
export function localDeadline(
  state: { until: string | null; generatedAt: string } | undefined,
  receivedAtMs: number,
): number | null {
  if (!state?.until) return null;
  const until = Date.parse(state.until);
  const generatedAt = Date.parse(state.generatedAt);
  if (Number.isNaN(generatedAt)) return until;
  return receivedAtMs + (until - generatedAt);
}

/** Remaining time as "1h 12m", "45m" or "<1m"; null once the hold is over. */
export function holdLeft(untilMs: number | null, now: number): string | null {
  if (untilMs === null || untilMs <= now) return null;
  const minutes = Math.ceil((untilMs - now) / 60_000);
  if (minutes <= 1 && untilMs - now < 60_000) return "<1m";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
