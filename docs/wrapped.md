# FreeLLMAPI Wrapped

In December, the Analytics page shows a **2026 Wrapped** button. It makes a short story video of the install's year (with 9 slide photos) on the FreeLLMAPI Wrapped service and gives the user a private link on `freellmapi.co/wrapped/<id>`.

## When the button shows

- December (UTC) only, by default.
- `WRAPPED_ENABLED=false` turns it off.
- `WRAPPED_START` / `WRAPPED_END` (`YYYY-MM-DD`, UTC, inclusive) replace the December default, for example to test in another month. An invalid date keeps it off.
- `GET /api/analytics/wrapped/status` returns `{ active, reason }`.

## What is sent, and when

Nothing is sent until the user presses **Make my Wrapped**. The dialog lists what is sent. `GET /api/analytics/wrapped/video/preview` returns the exact payload (the dialog uses it for the date range line).

- **Sent:** request and token totals for the year, requests per day, top 5 models, top 6 providers, how many models and providers were tried, success rate, app version, platform (`desktop` / `docker` / `server`), UI locale, and a random install id (`settings.wrapped_install_id`).
- **Never sent:** prompts, replies, API keys, key labels, custom endpoint URLs or custom model names. Every custom endpoint is sent as `custom` / "Custom model".

The dashboard calls this server, and this server calls the service, so the dashboard CSP stays `connect-src 'self'`.

## Flow

1. `POST /api/analytics/wrapped/video` builds the payload (`server/src/lib/wrapped-video.ts`) and posts it to `${WRAPPED_SERVICE_URL}/v1/wrapped` (default `https://wrapped.freellmapi.co`).
2. The service answers with a share link and an owner link (`#key=`). The server keeps them in `settings.wrapped_video_2026`. The owner key never goes to the browser on its own.
3. `GET /api/analytics/wrapped/video/status` asks the service for the queue place or "ready", with the owner key as a Bearer token.
4. **Open my Wrapped** opens the owner link. The page on freellmapi.co keeps the key in that browser, so only the owner sees delete and the expiry date. Every share button gives the link without the key.

## Files

- `server/src/lib/wrapped-video.ts`: payload builder and the December gate (pure).
- `server/src/routes/analytics.ts`: `/wrapped/status`, `/wrapped/video/preview`, `/wrapped/video`, `/wrapped/video/status`.
- `client/src/components/wrapped-dialog.tsx`: the button and the dialog.
- `client/public/wrapped-sample.mp4`: muted sample clip shown in the dialog (invented numbers).
- Tests: `server/src/__tests__/routes/analytics-wrapped-video.test.ts`, `client/src/components/wrapped-dialog.test.tsx`.
