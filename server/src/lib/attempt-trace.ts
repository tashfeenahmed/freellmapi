// Per-request attempt trace: the durable record of the failover ladder one
// proxied request walked (groq 429 → google timeout → cerebras ok). The
// fallback loop collects one AttemptTraceRecord per dispatched attempt —
// including the SUCCESSFUL final one — and request-log.ts persists the batch
// once into `request_attempts`, keyed to the terminal `requests` row.
//
// The trace travels on AsyncLocalStorage (same pattern as client-context.ts)
// so logRequest() can report back the id of each `requests` row it writes
// without threading a parameter through every surface's dispatch closure.
// Every id noted during a loop run is kept, in order. The LAST one is the
// terminal row — the success row, a committed mid-stream error row, or the
// final per-attempt failure row — and that is the row the batch is keyed to.
// The earlier ones (the per-attempt failure rows) get
// requests.attempts_request_id pointing at the terminal row, so opening any
// row of the ladder shows the same trail without storing it twice. Calls to
// logRequest outside a fallback-loop run (fusion sub-calls, embeddings, media)
// see no trace and are unaffected.

import { AsyncLocalStorage } from 'async_hooks';
import type { AttemptErrorClass } from './fallback-loop.js';

// 'ok'           — the attempt produced the client's response ('done').
// 'committed'    — a stream flushed real bytes, then ended without a clean
//                  finish (mid-stream error the surface rendered honestly, or
//                  a pre-commit client disconnect the surface swallowed); the
//                  parent requests row carries the specifics.
// 'client_abort' — the client hung up mid-attempt; the upstream call was
//                  canceled and no failure bookkeeping ran.
// AttemptErrorClass — the failure class of a failed-and-failed-over attempt.
export type AttemptOutcome = 'ok' | 'committed' | 'client_abort' | AttemptErrorClass;

export type ReasoningEffortAdjustment =
  | 'absent'
  | 'pass_through'
  | 'provider_clamp'
  | 'provider_omit'
  | 'omitted';

export type ReasoningSendScope = 'single_send' | 'last_observed_send';

export interface AttemptReasoningObservation {
  requestedReasoningEffort: string | null;
  forwardedReasoningEffort: string;
  reasoningAdjustment: ReasoningEffortAdjustment;
  reasoningSendScope: ReasoningSendScope;
}

export interface AttemptTraceRecord {
  // 0-based position in the ladder; the persistence order key.
  ordinal: number;
  platform: string;
  modelId: string;
  // Per-request key ordinal (key1, key2…), same anonymization as the
  // X-Fallback-Trail header — never the internal key id.
  keyOrdinal: number;
  // Operator-facing key label (api_keys.label) at attempt time (#869). Null
  // when the key had no label — the dashboard shows the ordinal alone then.
  // A snapshot, not a live join: renaming the key later must not rewrite
  // history. Deliberately NOT the internal key id or the key itself.
  keyLabel: string | null;
  outcome: AttemptOutcome;
  // Milliseconds from the ladder's start to this attempt's dispatch.
  startOffsetMs: number;
  // Milliseconds this attempt ran (for 'ok' streams: until the response
  // finished, i.e. including streaming time).
  durationMs: number;
  // Short, REDACTED summary of the error that ended this attempt (see
  // lib/error-redaction.ts summarizeAttemptError — secrets scrubbed, capped at
  // 200 chars). Null for successful hops ('ok'/'committed').
  errorSummary: string | null;
  // Optional reasoning-effort observation captured immediately before fetch
  // on instrumented adapters (#2657). All null/undefined when unobserved
  // (historical rows, native uninstrumented adapters, or pre-fetch failures).
  requestedReasoningEffort?: string | null;
  forwardedReasoningEffort?: string | null;
  reasoningAdjustment?: ReasoningEffortAdjustment | null;
  reasoningSendScope?: ReasoningSendScope | null;
}

export interface RequestTrace {
  records: AttemptTraceRecord[];
  // Rowids of the `requests` rows logged during this trace's run, in insert
  // order, without duplicates. The last one is the terminal row. Empty until
  // the first logRequest lands (e.g. a client abort on attempt 1).
  requestRowIds: number[];
}

const storage = new AsyncLocalStorage<RequestTrace>();

export interface AttemptObservationSlot {
  sendCount: number;
  observation: AttemptReasoningObservation | null;
}

const attemptObservationStorage = new AsyncLocalStorage<AttemptObservationSlot>();

export function createAttemptObservationSlot(): AttemptObservationSlot {
  return { sendCount: 0, observation: null };
}

export function runWithAttemptObservation<T>(slot: AttemptObservationSlot, fn: () => T): T {
  return attemptObservationStorage.run(slot, fn);
}

/**
 * Record the final outgoing reasoning_effort from the constructed request body
 * immediately before fetch (#2657). No-op outside an attempt observation slot.
 * Multiple sends inside the same attempt (internal adapter retries) update
 * the record and mark reasoningSendScope as 'last_observed_send'.
 */
export function recordObservedReasoningEffort(
  requested: string | undefined,
  forwarded: string | undefined,
): void {
  const slot = attemptObservationStorage.getStore();
  if (!slot) return;
  slot.sendCount += 1;
  const forwardedValue = forwarded ?? 'omitted';
  let reasoningAdjustment: ReasoningEffortAdjustment;
  if (!requested && !forwarded) {
    reasoningAdjustment = 'absent';
  } else if (
    requested === 'auto'
    || requested === 'adaptive'
    || requested === 'default'
    || requested === 'invalid'
  ) {
    reasoningAdjustment = forwarded ? 'provider_clamp' : 'omitted';
  } else if (!forwarded) {
    reasoningAdjustment = 'provider_omit';
  } else if (forwarded === requested) {
    reasoningAdjustment = 'pass_through';
  } else {
    reasoningAdjustment = 'provider_clamp';
  }
  slot.observation = {
    requestedReasoningEffort: requested ?? null,
    forwardedReasoningEffort: forwardedValue,
    reasoningAdjustment,
    reasoningSendScope: slot.sendCount > 1 ? 'last_observed_send' : 'single_send',
  };
}

export function newRequestTrace(): RequestTrace {
  return { records: [], requestRowIds: [] };
}

export function runWithRequestTrace<T>(trace: RequestTrace, fn: () => T): T {
  return storage.run(trace, fn);
}

export function getRequestTrace(): RequestTrace | undefined {
  return storage.getStore();
}

/** Called by logRequest() after inserting a `requests` row; no-op outside a trace. */
export function noteRequestRowId(id: number | bigint): void {
  const trace = storage.getStore();
  if (!trace) return;
  const n = Number(id);
  if (!trace.requestRowIds.includes(n)) trace.requestRowIds.push(n);
}

/** The terminal `requests` row of a trace (the last one noted), or null. */
export function terminalRequestRowId(trace: RequestTrace): number | null {
  const ids = trace.requestRowIds;
  return ids.length > 0 ? ids[ids.length - 1] : null;
}
