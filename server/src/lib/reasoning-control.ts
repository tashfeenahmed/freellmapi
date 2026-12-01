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
import { PLATFORM_PARAM_POLICIES, type ReasoningEffort } from './sampling-params.js';
import { getProvider } from '../providers/index.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';

/** The effort levels the Playground offers ('minimal' is not one of them). */
export type ReasoningControlEffort = Extract<ReasoningEffort, 'none' | 'low' | 'medium' | 'high'>;

export interface ReasoningControl {
  /** Efforts this model accepts, weakest first. 'none' only when thinking
   *  can really be switched off. */
  efforts: ReasoningControlEffort[];
  /** Present when an exact thinking-token budget is honored; the range the
   *  model accepts for a non-zero budget. */
  thinkingBudget?: { min: number; max: number };
}

const ALL: ReasoningControlEffort[] = ['none', 'low', 'medium', 'high'];
const NO_OFF: ReasoningControlEffort[] = ['low', 'medium', 'high'];

// Gemini (native adapter, reasoning_effort/thinking_budget → thinkingConfig).
// Budgets and on/off per Google's thinking guide: 2.5 Flash and Flash-Lite can
// turn thinking off (budget 0); 2.5 Pro cannot (min 128). Gemini 3 models
// take the effort tiers (the adapter's thinkingBudget is accepted there for
// backward compatibility) but cannot switch thinking off, and Google steers
// away from exact budgets on them, so they get no budget control. Gemma rows
// on the same platform match nothing: they get no thinkingConfig at all.
const GEMINI_RULES: Array<{ pattern: RegExp; control: ReasoningControl }> = [
  { pattern: /^(models\/)?gemini-2\.5-flash-lite/, control: { efforts: ALL, thinkingBudget: { min: 512, max: 24576 } } },
  { pattern: /^(models\/)?gemini-2\.5-flash/, control: { efforts: ALL, thinkingBudget: { min: 1, max: 24576 } } },
  { pattern: /^(models\/)?gemini-2\.5-pro/, control: { efforts: NO_OFF, thinkingBudget: { min: 128, max: 32768 } } },
  { pattern: /^(models\/)?gemini-3/, control: { efforts: NO_OFF } },
];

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
    control = GEMINI_RULES.find(rule => rule.pattern.test(modelId))?.control;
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
