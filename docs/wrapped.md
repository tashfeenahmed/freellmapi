# FreeLLMAPI Wrapped

FreeLLMAPI Wrapped is a rolling 30-day or 90-day usage retrospective exposed in the Analytics dashboard as a shareable `1080x1920` PNG card.

---

## 1. Data Flow and Files

```text
AnalyticsPage.tsx
  ├─ GET /api/analytics/wrapped/status  ──▶ server/src/routes/analytics.ts
  │                                          └─ getWrappedStatus() (server/src/lib/wrapped-status.ts)
  └─ (when active) "Wrapped" button -> WrappedDialog.tsx
        └─ GET /api/analytics/wrapped?range=30d|90d
              └─ server/src/routes/analytics.ts
                   ├─ readAggregateSince()      ──▶ SQLite `request_hourly`
                   ├─ rawEarliest / topModels   ──▶ SQLite `requests` + `api_keys` + `models`
                   ├─ allProviders              ──▶ SQLite `requests`
                   └─ classifyWrappedGenre()    ──▶ server/src/lib/wrapped-genre.ts
                                                     └─ server/src/lib/wrapped-config.ts
        └─ drawWrapped(canvas, data) ──▶ client/src/lib/wrapped-canvas.ts
              └─ /favicon.svg + document.fonts.ready -> 1080x1920 PNG (Download / Web Share)
        └─ WrappedPlayer.tsx (inside card wrapper) -> compact top-right CD + marquee bar (hidden YouTube playlist audio; excluded from PNG)
```

### Files
- **Server**
  - `server/src/lib/wrapped-config.ts` — `WRAPPED_GENRE_THRESHOLDS` and `WRAPPED_GENRE_NAMES`
  - `server/src/lib/wrapped-genre.ts` — pure `classifyWrappedGenre()` function
  - `server/src/lib/wrapped-status.ts` — `getWrappedStatus()` (`WRAPPED_ENABLED`, `WRAPPED_START`, `WRAPPED_END`)
  - `server/src/lib/wrapped.ts` — `WrappedRange`, `WrappedRankedItem`, `WrappedResponse` types
  - `server/src/routes/analytics.ts` — `GET /api/analytics/wrapped/status` and `GET /api/analytics/wrapped` (mounted behind `requireAuth` in `server/src/app.ts`)
- **Client**
  - `client/src/lib/wrapped-canvas.ts` — `drawWrapped()`, `formatCompactNumber()`, `formatWrappedDateRange()`, `truncateText()`
  - `client/src/lib/wrapped-music.ts` — `WRAPPED_PLAYLIST_ID` (`PLIHuW1KWrO70`), `ensureYouTubeIframeApi()`, and `pickRandomPlaylistIndex()`
  - `client/src/components/wrapped-player.tsx` — compact top-right CD + marquee bar (`128px`/`148px`, vertically centered with the header block inside the card wrapper)
  - `client/src/components/wrapped-dialog.tsx` — `WrappedDialog` (range toggle, canvas preview, card-scoped `WrappedPlayer`, loading/empty/error states, PNG download, `navigator.share`)
  - `client/src/pages/AnalyticsPage.tsx` — status query + conditional **Wrapped** button in `PageHeader`
  - `client/src/i18n/locales/*.json` — `analytics.wrapped.*` keys across all 60 locales
- **Tests**
  - `server/src/__tests__/lib/wrapped-genre.test.ts`
  - `server/src/__tests__/lib/wrapped-status.test.ts`
  - `server/src/__tests__/routes/analytics-wrapped.test.ts`
  - `client/src/lib/wrapped-canvas.test.ts`
  - `client/src/lib/wrapped-music.test.ts`
  - `client/src/components/wrapped-dialog.test.tsx`
  - `client/src/components/wrapped-player.test.tsx`

---

## 2. Field Sources and Calculations

