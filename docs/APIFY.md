# Apify video, images and embeddings

In **Keys**, add your [Apify token](https://console.apify.com/settings/integrations) and sync the catalog. The adapter calls community-maintained Actors on your own Apify account; prompts are sent to the selected Actor for generation.

| Model ID | Actor | Supported preset |
| --- | --- | --- |
| `lightricks/ltx-2-fast` | [LTX Video Generator](https://apify.com/pnda/ltx-video-generator) | Video: 6 seconds, 16:9, 1080p |
| `kwaivgi/kling-v2.5-turbo-pro` | [Kling Video Generator](https://apify.com/pnda/kling-video-generator) | Video: 5 seconds, 16:9 |
| `bytedance/seedance-1-pro-fast` | [AI Video Generator](https://apify.com/pnda/ai-video-generator) | Video: 2 seconds, 480p, Actor-chosen aspect ratio |
| `wan-video/wan-2.2-fast` | [Wan Video Generator](https://apify.com/pnda/wan-video-generator) | Video: 5 seconds, 480p, Actor-chosen aspect ratio |
| `LTX-2.5` | [LTX Video Generator (deAPI)](https://apify.com/deapi/ltx-video-generator) | Video: 5 seconds, 16:9 |
| `black-forest-labs/flux-schnell` | [FLUX Image Generator](https://apify.com/pnda/flux-image-generator) | Image: one PNG at the Actor's default size |
| `nomic-embed-text-v1.5` | [Vector Embeddings Generator](https://apify.com/mhamas/vector-embeddings-generator) | Text embeddings: 768 dimensions, pinned Actor build |

For embeddings, send `model: "apify/nomic-embed-text-v1.5"` and a string or array of strings to `/v1/embeddings`. Use `input_type: "query"` when searching an index; documents are the default. Input text is sent to the community Actor and stored in the run on your Apify account. The adapter verifies its pricing and requests limited permissions before submission. Each run draws from the same monthly credit as the media routes.

For video, POST a model ID and a `prompt` to `/v1/videos/generations`. A successful response contains the MP4 bytes. Use a client timeout of at least six minutes. Other durations, image input, audio and seeds are rejected. `aspect_ratio` is accepted only as `16:9` on the routes that list it, and is rejected for Seedance and Wan.

For images, POST `black-forest-labs/flux-schnell` and a `prompt` to `/v1/images/generations`. The PNG is returned inline as `b64_json`. `n` other than 1 and any `size` are rejected.

Each `pnda` Actor advertises one generation per Free account per month; after that the request fails with HTTP 429. Each run consumes part of the **shared Apify monthly credit**; it is not an additional cash grant. Before submission the adapter checks that the account is Free, non-paying, and capped at no more than $5 per month, with enough remaining credit for the route's per-run ceiling. It sets that per-run spending ceiling and requests limited Actor permissions. Checking an API key does not start a run.
