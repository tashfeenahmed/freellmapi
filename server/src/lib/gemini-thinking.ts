// Gemini thinking controls per model family. Shared by the Google adapter
// (to keep a client-supplied thinking budget inside what the model accepts)
// and by lib/reasoning-control.ts (what the Playground offers). Kept free of
// provider imports so both can use it without an import cycle.

import type { ReasoningEffort } from './sampling-params.js';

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

/** The controls a Gemini model is known to honor, or undefined. */
export function geminiReasoningControl(modelId: string): ReasoningControl | undefined {
  return GEMINI_RULES.find(rule => rule.pattern.test(modelId))?.control;
}

/**
 * The thinking budget to send for a client-supplied `reasoning.max_tokens`.
 * API clients built for other gateways send arbitrary values here, and Gemini
 * answers an out-of-range budget with a 400, so the value is fitted to the
 * model: ignored (undefined) when the model has no known budget range, 0 only
 * when the model can switch thinking off, otherwise clamped into the range.
 */
export function fitGeminiThinkingBudget(modelId: string, budget: number): number | undefined {
  const control = geminiReasoningControl(modelId);
  const range = control?.thinkingBudget;
  if (!control || !range) return undefined;
  if (budget === 0) return control.efforts.includes('none') ? 0 : range.min;
  return Math.min(range.max, Math.max(range.min, budget));
}