All queries are bounded by `cutoff = getSinceTimestamp(range)` (UTC `'YYYY-MM-DD HH:MM:SS'`). `range` accepts `'30d'` or `'90d'` and defaults to `'90d'` for omitted or unrecognized values.

| Field | Source | Calculation |
| --- | --- | --- |
| `range` | Query param `range` | `'30d'` if `firstParam(req.query.range) === '30d'`, else `'90d'`. |
| `until` | Server clock | `new Date().toISOString()` (ISO-8601 UTC). |
| `since` | `requests` & `request_hourly` | Earliest timestamp actually found in the window: compares `MIN(created_at)` from `requests` and `MIN(hour)` from `request_hourly` (preferring the exact `requests` timestamp when both fall in the same hour), falling back to `cutoff` when empty; formatted as ISO-8601 UTC. |
| `totalRequests` | `request_hourly` | `COALESCE(SUM(total_requests), 0)` where `hour >= cutoff` (via `readAggregateSince`). |
| `tokens.input` | `request_hourly` | `COALESCE(SUM(input_tokens), 0)` where `hour >= cutoff`. |
| `tokens.output` | `request_hourly` | `COALESCE(SUM(output_tokens), 0)` where `hour >= cutoff`. |
| `tokens.total` | Derived | `tokens.input + tokens.output`. |
| `topModels` | `requests` + `api_keys` + `models` | Endpoint-safe join (`m.platform = r.platform AND m.model_id = r.model_id AND m.endpoint_scope = ENDPOINT_ID_SQL`), grouped by `r.model_id` (merging the same model across providers), `name = COALESCE(MAX(NULLIF(m.display_name, '')), r.model_id)`, `requests = COUNT(*)`, `tokens = COALESCE(SUM(r.input_tokens + r.output_tokens), 0)`, ordered by `requests DESC, tokens DESC, name ASC LIMIT 5`. |
| `topProviders` | `requests` | Grouped by `CASE WHEN r.platform = 'custom' THEN 'Custom' ELSE r.platform END`, ordered by `requests DESC, tokens DESC, name ASC`, sliced to top 5 in JS while keeping the full list for genre classification. |
| `genre` | Derived | `classifyWrappedGenre({ totalRequests, rawTotalRequests, topProvider, topModel, providerCount, tokens })`. |

---

## 3. Genre Formula & Worked Example

Rules are defined in `server/src/lib/wrapped-config.ts` and evaluated in priority order in `server/src/lib/wrapped-genre.ts` (**first match wins**). Shares use `shareDenominator = rawTotalRequests > 0 ? rawTotalRequests : totalRequests` (over **all** rows in the window, not only the top 5):

1. `totalRequests <= 0` → **Fresh Start**
2. `topProvider.requests / shareDenominator >= 0.70` → **Provider Loyalist**
3. `topModel.requests / shareDenominator >= 0.60` → **One-Model Devotee**
4. `providerCount >= 5` → **Free-Tier Explorer**
5. `tokens.output > tokens.input` → **Prolific Generator**
6. `tokens.input > 0 && tokens.input >= 5 * tokens.output` → **Context Devourer**
7. Otherwise → **Balanced Router**

### Worked Example

Suppose in the last `90d` a user sent **200 requests** across **6 providers** (`groq`: 90, `openrouter`: 40, `cerebras`: 30, `mistral`: 20, `google`: 12, `Custom`: 8), with top model `llama-3.3-70b` serving 100 requests, `tokens.input = 350_000`, `tokens.output = 120_000`:

1. `totalRequests <= 0`? `200 <= 0` → false.
2. `providerShare >= 0.70`? `90 / 200 = 0.45 < 0.70` → false.
3. `modelShare >= 0.60`? `100 / 200 = 0.50 < 0.60` → false.
4. `providerCount >= 5`? `6 >= 5` → **true** (evaluated over all 6 providers, even though `topProviders` returns only 5).
   - Result: `{ title: "Free-Tier Explorer", reason: "Routed requests across 6 providers." }`.

