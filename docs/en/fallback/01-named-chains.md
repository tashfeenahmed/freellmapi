**English** · [简体中文](../../zh-cn/fallback/01-named-chains.md)

# Named Fallback Chains

> **Source:** `server/src/services/router.ts` (`activeChainOrThrow`, `resolveRoutingChain`), `server/src/services/profile-models.ts` (`getActiveProfileId`, `ensureModelInProfiles`, `ensureAllModelsInProfiles`), `server/src/routes/fallback.ts`, `server/src/routes/profiles.ts`

A *fallback chain* is the ordered set of models the router may try for a request. One chain is **active** at a time; `plain auto` always follows the active chain. Chains are stored in two places, depending on whether the install uses named profiles:

- **No profiles (legacy install):** the global `fallback_config` table.
- **Named profiles:** the `profiles` table plus a `profile_models` row per chained model, with `priority` and `enabled` per row.

Create, rename, delete, and switch the active chain on the dashboard's **Models → Chat models** page. A profile name uses Latin letters, digits, hyphens and underscores (max 20 chars) and may not collide with the reserved routing words (`auto`, `smart`, `fast`, `cheap`, `budget`, `intelligence`, `speed`, `active`, `default`).

## Lifecycle: the empty-chain refusal

When a named profile is the active chain, `auto` is **not** a free pass over the whole catalog. The router resolves the active chain and, if it has no enabled models, **throws a client-facing `400`** rather than silently falling back to the global table:

```
The active fallback chain '<name>' has no enabled models.
Enable models for it on the Models page, switch the active chain,
or name another one with "auto:<chain>".
```

This refusal only triggers when a profile is active. A legacy install with no profiles keeps the ordinary "all models exhausted" path — the router runs the (possibly empty) global chain and returns a normal exhaustion error. The point: an empty chain must *mean* "nothing allowed", not "everything allowed". See [Commits](#commits) for the history.

`activeChainOrThrow` (`router.ts`) is the single chokepoint: `auto`, an empty `auto:` suffix, and a blank model string all route through it. `GET /api/fallback` and `/token-usage` (`server/src/routes/fallback.ts`) apply the same rule: once a profile is active, they read its `profile_models` rows, even when there are none.

## `auto:<name>` in `GET /v1/models`

Every custom routing profile is advertised to clients as a discoverable model id `auto:<name>` (`cc1e985`). `GET /v1/models` lists each named chain with its max context and availability, alongside the plain OpenAI-shaped catalog and the Claude family discovery ids. A client can switch chains per request by sending `model="auto:coding"` — no dashboard change, no key rotation. An unknown chain name returns a clear `400` instead of silently using the active chain.

Because the named-chain rows come from `profile_models` (not the global `fallback_config`), two installs can run entirely different model sets through the same unified key — the chain is selected by the request's `model` field, not by the account.

## Catalog sync and curated chains

A profile created on the dashboard defaults to **"Start empty"** — its `profile_models` set begins empty, and it opts out of catalog-sync backfill. A profile created without `empty: true` (the `POST /api/profiles` default) copies the default chain (or `sourceProfileId`) and gets `auto_include_new_models = 1`. This is the whole point of a named chain: the operator hand-picks "these three models, in this order" and the gateway stops guessing.

The `profiles.auto_include_new_models` flag (`b3bf20f`) controls the exception:

- **`auto_include_new_models = 0` (set by "Start empty"):** catalog sync never refills the chain. The chain stays exactly what the operator put in it. Disable this on a curated coding/vision chain so a newly-discovered model can't silently appear in it.
- **`auto_include_new_models = 1`:** every newly synced model is appended to the chain (next priority, inheriting the model's global `enabled` state). Use this on a "catch-all" profile that should grow with the catalog.

Sync runs `ensureModelInProfiles` / `ensureAllModelsInProfiles` (`server/src/services/profile-models.ts`), which only touch profiles with the flag set — curated chains are never touched.

## Keyword rules

A custom chain can fill itself by model name (#1868). Set the rule on the dashboard (the filter button on the chain row), or with `PUT /api/profiles/:id`:

```json
{ "include_keywords": "coder, devstral", "exclude_keywords": "mini" }
```

- Words are comma-separated, case-insensitive substrings of the model id. No regex. At most 20 words, each at most 40 characters. `null` or `""` clears a rule.
- **On save**, every catalog model that matches is switched on in the chain: a missing row is appended, a row that is off is switched on. A model that a retirement switched off stays off. The dashboard previews these models before you save.
- **On catalog sync**, a new model that matches joins the chain (`ensureAllModelsInProfiles` / `ensureModelInProfiles`). A model that is already in the chain keeps its row, so a model you switched off by hand stays off.
- A rule narrows `auto_include_new_models`: a chain with a rule gets only the matching models, even when it follows the catalog. A chain without a rule behaves as before.
- Built-in chains cannot have a rule (`403`).

## Per-row enable / disable

`PUT /api/fallback` upserts the rows it is sent into the active chain (rows it does not name are left as they are), and the **Enable all / Disable all** actions (`b3bf20f`) flip every row at once. The router skips disabled rows when it ranks a chain (`router.ts` filters on `enabled`). In `GET /api/fallback`, a catalog model the chain does not name is listed switched off and ranked after every row the chain names. This is what makes a hand-built ("start empty") chain usable at all: the page renders as the whole catalog, with only the rows you added switched on.

## Notes, not the global table

`fallback_config` is now **only** the chain for an install that has no profiles. As soon as a profile exists, its `profile_models` is authoritative and the global table is bypassed. Treating the global table as a fallback for an empty `profile_models` set is exactly the bug `e852ff1` fixed — before that, a freshly-created "Start empty" profile rendered the whole catalog as enabled, because every consumer read zero rows as "no chain configured" and quietly fell through to `fallback_config`.

## Commits

| Commit | Change |
|--------|--------|
| `e852ff1` | **A fallback chain means itself, empty or not.** `activeChainOrThrow` returns the active profile's chain even when it has no enabled rows, instead of falling through to the global `fallback_config`. An empty curated chain now refuses with `400` rather than silently routing over the whole catalog. |
| `b3bf20f` | **Let a hand-built chain stay that hand-built.** Chains can start empty; the new `auto_include_new_models` flag keeps catalog sync from refilling curated chains; the routing table gets Enable all / Disable all. Closes #895. |
| `8bb2004` | **Named chain manager on the Fallback page.** Collapsed accordion for creating, renaming and deleting named chains, surfacing the `auto:<name>` id clients send. Refs #895 #960. |
| `cc1e985` | **List named chains as `auto:<name>` models.** Every custom routing profile shows up in `GET /v1/models` as `auto:<name>` with its max context and availability. Refs #895 #880 #960. |
