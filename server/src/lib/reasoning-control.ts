// Which request-side reasoning knobs a model (platform + model id) is KNOWN to
// honor, for the dashboard Playground's reasoning controls (#2028).
//
// The request contract itself lives in sampling-params.ts and is unchanged
// for API clients: `reasoning_effort` (or `reasoning: { effort }`) and
// `reasoning: { max_tokens }` as the thinking budget. This module only answers
// "would sending them to THIS model do what the control says?" so the
// Playground can offer exactly that and send nothing anywhere else.
//
// Positive evidence only. A per-platform answer is not enough: every
// OpenAI-compatible platform forwards reasoning_effort, but non-reasoning
// models behind it either ignore it (the control would be a lie) or 400 on it
// (Groq does for its Llama models). So a model is listed here only when both
// halves are known: the adapter puts the knob on the wire, and the model family
// accepts it. Anything else (unknown family, custom endpoint, a platform whose
// policy drops the knob) returns undefined, and the Playground leaves the
// provider default alone. A family missing from this table costs a hidden
// control, never a broken request.

import type { Platform } from '@freellmapi/shared/types.js';
import { PLATFORM_PARAM_POLICIES } from './sampling-params.js';
import { geminiReasoningControl, type ReasoningControl, type ReasoningControlEffort } from './gemini-thinking.js';

export type { ReasoningControl, ReasoningControlEffort };

const NO_OFF: ReasoningControlEffort[] = ['low', 'medium', 'high'];
import { getProvider } from '../providers/index.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';

// gpt-oss takes low/medium/high and rejects 'none'/'minimal' (Groq 400s with
// "must be one of low, medium, or high"), so it never offers Off.
const GPT_OSS = /gpt-oss/i;

// Platforms with their own adapter that is known to forward reasoning_effort
// for gpt-oss (Sail maps it onto the Responses API's reasoning.effort).
const DEDICATED_ADAPTER_PLATFORMS = new Set<string>(['sail']);

/** True when the platform's adapter is the stock OpenAI-compatible one, which
 *  spreads extendedBodyParams (and so reasoning_effort) into every request.
 *  Subclasses may build their own bodies, so they do not count. 'custom' is
 *  excluded: its upstream is user-supplied and unknown. */
function forwardsEffortStock(platform: string): boolean {
  if (platform === 'custom') return false;
  const provider = getProvider(platform as Platform);
  return provider !== undefined && Object.getPrototypeOf(provider) === OpenAICompatProvider.prototype;
}

/**
 * The reasoning controls this model is known to honor, or undefined when it
 * is not known to honor any (the caller must then send no reasoning fields).
 */
export function reasoningControlFor(platform: string, modelId: string): ReasoningControl | undefined {
  const policy = PLATFORM_PARAM_POLICIES[platform as Platform];
  if (policy?.drop?.includes('reasoning_effort')) return undefined;

  let control: ReasoningControl | undefined;
  if (platform === 'google') {
    control = geminiReasoningControl(modelId);
  } else if (GPT_OSS.test(modelId) && (forwardsEffortStock(platform) || DEDICATED_ADAPTER_PLATFORMS.has(platform))) {
    control = { efforts: NO_OFF };
  }
  if (!control) return undefined;

  // A platform that clamps efforts (#619) must not be offered one it would
  // silently turn into another.
  const allowed = policy?.reasoningEfforts;
  const efforts = allowed ? control.efforts.filter(e => allowed.includes(e)) : control.efforts;
  if (efforts.length === 0) return undefined;
  return { ...control, efforts: [...efforts] };
}
