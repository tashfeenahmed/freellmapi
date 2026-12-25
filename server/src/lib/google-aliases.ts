// Documented Google Gemini API deprecation redirects (see #2622):
// https://ai.google.dev/gemini-api/docs/deprecations
// The old IDs still accept requests, but Google routes them to the target
// model on its side. Keep explicit IDs untouched for existing profiles and use
// this map only to surface the effective target and deduplicate automatic
// fallback selection within the Google platform.
export const GOOGLE_MODEL_REDIRECTS: Readonly<Record<string, string>> = {
  'gemini-3.5-flash': 'gemini-3.6-flash',
  'gemini-3.7-flash': 'gemini-3.8-flash',
  'gemini-2.5-flash': 'gemini-3.5-flash-lite',
};

/**
 * Returns the effective target model ID when `platform` is `'google'` and
 * `modelId` is a known redirected alias; otherwise `undefined`.
 */
export function resolveEffectiveModelId(
  platform: string,
  modelId: string,
): string | undefined {
  if (platform !== 'google') return undefined;
  return GOOGLE_MODEL_REDIRECTS[modelId];
}

/**
 * Canonical deduplication key for automatic fallback within a provider.
 * For Google redirected aliases, both source and target map to the same key.
 */
export function effectiveGoogleTarget(
  platform: string,
  modelId: string,
): string | undefined {
  if (platform !== 'google') return undefined;
  return GOOGLE_MODEL_REDIRECTS[modelId] ?? modelId;
}
