# Apify video

In **Keys**, add your [Apify token](https://console.apify.com/settings/integrations) and sync the catalog. The adapter calls two community-maintained Actors on your own Apify account; prompts are sent to the selected Actor for generation.

| Model ID | Actor | Supported text-to-video preset |
| --- | --- | --- |
| `lightricks/ltx-2-fast` | [LTX Video Generator](https://apify.com/pnda/ltx-video-generator) | 6 seconds, 16:9, 1080p |
| `kwaivgi/kling-v2.5-turbo-pro` | [Kling Video Generator](https://apify.com/pnda/kling-video-generator) | 5 seconds, 16:9 |

POST a model ID and a `prompt` to `/v1/videos/generations`. A successful response contains the MP4 bytes. Use a client timeout of at least six minutes. Unsupported durations, image input, audio, seeds and portrait output are rejected for these routes.

Each Actor advertises one generation per Free account per month. Each run consumes part of the **shared Apify monthly credit**; it is not an additional cash grant. Before submission the adapter checks that the account is Free, non-paying, and capped at no more than $5 per month, with enough remaining credit. It sets a per-run spending ceiling and requests limited Actor permissions. Checking an API key does not start a run.
