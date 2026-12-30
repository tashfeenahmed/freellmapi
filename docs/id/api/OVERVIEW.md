[English](../../en/api/OVERVIEW.md) · **Bahasa Indonesia**

# Domain API — Ringkasan & Indeks File

Domain ini mendokumentasikan permukaan HTTP OpenAI-compatible FreeLLMAPI dan shim Anthropic/Gemini-nya. [`README.md`](../README.md) dan [`OVERVIEW.md`](../OVERVIEW.md) root mengindeksnya sebagai kontrak eksternal gateway.

## Indeks File

| File | Scope |
|------|-------|
| [`01-rest-api.md`](01-rest-api.md) | Endpoint OpenAI-compatible (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/models`, streaming, tool calling, vision, video, Gemini grounding, response headers), permukaan Messages Anthropic (`/v1/messages`), API anggaran tier-free yang didedupkan per pool (`/api/free-tier`), dan API backup (`/api/backups`). |
| [`02-idempotency.md`](02-idempotency.md) | `Idempotency-Key` pada `POST /v1/chat/completions` non-streaming — `replay` vs `409 conflict` vs `miss`, komposisi fingerprint (`model`+`messages`+`temperature`/`top_p`/`max_tokens`/`tools`/`tool_choice` + opsi generasi lain), penghashan SHA-256, non-streaming saja, in-flight TIDAK didedupkan (95bc46f), jendela 24 jam `IDEMPOTENCY_TTL_MS`, `X-Routed-Via: idempotency`, contoh retry curl. Sumber: `server/src/services/idempotency.ts`, `proxy.ts:2488-2533`. |
| [`CHANGELOG.md`](CHANGELOG.md) | Riwayat revisi dokumentasi domain ini, ditanam dari commit yang relevan API. |

## Navigasi

- ← [Documentation root](../README.md)
- Referensi API: [`01-rest-api.md`](01-rest-api.md) · [`02-idempotency.md`](02-idempotency.md)

## Terkait

- [../clients/](../clients/) — Resep integrasi coding-agent yang mengonsumsi API ini.
- [../compression/](../compression/) — Kompresi sisi permintaan (`X-FreeLLM-Compress`) yang terlihat pada respons API.
- [../architecture/](../architecture/) — Internals router, scoring, dan streaming di balik endpoint-endpoint ini.