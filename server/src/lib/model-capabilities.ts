// Documented capabilities of well-known model families (#2260).
//
// `supportsVision` / `supportsTools` on a catalog row are per platform+model:
// a relay can strip images or tools even when the model behind it has them,
// so a catalog `false` stays the last word for that row. Up to now a catalog
// row could not say "nobody checked": new rows were written with false/false,
// and the router then never sends image or tool requests to them.
//
// A catalog row may now leave a flag out (or send null) to mean "unknown".
// Only then does the app fill the flag from this table, and only with `true`
// where the vendor documents the capability for that exact model. Anything
// not in the table stays off. A wrong `true` sends image or tool requests to a
// model that fails them, which is worse than a wrong `false`, so the table is
// deliberately narrow: exact ids, no fine-tunes, no guesses from a name.
//
// Older apps read a missing/null flag as false, which is what they did before,
// so a catalog can use "unknown" without breaking them.

interface CapabilityFamily {
  /** Matched against modelIdentity(modelId), anchored at both ends. */
  pattern: RegExp;
  vision?: true;
  tools?: true;
  /** Vendor documentation or official model card for this family. */
  source: string;
}

// Keep every entry backed by the vendor's own page. Add a family only when
// that page states the capability for the exact ids the pattern matches.
export const DOCUMENTED_CAPABILITY_FAMILIES: readonly CapabilityFamily[] = [
  // Anthropic: "All current models support text and image input ... vision, and tool use."
  { pattern: /^claude-(opus|sonnet|haiku)-4(?:[.-][1-8])?(?:-\d{8})?$/, vision: true, tools: true, source: 'https://platform.claude.com/docs/en/models/overview' },
  { pattern: /^claude-(opus|sonnet|haiku|fable)-5(?:[.-][0-5])?$/, vision: true, tools: true, source: 'https://platform.claude.com/docs/en/models/overview' },
  // OpenAI: input modalities text+image, features image_input + function_calling.
  { pattern: /^gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?$/, vision: true, tools: true, source: 'https://developers.openai.com/api/docs/models/gpt-4o' },
  { pattern: /^gpt-4\.1(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/, vision: true, tools: true, source: 'https://developers.openai.com/api/docs/models/gpt-4.1' },
  { pattern: /^gpt-5(?:\.[1-4])?(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/, vision: true, tools: true, source: 'https://developers.openai.com/api/docs/models/gpt-5.4-nano' },
  { pattern: /^gpt-oss-(?:20b|120b)$/, tools: true, source: 'https://openai.com/index/introducing-gpt-oss/' },
  // Google Gemini chat models (not -image, -tts, -live, -embedding, robotics).
  { pattern: /^gemini-(?:2\.5|3|3\.[1-8])-(?:pro|flash|flash-lite)(?:-preview(?:-\d{2}-\d{4})?)?$/, vision: true, tools: true, source: 'https://ai.google.dev/gemini-api/docs/function-calling' },
  { pattern: /^gemini-(?:pro|flash|flash-lite)-latest$/, vision: true, tools: true, source: 'https://ai.google.dev/gemini-api/docs/function-calling' },
  // Gemini 4: the models page lists image input; function calling is not stated there.
  { pattern: /^gemini-4-(?:carbon|neon|hydrogen)$/, vision: true, source: 'https://aistudio.google.com/docs/models' },
  // Gemma 4 card: "All models support image inputs", "Native support for structured tool use".
  { pattern: /^gemma-4-(?:e2b|e4b|26b-a4b|31b)-it$/, vision: true, tools: true, source: 'https://huggingface.co/google/gemma-4-31B-it' },
  // Gemma 3: 4B/12B/27B take images (1B is text only). No native tool API.
  { pattern: /^gemma-3-(?:4b|12b|27b)-it$/, vision: true, source: 'https://ai.google.dev/gemma/docs/core' },
  // Meta Llama 4 (Cloudflare model page: Vision yes, Function calling yes).
  { pattern: /^llama-4-(?:scout-17b-16e|maverick-17b-128e)-instruct(?:-fp8)?$/, vision: true, tools: true, source: 'https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/' },
  { pattern: /^llama-3\.(?:1-(?:8b|70b|405b)|3-70b)-instruct$/, tools: true, source: 'https://www.llama.com/docs/model-cards-and-prompt-formats/llama3_3/' },
  // Mistral model pages: input text+image, Function Calling feature.
  { pattern: /^ministral-(?:3|8|14)b-(?:2512|latest)$/, vision: true, tools: true, source: 'https://docs.mistral.ai/models/ministral-3-14b-25-12' },
  { pattern: /^mistral-small-(?:2503|2506)$/, vision: true, tools: true, source: 'https://docs.mistral.ai/models/mistral-small-3-2-25-06' },
  { pattern: /^mistral-medium-(?:2505|2508|3-5|latest)$/, vision: true, tools: true, source: 'https://docs.mistral.ai/models/mistral-medium-3-5-26-04' },
  { pattern: /^mistral-large-2512$/, vision: true, tools: true, source: 'https://docs.mistral.ai/models/mistral-large-3-25-12' },
  { pattern: /^codestral-(?:2508|latest)$/, tools: true, source: 'https://docs.mistral.ai/models/codestral-25-08' },
  { pattern: /^devstral-(?:2512|latest|medium-latest)$/, tools: true, source: 'https://docs.mistral.ai/models/devstral-2-25-12' },
  { pattern: /^(?:open-)?mistral-nemo(?:-2407)?$/, tools: true, source: 'https://docs.mistral.ai/capabilities/function_calling/' },
  // Qwen open-weight cards: "Causal Language Model with Vision Encoder" + tool calling.
  { pattern: /^qwen3\.[568]-(?:0\.8b|2b|4b|9b|27b|35b-a3b|122b-a10b|397b-a17b)$/, vision: true, tools: true, source: 'https://huggingface.co/Qwen/Qwen3.6-27B' },
  { pattern: /^qwen3-vl-(?:\d+b|\d+b-a\d+b)-(?:instruct|thinking)$/, vision: true, tools: true, source: 'https://huggingface.co/Qwen/Qwen3-VL-235B-A22B-Instruct' },
  { pattern: /^qwen2\.5-vl-(?:3b|7b|32b|72b)-instruct$/, vision: true, source: 'https://huggingface.co/Qwen/Qwen2.5-VL-72B-Instruct' },
  { pattern: /^qwen3-(?:\d+b|\d+b-a\d+b)(?:-instruct-2507|-thinking-2507)?$/, tools: true, source: 'https://qwen.readthedocs.io/en/latest/framework/function_call.html' },
  { pattern: /^qwen3-coder-(?:30b-a3b|480b-a35b)-instruct$/, tools: true, source: 'https://huggingface.co/Qwen/Qwen3-Coder-480B-A35B-Instruct' },
  { pattern: /^qwen3-next-80b-a3b-(?:instruct|thinking)$/, tools: true, source: 'https://huggingface.co/Qwen/Qwen3-Next-80B-A3B-Instruct' },
  // DeepSeek: Tool Calls on every API model; V4 Pro has no image input.
  { pattern: /^deepseek-(?:v3|v3-0324|v3\.1|v3\.2|v4-pro|v4-flash|v4\.1-flash)$/, tools: true, source: 'https://api-docs.deepseek.com/quick_start/pricing' },
  // Zhipu GLM: GLM-4.5/4.6/4.7 function calling; the V models add image input.
  { pattern: /^glm-4\.(?:5|6|7)(?:-air|-flash)?$/, tools: true, source: 'https://docs.z.ai/guides/capabilities/function-calling' },
  { pattern: /^glm-4\.(?:5|6)v(?:-flash)?$/, vision: true, tools: true, source: 'https://huggingface.co/zai-org/GLM-4.6V-Flash' },
  // Moonshot Kimi K2 family: tool calling; K2.6 adds image input.
  { pattern: /^kimi-k2(?:-instruct(?:-0905)?|-thinking|-0905)?$/, tools: true, source: 'https://huggingface.co/moonshotai/Kimi-K2-Instruct' },
  { pattern: /^kimi-k2\.6$/, vision: true, tools: true, source: 'https://huggingface.co/moonshotai/Kimi-K2.6' },
  // Cohere Command: tool use on the R / R+ / R7B / A releases.
  { pattern: /^command-(?:r-08-2024|r-plus-08-2024|r7b-12-2024|a-03-2025)$/, tools: true, source: 'https://docs.cohere.com/docs/tool-use-overview' },
];

/**
 * The model identity a platform row serves, for matching against the table:
 * lower-cased, without the platform's routing prefix (`@cf/vendor/`,
 * `vendor/`), a variant suffix after `:` (`:free`, `:fp8`) or a trailing
 * `-free`. Community uploads (`community/<user>/...`) never match.
 * Deliberately nothing looser: `qwen3-5-9b` is not `qwen3.5-9b`.
 */
export function modelIdentity(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  // A community upload is somebody's own deployment, not the vendor model,
  // whatever its last segment says. Keep the path so nothing matches.
  if (/(?:^|\/)community\//.test(id)) return id;
  const slash = id.lastIndexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  const colon = id.indexOf(':');
  if (colon >= 0) id = id.slice(0, colon);
  return id.replace(/-free$/, '');
}

export interface DocumentedCapabilities {
  vision: boolean;
  tools: boolean;
}

/** What the vendor documents for this model id (false = not in the table). */
export function documentedCapabilities(modelId: string): DocumentedCapabilities {
  const identity = modelIdentity(modelId);
  let vision = false;
  let tools = false;
  for (const family of DOCUMENTED_CAPABILITY_FAMILIES) {
    if (!family.pattern.test(identity)) continue;
    if (family.vision) vision = true;
    if (family.tools) tools = true;
  }
  return { vision, tools };
}

/**
 * The stored 0/1 for one capability flag of a catalog row. An explicit
 * boolean from the catalog always wins (a relay may really strip tools or
 * images); only a missing/null flag falls back to the documented value.
 */
export function resolveCapabilityFlag(catalogValue: boolean | null | undefined, documented: boolean): 0 | 1 {
  if (typeof catalogValue === 'boolean') return catalogValue ? 1 : 0;
  return documented ? 1 : 0;
}

/** Both flags of a catalog chat row, resolved as resolveCapabilityFlag does. */
export function resolveCatalogCapabilities(row: {
  modelId: string;
  supportsVision?: boolean | null;
  supportsTools?: boolean | null;
}): { supportsVision: 0 | 1; supportsTools: 0 | 1 } {
  const needsTable = typeof row.supportsVision !== 'boolean' || typeof row.supportsTools !== 'boolean';
  const documented = needsTable ? documentedCapabilities(row.modelId) : { vision: false, tools: false };
  return {
    supportsVision: resolveCapabilityFlag(row.supportsVision, documented.vision),
    supportsTools: resolveCapabilityFlag(row.supportsTools, documented.tools),
  };
}
