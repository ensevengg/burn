import { createHash, hash as digest, type Hash } from "node:crypto";
import type { MachineEventInput } from "@burn/sync-api";
import {
  exportRowToMachineInput,
  exportRowsToMachineInputs,
  parseEventLine,
  parseEventsJsonl,
  type IsLocalProvider,
} from "./events";

/** The exporter's JSONL as text, or as the byte chunks its pipe delivered. */
export type ExporterOutput = string | Uint8Array[];

const NEWLINE = 10;
/** Longest stretch of work before pending requests get a turn. */
const SLICE_MS = 10;
/** Events hashed per step; the hash can resume at any multiple of this. */
const HASH_BATCH = 1_000;

function* outputLines(output: ExporterOutput): Generator<Buffer> {
  let rest: Buffer | null = null;
  for (const chunk of typeof output === "string" ? [Buffer.from(output)] : output) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let at = 0;
    for (let end; (end = bytes.indexOf(NEWLINE, at)) >= 0; at = end + 1) {
      const line = bytes.subarray(at, end);
      yield rest === null ? line : Buffer.concat([rest, line]);
      rest = null;
    }
    if (at < bytes.length)
      rest = rest === null ? bytes.subarray(at) : Buffer.concat([rest, bytes.subarray(at)]);
  }
  if (rest !== null) yield rest;
}

/** Hands the event loop a turn whenever a slice has run long enough. */
function timeSlices(): () => Promise<void> | null {
  let start = performance.now();
  return () =>
    performance.now() - start < SLICE_MS
      ? null
      : new Promise((resolve) => setImmediate(() => { start = performance.now(); resolve(); }));
}

/** Whether a row's client is one of `patterns` (a trailing `*` matches any rest). */
export function clientMatcher(patterns: string[]): (client: string) => boolean {
  const known = new Map<string, boolean>();
  return (client) => {
    let match = known.get(client);
    if (match === undefined) {
      match = patterns.some((pattern) =>
        pattern.endsWith("*") ? client.startsWith(pattern.slice(0, -1)) : client === pattern);
      known.set(client, match);
    }
    return match;
  };
}

/** Turns the exporter's full output into ordered machine events and their
 * content hash, redoing only what changed since the previous output.
 *
 * The exporter re-emits the whole history on every scan. A line that is
 * byte-identical to one already validated maps to the same event, so it reuses
 * that event; every other line is parsed, validated and mapped (D2). Lines are
 * remembered by SHA-256: exact, for any practical purpose, without holding a
 * second copy of the output. Only the latest output's lines are remembered,
 * and a failed read leaves the memory as it was.
 *
 * An output may also cover only some clients (`replaces`): the previous
 * output's events of every other client then stay as they were.
 *
 * Calls must not overlap: the caller runs one scan at a time. */
export class EventRows {
  private context = "";
  private lines = new Map<string, MachineEventInput>();
  private hashed: MachineEventInput[] = [];
  /** SHA-256 state before each batch of `hashed`. */
  private hashStates: Hash[] = [];

  /** `localSignature` must change whenever `isLocal` would answer differently. */
  async read(
    output: ExporterOutput,
    pin: string,
    isLocal?: IsLocalProvider,
    localSignature = "",
    replaces?: (client: string) => boolean,
  ): Promise<{ events: MachineEventInput[]; contentHash: string }> {
    const turn = timeSlices();
    // Everything besides the line that shapes a mapped event: the offset
    // stands in for rows without one.
    const context = JSON.stringify([pin, localSignature, new Date().getTimezoneOffset()]);
    const known = context === this.context ? this.lines : new Map<string, MachineEventInput>();
    const lines = new Map<string, MachineEventInput>();
    let events: MachineEventInput[] = [];
    if (replaces) {
      if (context !== this.context) throw new Error("the kept rows were mapped under different conditions");
      // `hashed` is the previous result, in its final order.
      for (const [index, event] of this.hashed.entries()) {
        if (!replaces(event.client)) events.push(event);
        const pause = index % 1_024 === 0 ? turn() : null;
        if (pause) await pause;
      }
      let index = 0;
      for (const [key, event] of this.lines) {
        if (!replaces(event.client)) lines.set(key, event);
        const pause = ++index % 1_024 === 0 ? turn() : null;
        if (pause) await pause;
      }
    }
    let number = 0;
    for (const line of outputLines(output)) {
      number++;
      if (line.length === 0) continue;
      const key = digest("sha256", line, "base64");
      let event = known.get(key) ?? lines.get(key);
      if (event === undefined) {
        const row = parseEventLine(line.toString("utf8"), number);
        if (row === null) continue;
        // A fallback key counts the session's other keyless rows, so the
        // line alone does not determine the event.
        if (!row.dedup_key) {
          if (replaces) throw new Error(`burn-events line ${number} has no dedup_key`);
          lines.clear();
          const text = typeof output === "string" ? output : Buffer.concat(output).toString("utf8");
          events = exportRowsToMachineInputs(parseEventsJsonl(text), pin, isLocal);
          break;
        }
        event = exportRowToMachineInput(row, pin, isLocal);
      }
      if (replaces && !replaces(event.client))
        throw new Error(`burn-events line ${number} is from a client that was not asked for`);
      lines.set(key, event);
      events.push(event);
      // Reading the clock costs more than reusing a line.
      const pause = number % 64 === 0 ? turn() : null;
      if (pause) await pause;
    }
    events.sort(
      (a, b) =>
        a.occurredAtMs - b.occurredAtMs ||
        a.client.localeCompare(b.client) ||
        a.dedupKey.localeCompare(b.dedupKey),
    );
    const contentHash = await this.hash(events, turn);
    this.context = context;
    this.lines = lines;
    return { events, contentHash };
  }

  /** SHA-256 of `JSON.stringify(events)`, resumed after the leading batches
   * that hold the very same events as last time. */
  private async hash(events: MachineEventInput[], turn: () => Promise<void> | null): Promise<string> {
    const previous = this.hashed;
    let same = 0;
    while (same < events.length && events[same] === previous[same]) same++;
    const states = this.hashStates.slice(0, Math.floor(same / HASH_BATCH) + 1);
    if (states.length === 0) states.push(createHash("sha256").update("["));
    const hash = states[states.length - 1]!.copy();
    for (let at = (states.length - 1) * HASH_BATCH; at < events.length; at += HASH_BATCH) {
      if (at > 0) hash.update(",");
      hash.update(JSON.stringify(events.slice(at, at + HASH_BATCH)).slice(1, -1));
      if (at + HASH_BATCH <= events.length) states.push(hash.copy());
      const pause = turn();
      if (pause) await pause;
    }
    this.hashed = events;
    this.hashStates = states;
    return hash.update("]").digest("hex");
  }
}
