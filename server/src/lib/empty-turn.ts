// One rule for an empty turn, shared by every surface (#2519).
//
// A turn with no visible text and no tool calls gives the client nothing to
// use, so it fails over as an "empty completion". Reasoning is not an answer:
// a turn that only thought is empty too (#1184). It is also MODEL behaviour,
// not key state: the model spent its output budget (finish_reason 'length') or
// ended its turn while still thinking, and a sibling key of the same model
// would do the same with this request. So a reasoning-only turn carries
// `skipModelForRequest` and the next hop goes to a different model.
//
// finish_reason 'length' keeps `skipBench` (no cooldown or penalty for a
// healthy model), still bounded by the #751 empty-completion streak.
//
// `reasoningOnly` also marks the one failure a stream may still fail over
// after a long-reasoning early commit (#1642): only thinking (or nothing) has
// reached the client, never an answer, so the next model can answer on the
// same open stream.

export type EmptyCompletionError = Error & {
  skipBench?: true;
  skipModelForRequest?: true;
  reasoningOnly?: true;
};

export function emptyCompletionError(
  displayName: string,
  turn: { reasoning?: unknown; finishReason?: string | null; detail?: string },
): EmptyCompletionError {
  const reasoningOnly = typeof turn.reasoning === 'string' && turn.reasoning.trim().length > 0;
  const detail = reasoningOnly
    ? `reasoning only, no content and no tool calls${turn.finishReason ? `, finish_reason=${turn.finishReason}` : ''}`
    : turn.detail;
  const err: EmptyCompletionError = new Error(`empty completion from ${displayName}${detail ? ` (${detail})` : ''}`);
  if (turn.finishReason === 'length') err.skipBench = true;
  if (reasoningOnly) {
    err.skipModelForRequest = true;
    err.reasoningOnly = true;
  }
  return err;
}

/** True for a reasoning-only empty turn: nothing but thinking was produced. */
export function isReasoningOnlyEmptyCompletion(err: unknown): boolean {
  return (err as { reasoningOnly?: unknown } | null | undefined)?.reasoningOnly === true;
}