---

## 4. Retention (90-Day & Row-Limit Behaviour)

- **`request_hourly`** stores hourly rollups for headline totals (`totalRequests`, `tokens.input`, `tokens.output`, `tokens.total`) and is pruned on a rolling retention horizon (see `server/src/db/migrations/20260628_120000_request_aggregates.ts`).
- **`requests`** stores per-request rows used for `topModels` and `topProviders` and is bounded by `REQUEST_ANALYTICS_MAX_ROWS`.
- If raw rows were pruned while `request_hourly` buckets remain, `totalRequests`, `tokens`, and `since` still reflect the surviving `request_hourly` history, while `topModels` / `topProviders` reflect the retained `requests` rows.
- Turning Wrapped off or letting `WRAPPED_END` expire **never** deletes any rows from `requests` or `request_hourly`.

---

## 5. Privacy Rules

- **No custom endpoint leakage**: In `topProviders`, every row with `platform = 'custom'` is collapsed into `"Custom"`. `api_keys.base_url` and `api_keys.label` are never selected or returned.
- **No client/network PII**: `requests.client_ip`, `requests.client_user_agent`, and `api_keys.encrypted_key` are never queried or rendered.
- **Auth-gated**: Both `/api/analytics/wrapped` and `/api/analytics/wrapped/status` sit behind `requireAuth` on `analyticsRouter`.

---

## 6. Turning Wrapped On, Off, or Scheduling It

Controlled by environment variables read on the server by `getWrappedStatus()` (`server/src/lib/wrapped-status.ts`):

- `WRAPPED_ENABLED` (default `true`): Set to `false` (or `0`, `no`, `off`) to disable Wrapped.
- `WRAPPED_START` (optional, `YYYY-MM-DD`, UTC, inclusive): First UTC date Wrapped is active.
- `WRAPPED_END` (optional, `YYYY-MM-DD`, UTC, inclusive): Last UTC date Wrapped is active.

When inactive (disabled, outside `[WRAPPED_START, WRAPPED_END]`, or invalid date):
- `GET /api/analytics/wrapped/status` returns `{ active: false, ... }`.
- The **Wrapped** button on `AnalyticsPage` is hidden.
- `GET /api/analytics/wrapped` returns HTTP `404`.
- Invalid `YYYY-MM-DD` dates (or `WRAPPED_START > WRAPPED_END`) log a `console.warn` and keep the feature off.

---

## 7. Customizing Wrapped

- **Add or change a genre**: Edit `WRAPPED_GENRE_THRESHOLDS` / `WRAPPED_GENRE_NAMES` in `server/src/lib/wrapped-config.ts` and the evaluation order in `server/src/lib/wrapped-genre.ts`. Update `server/src/__tests__/lib/wrapped-genre.test.ts`.
- **Add or change a response field**: Update `WrappedResponse` in `server/src/lib/wrapped.ts`, the handler in `server/src/routes/analytics.ts`, `WrappedData` + `drawWrapped()` in `client/src/lib/wrapped-canvas.ts`, and tests.
- **Add or change a range**: Update the `range` check in `server/src/routes/analytics.ts` (`getSinceTimestamp` already supports `'24h' | '7d' | '30d' | '90d' | 'all'`), `WrappedRange` in `server/src/lib/wrapped.ts`, and `SegmentedControl` options in `client/src/components/wrapped-dialog.tsx`.
- **Change background, logo, or footer**:
  - Background bands & deterministic grain (`GRAIN_SEED`): `drawHolographicBackground()` in `client/src/lib/wrapped-canvas.ts`.
  - Centre logo: `DEFAULT_WRAPPED_LOGO_URL` (`'/favicon.svg'`) and `drawVectorMark()` fallback in `client/src/lib/wrapped-canvas.ts`.
  - Footer text: `DEFAULT_WRAPPED_FOOTER` (`'freellmapi.co/wrapped'`) or `options.footer` in `drawWrapped()`.

