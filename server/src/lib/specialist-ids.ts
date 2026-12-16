export const isToolcallDecision = (platform: string | undefined, model: string) =>
  ((platform === 'openrouter' || platform === 'kilo') && model === 'scaledown/toolcall:free') ||
  (platform === 'kilo' && model === 'scaledown/toolcall-fast:free');

export const cohereTranslationModels = {
  'command-a-translate-08-2025': 'translation',
  'north-small-translate-09-2026': 'translation',
} as const;
