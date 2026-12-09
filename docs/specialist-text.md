# Specialist text API

Translation (OVH, Cohere, Tanod, Blaze, Cloudflare and xKiro models) and summarization (OVH) are explicit tasks. They are not general chat models and do not take part in automatic chat fallback. Availability follows your signed catalog tier.

Use your local inference key as a Bearer token. GET /v1/text/models lists the enabled specialists and their task. POST /v1/text/translate with JSON containing model, input, source_language and target_language (for example en and fr). POST /v1/text/summarize takes model and input. Use the exact model ID from the list. Both return model, task and output. On OVH models, set stream to true to receive upstream chat-completion SSE instead; the other translation models answer 400 to stream true. Profiles requiring a system prompt cannot call these fixed-task endpoints.

Each call that reaches a provider is in the request history with the type translation or summarization. Calls that use a provider key count toward the monthly caps of that key and toward /v1/usage. All providers, OVH included, use your outbound proxy settings.