---

## 8. Music Playback & Collaborating on the Playlist

- **Playlist Source**: `https://youtube.com/playlist?list=PLIHuW1KWrO70&si=yrdi8P03Td7wQO57` (`WRAPPED_PLAYLIST_ID = 'PLIHuW1KWrO70'` in `client/src/lib/wrapped-music.ts`).
- **Card-Scoped Audio-Only Widget (`client/src/components/wrapped-player.tsx`)**:
  - Mounted inside the Wrapped card wrapper in `WrappedDialog.tsx` so the rotating CD animation appears only when the Wrapped card is opened.
  - Rendered as an HTML overlay over the preview wrapper rather than onto `<canvas>`, so **Download PNG** and **Share** export only the clean `1080x1920` card without the player widget.
  - Uses a visually hidden (`sr-only`) `YT.Player` (`listType: 'playlist'`, `list: 'PLIHuW1KWrO70'`) with no video shown, randomly selecting a track on ready and on `ENDED` via `pickRandomPlaylistIndex()`.
  - Displays a compact `128px` (`148px` on `sm+`) pill at `top-[6.6%] right-[6.7%] -translate-y-1/2` so its vertical middle aligns with the combined left header + date range center (`y = 127` on the `1080x1920` card) and its right edge aligns with the card margin, with a vertically centered rotating CD disc on the left (clickable to pause/resume, stops spinning when paused, respects `prefers-reduced-motion`) and a fixed-width song title on the right that smoothly scrolls right-to-left inside the pill via `.wrapped-marquee-track`.
  - Stops and destroys the player when the Wrapped card closes, and stops playback when the application is not on display (`document.visibilityState === 'hidden'` via `visibilitychange`, or `pagehide`).
- **Adding Songs as a Collaborator**:
  - **Shared YouTube Playlist**: Collaborators can add tracks directly using the collaborator invite link: `https://www.youtube.com/playlist?list=PLIHuW1KWrO70&jct=oaWPpWC5jRAnXJRUJVTtYQ`.
  - **By Pull Request**: Open a PR updating `WRAPPED_PLAYLIST_ID` / `WRAPPED_PLAYLIST_URL` in `client/src/lib/wrapped-music.ts` (or documenting the added track & license/source in the PR description) and verify with `npm run build` and `npm run test -w client`.

---

## 9. Testing

```bash
# Server unit + route tests
npx -w server vitest run src/__tests__/lib/wrapped-genre.test.ts src/__tests__/lib/wrapped-status.test.ts src/__tests__/routes/analytics-wrapped.test.ts

# Client canvas + dialog tests + i18n check
npx -w client vitest run src/lib/wrapped-canvas.test.ts src/components/wrapped-dialog.test.tsx
npm run check:i18n -w client

# Full build
npm run build
```

---

## 10. Troubleshooting

- **Wrapped button is missing in Analytics**: Check `GET /api/analytics/wrapped/status`. Verify `WRAPPED_ENABLED` is not `false` and today's UTC date is within `[WRAPPED_START, WRAPPED_END]`. Check server logs for `[wrapped] Invalid WRAPPED_START/END` warnings.
- **Share button is hidden**: Expected on browsers/platforms that do not support `navigator.canShare({ files: [...] })` (most desktop browsers). **Download PNG** remains available.
- **Card shows "No activity yet"**: `request_hourly` has `0` requests in the selected `30d`/`90d` window.

---

## 11. Ideas for Improvement

- Add a `range=all` option or year-in-review mode backed by `settings` lifetime counters.
- Cache the rendered PNG blob per `(range, until)` so repeated Download/Share clicks are instant.
- Localize canvas labels (`TOP MODELS`, `TOP PROVIDERS`, `TOKEN BURN`, `TOP GENRE`) using `t(...)` passed from `WrappedDialog`.
