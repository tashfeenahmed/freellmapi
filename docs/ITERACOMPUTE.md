# IteraCompute

IteraCompute uses `https://api.iteracompute.com/v1`, with Bearer API-key
authentication, on the OpenAI chat-completions shape. Add a key in the
dashboard or import `ITERACOMPUTE_API_KEY` from an environment file.

- Chat and SSE: `POST /chat/completions`, OpenAI request/response shape.
- Public model list, no key needed: `GET /models` returns every model with
  `is_free` and per-1M-token prices. Credentials are ignored on this endpoint
  (a bogus `Authorization` header still returns `200`, verified live
  2026-10-22), so it is NOT a credential probe.
- Key validation is off (`supportsKeyValidation === false`): the only
  authenticated endpoint is `/chat/completions`, and every request reserves
  against the account allowance before settling. A health
  probe would burn user quota, so validity is proven by the first served
  request instead; a bogus key fails at request time with `401
  authentication_error invalid_api_key` (verified live 2026-10-22).

## No free offer for new accounts, checked 2026-12-25

The free monthly allowance (30M tokens on `qwen/qwen3.8-27b`) has ended and that
model is retired. New accounts get three test calls inside the IteraCompute
console. Some older accounts keep an allowance because of earlier top-ups, so
saved keys still work here, but the dashboard no longer offers the provider for
new keys (#2619).

Model rows are published only through the signed Oracle catalog. No seeds,
model-discovery enrollment, or database migration bypasses the existing
Premium-now / Free-after-30-days release gate.

Sources:

- <https://iteracompute.com/free/>
- <https://iteracompute.com/changelog/>
- issues #1649 and #2619
