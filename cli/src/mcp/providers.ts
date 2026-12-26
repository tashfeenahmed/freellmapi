// The providers the setup MCP suggests first, best start first. A short list on
// purpose: a new user needs three to five keys, and the dashboard lists all the
// others. Every `url` must match the dashboard's (providers.test.ts checks).
// The notes repeat what each provider says about its free tier; see
// https://freellmapi.co/free-llm-api-no-credit-card for the sources.

export interface SuggestedProvider {
  platform: string;
  name: string;
  url: string;
  note: string;
}

export const SUGGESTED_PROVIDERS: SuggestedProvider[] = [
  {
    platform: 'google',
    name: 'Google AI Studio',
    url: 'https://aistudio.google.com/apikey',
    note: 'Gemini and Gemma models, good with tools. Sign in with a Google account; no card in the signup steps. On the free tier Google can use prompts to improve its products.',
  },
  {
    platform: 'groq',
    name: 'Groq',
    url: 'https://console.groq.com/keys',
    note: 'Very fast open models. No card in the signup steps.',
  },
  {
    platform: 'electronhub',
    name: 'ElectronHub',
    url: 'https://app.electronhub.ai',
    note: 'One of the largest sets of free models, many with tools. All of them share one weekly credit.',
  },
  {
    platform: 'nvidia',
    name: 'NVIDIA NIM',
    url: 'https://build.nvidia.com/settings/api-keys',
    note: 'Large open models. Needs an NVIDIA Developer account; the terms allow trial use, not production.',
  },
  {
    platform: 'openrouter',
    name: 'OpenRouter',
    url: 'https://openrouter.ai/keys',
    note: 'Models ending in ":free". No card; 50 requests a day in total.',
  },
  {
    platform: 'cloudflare',
    name: 'Cloudflare Workers AI',
    url: 'https://dash.cloudflare.com',
    note: '10,000 free neurons a day. The form also asks for the Cloudflare account ID.',
  },
  {
    platform: 'cohere',
    name: 'Cohere',
    url: 'https://dashboard.cohere.com/api-keys',
    note: 'Free, rate-limited trial keys. Not for commercial use.',
  },
];
