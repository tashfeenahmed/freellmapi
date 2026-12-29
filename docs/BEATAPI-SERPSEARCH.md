# BeatAPI decisions and SerpSearch

These integrations add credential and request handling only. Model/engine rows
are delivered by the signed catalog, retaining Premium access immediately and
Free access after the existing 30-day promotion gate. No bundled seeds or
release-gate changes are included.

## BeatAPI

- Add a `beatapi` key in the dashboard, or import `BEATAPI_API_KEY`.
- JEV decision requests use `POST https://api.beatapi.io/v1/systemone` with
  Bearer authentication and `{ model, state, questions }`.
- The adapter supports the existing decision question types: `choice`, `noul`,
  and `score`. It does not expose chat or JEV image-box questions.
- Validation uses authenticated `GET /v1/models`, never inference.
- `jev-1.13-free` and `jev-1.14-free` returned valid decisions in live tests on
  October 18, 2026. BeatAPI retired both free IDs on November 5, 2026; its
  current docs say requests naming them no longer succeed, without specifying
  an HTTP status. Paid `jev-1.14` and `jev-1.13` remain available at $0.0441
  per 1M input tokens, with no output charge, and require a sufficient balance.
  HTTP 402 `insufficient_credits` means the balance is zero or below the call
  cost; HTTP 404 `not_found` means an unknown model. Free text models are
  separate IDs and remain listed (#2614).
- Response model identity and typed answers are checked. HTTP rate limits and
  stated retry hints use the existing decision router's cooldown/failover.

Sources: [decision API](https://beatapi.io/docs/decisions),
[free-model terms](https://beatapi.io/docs/free-models),
[pricing](https://beatapi.io/pricing).

## SerpSearch

- Add a `serpsearch` key under search providers, or import `SERPSEARCH_API_KEY`.
- Bearer-authenticated `GET https://api.serpsearch.com/api/v1/search?query=...`
  maps organic results to the unified search response. `topic: "news"` uses
  `/api/v1/news` and flattens article groups. It does not invent summaries or
  convert image/video search into generation models.
- The Free plan shares 1,000 requests/month across endpoints, without a card;
  live response headers confirmed the allowance and one request/second.
- SerpSearch keys are never validated with a request (#1599). It has no
  account or usage endpoint, so the only possible check was a search with no
  query. SerpSearch revoked free accounts over those empty searches, and its
  maintainer asked that we send none. A new key shows as unchecked until its
  first real search succeeds. A 401/403 on a real search benches the key.
  "Check now" sends nothing for SerpSearch.
- The adapter follows the existing no-hits fallback policy and result limit.
  It does not paginate automatically or consume extra credits to fill results.

Sources: [API documentation](https://serpsearch.com/docs),
[pricing](https://serpsearch.com/pricing), [FAQ](https://serpsearch.com/faq).
