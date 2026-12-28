**English** · [简体中文](../../zh-cn/troubleshooting/01-common-issues.md)

# Common issues

## Docker container cannot reach providers

**Symptom:** `ECONNREFUSED` or timeouts to `127.0.0.1:11434` (Ollama) or `localhost` from inside the container, but the host can reach them.

**Cause:** `127.0.0.1` inside the container is the container itself, not the host. See `deployment/01-docker.md` container-cannot-reach-providers gotcha.

**Fix:** Use `host.docker.internal` (Docker Desktop) or `172.17.0.1` / host's LAN IP (Linux), and ensure the proxy (Clash/v2rayN/sing-box) listens on `0.0.0.0` not `127.0.0.1`. Compose `host-gateway` mapping: `extra_hosts: ["host.docker.internal:host-gateway"]`.

**Diagnose:** the image has no `curl`, so use Node: `docker compose exec freellmapi node -e "fetch('http://host.docker.internal:11434/api/tags').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"`.

## Empty chain `400`

**Symptom:** `POST /v1/chat/completions` returns `400` "The active fallback chain '<name>' has no enabled models." (or `Profile '<name>' has no enabled models.` for `auto:<name>`).

**Cause:** The active fallback chain exists but has no models enabled since `e852ff1`/`b3bf20f` — empty chains are now authoritative, not silently falling back to the catalog.

**Fix:** Open `Fallback` page → enable models in the active chain, or set `profiles.auto_include_new_models=1`, or switch active profile. See `fallback/01-named-chains.md`.

## Fetch-relay loopback guard

**Symptom:** Saving a Fetch Relay URL in the dashboard returns `400` "Fetch Relay URL must use https, or http only for a loopback relay."; with `PROXY_MODE=fetch-relay` from the environment the server logs the same text at boot.

**Cause:** `fetchRelayUrlError` accepts `https://` URLs, and `http://` only for a loopback host (`localhost`, `127.x.x.x`, `::1`; `isLoopbackRelayHostname`), because the provider key and relay token travel inside the relayed request. At boot, `enforceRelayUrlPolicy` only warns about a plain-http remote relay, and a non-http(s) URL such as `socks5://` falls back to a forward proxy with a warning.

**Fix:** Use a public `https://relay.example.workers.dev` URL, or `http://127.0.0.1:<port>` for a local relay. See `server/src/lib/proxy.ts` (`fetchRelayUrlError`, `enforceRelayUrlPolicy`) and `proxy/01-fetch-relay.md`.

## Idempotency `409` conflict

**Symptom:** `409` with error message `idempotency_key_conflict` on retry.

**Cause:** The same `Idempotency-Key` was sent with a different fingerprint (`model`/`messages`/`temperature`/`top_p`/`max_tokens`/`tools`/`tool_choice` or other generation options such as `stop` differ). See `api/02-idempotency.md`.

**Fix:** Use a fresh UUID per distinct request, or replay the identical body. In-flight window is NOT deduped (`95bc46f`) — a concurrent retry with the same key may still race.

## Quota panels show stale or ranking delay

**Symptom:** Quota panel slow to update or shows many rows.

**Fix:** `QUOTA_OBSERVATIONS_RETENTION_DAYS=30` / `QUOTA_OBSERVATIONS_MAX_ROWS=200000` prune daily in `5k`/`250ms` chunks (`4a8f095`); ensure the DB is on a fast volume. Check `server/src/services/request-retention.ts:68-137` and `provider-quota.ts:532-586` correlated `LIMIT 1` seek.

## Password-reset code not visible (desktop)

**Symptom:** `POST /api/auth/forgot-password` prints a one-time code but the desktop app shows nothing.

**Cause:** Finder/Explorer-launched Electron has no attached `stdout`.

**Fix:** Open tray → `Open Logs Folder` → `freeapi.log` (`desktop/src/logger.ts` tee, `installFileLogger` before server boot). Or use `docker logs`.

## Windows: localhost connections stall with BBR / BBR2

**Symptom:** FreeLLMAPI runs, but coding tools and other clients on the same computer hang or time out on `127.0.0.1` / `localhost`. Answers stop after the first word. In desktop versions before 0.16.90 the dashboard window can also stay black.

**Cause:** Windows 11 (build 26100 and similar) loses messages inside the computer when two settings come together: the BBR2 congestion provider, which some "network optimiser" tools and guides turn on, and the large loopback MTU, which is on by default. The first small message on a connection arrives and the next one does not. All programs that use localhost are affected, not only FreeLLMAPI.

**Check:** Open the tray menu, then `Open Logs Folder`, and look for `[loopback]` in `freeapi.log`. The desktop app tests this at each start. Or look at the settings in PowerShell:

```powershell
Get-NetTCPSetting | Format-Table SettingName, CongestionProvider -AutoSize
netsh int ipv4 show global
netsh int ipv6 show global
```

`BBR2` in the first list together with `Loopback Large Mtu : enabled` is the bad combination.

**Fix:** Open PowerShell as administrator and turn off the large loopback MTU. It works at once, without a restart, and you can keep BBR2:

```powershell
netsh int ipv4 set global loopbacklargemtu=disabled
netsh int ipv6 set global loopbacklargemtu=disabled
```

To go back, use `enabled` in the same two commands. The setting is for the whole computer and only affects traffic inside it. FreeLLMAPI never changes it for you.

You can also turn BBR2 off instead. Change all the templates that show it, because the `Internet` template alone is not enough:

```powershell
foreach ($t in 'Internet','InternetCustom','Datacenter','DatacenterCustom','Compat') { netsh int tcp set supplemental template=$t congestionprovider=cubic }
```

**References:** [Microsoft Q&A: Fix BBR2 bugs on Windows 11](https://learn.microsoft.com/en-us/answers/questions/3879946/fix-bbr2-bugs-on-windows-11), [Windows BBR2 loopback reproduction](https://github.com/sentinelb51/win-bbr).

## Windows: "Smart App Control blocked an app that may be unsafe"

**Symptom:** On Windows 11 with Smart App Control on, the `FreeLLMAPI-Setup-*.exe` installer (or the app it installs) is blocked with "could not verify the publisher" and there is no "Run anyway" button (#1933).

**Cause:** The GitHub `.exe` is not code-signed. Smart App Control only runs files Microsoft's cloud already trusts or that carry a signature from a trusted certificate authority, and it has no per-app exception.

**Fix:** Install FreeLLMAPI from the **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)**: the Store signs its package, so it runs with Smart App Control on, and the Store keeps it updated. Docker Desktop also works (see `install/01-install.md`). Turning Smart App Control off also works, but on some Windows builds it cannot be turned back on without reinstalling Windows.

If the Store itself fails to download or install the app (for example "Something went wrong" after resetting the Store cache), install it directly from the [latest release](https://github.com/tashfeenahmed/freellmapi/releases/latest) instead: `FreeLLMAPI-Setup-<version>.exe` (installer) or `FreeLLMAPI-<version>-win.zip` (portable; unzip and run `FreeLLMAPI.exe`). With Smart App Control off, a SmartScreen "Windows protected your PC" prompt can be passed with **More info → Run anyway** (#2141).

The Store package is built by `npm --prefix desktop run dist:store` on Windows and by the release workflow's "Package Microsoft Store MSIX" step; the `store` job submits it when the `MSSTORE_SUBMIT` repository variable is `draft` or `auto`. Microsoft certifies each Store version, which takes one to three days, so the Store copy can be a release or two behind GitHub. The `store` job does not replace a submission that is still in certification, and the `Microsoft Store catch-up` workflow sends the newest release once the Store is clear (#2103).

## Windows: Microsoft Defender reports `Trojan:Win32/Wacatac.B!ml`

**Symptom:** After you install or open FreeLLMAPI on Windows, Microsoft Defender shows `Trojan:Win32/Wacatac.B!ml` and quarantines `FreeLLMAPI.exe`, the Start menu and desktop shortcuts, and the running FreeLLMAPI processes. The same detection can appear for the Microsoft Store copy, because the Store package contains the same `FreeLLMAPI.exe` (#2179).

**Cause:** The `!ml` suffix means the detection comes from Defender's machine-learning model, not from a signature for a known threat. These models often flag new, unsigned Electron apps. `FreeLLMAPI.exe` is the standard Electron `electron.exe` with our icon and version text added. The GitHub `.exe` is not code-signed, and every release has a new file hash, so each release starts with no reputation.

For v0.16.55 we compared the release files with their sources:

- The installer and the zip on the release page are byte-for-byte the files that the public [GitHub Actions run](https://github.com/tashfeenahmed/freellmapi/actions/runs/46302833938) built from the `v0.16.55` tag.
- `FreeLLMAPI.exe` has the same code as Electron 38.8.6's `electron.exe` from Electron's own release. Only the resource section (icon, version text, asar checksum) is different. The bundled JavaScript matches a build of the tagged source, and the native modules that the app loads match their upstream releases.
- `FreeLLMAPI.exe` in the Store package is the same file as in the GitHub zip (SHA-256 `1cc2975f47ae8fd6086bd3ad46e75c67f0a4d4f70a860d8eea37de4a9fa85536` for v0.16.55).

We report the detection to Microsoft as a false positive. Until Microsoft updates its definitions, the detection can come back.

**Check your download:** Get the SHA-256 of the file that you downloaded and compare it with the **SHA-256 checksums** section on the release page, `SHA256SUMS.txt`, or the value that GitHub records for the release (see also the short [Windows security warnings and download verification](../install/04-windows-warnings.md) guide):

```powershell
Get-FileHash .\FreeLLMAPI-Setup-0.16.55.exe -Algorithm SHA256
```

The `digest` field of each file in `https://api.github.com/repos/tashfeenahmed/freellmapi/releases/tags/v0.16.55` must show the same value (for example `sha256:5ac27d3f98c87aa1fbe4a2b87e52ac9e189664ea9b5d0894c4bbd95618f98867` for `FreeLLMAPI-Setup-0.16.55.exe`). Change the version in the command and the URL for other releases. If the values are different, do not run the file. Download it again from the [releases page](https://github.com/tashfeenahmed/freellmapi/releases) only.

**Restore the app (only after the check above):** You need admin rights on the PC.

1. Open **Windows Security** → **Virus & threat protection** → **Protection history**.
2. Select the quarantined `FreeLLMAPI.exe` item, then **Actions** → **Restore**.
3. Defender then shows a new **Threat found - action needed** item for the same file. Select it and choose **Allow on device**.

Restore each quarantined item (the app and the shortcuts). If Defender removed the files instead of quarantining them, install the app again and then allow it. See Microsoft's [Protection history](https://support.microsoft.com/windows/protection-history-f1e5fd95-09b4-46d1-b8c7-1059a1e09708) page for details. Protection history keeps events for two weeks only.

**Help us:** If you see this detection, add the Defender detection name, the Defender definition version and the FreeLLMAPI version to the issue. This helps the report to Microsoft.

## Update-check shows no update / unsigned build won't auto-update

**Symptom:** Dashboard checker shows `latest > running` but `Squirrel.Mac` refuses, or DMG auto-update fails.

**Cause:** `Squirrel.Mac` verifies code signature. An unsigned local `npm run dist` without certs produces an app but no valid update feed (`desktop/02-logging-and-updates.md`). DMG needs re-stamp via `refresh-mac-update-metadata.mjs` after `Apple stapler`.

**Fix:** Download the signed release from GitHub Releases, or sign with `CSC_*` / `APPLE_ID`.

## Reverse proxy `TRUST_PROXY` not seeing real client IP

**Symptom:** Analytics / rate limiting shows `127.0.0.1` instead of real client.

**Cause:** `TRUST_PROXY` defaults `false` (no spoof).

**Fix:** `TRUST_PROXY=1` for single reverse proxy (Caddy/nginx/Traefik on same host), or CIDR list (`TRUST_PROXY=100.64.0.0/10,192.168.1.10`). See `env/01-variables.md` `TRUST_PROXY` + `server/src/lib/config.ts:117-135` `parseTrustProxy()`.

## Claude Code compacts near 105k tokens

**Symptom:** Claude Code through FreeLLMAPI shows a context of about 105k (`/context` shows `… / 104.9k`). On a large project it compacts on the first or second prompt. (#2122, #2087)

**Cause:** Connect and `setup-claude` set `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to the `context_window` of `auto`. That value is the window that most of your models hold (the upper median, #1717), divided by the router's 1.25 safety margin. Many free models have 131,072 tokens, so the value is 131,072 / 1.25 = 104,857. Claude Code then keeps about 33k free for its answer and a buffer, so it compacts at about 72k. A few 1M models in the pool do not change the median.

**Why not always the largest window:** Above the median, only your large-window models can serve the request. When they are rate limited (for example a Gemini free tier with 20 requests a day), the request fails, and a compaction of that long conversation fails too. Compaction at the median keeps the session on models that you have many of.

**Fix:** If your large-window models have enough quota, size Claude Code to them:

```bash
npx freellmapi setup-claude --url http://localhost:3001 --context-window max
# or for one session:
npx freellmapi launch --context-window max
```

`max` uses `max_context_window` on the `auto` entry of `GET /v1/models`: the largest window among the active chain's enabled, tool-capable models that have a key, after the 1.25 margin and the model's per-minute token limit. It can be lower than the default when the large models have no tool support or a small per-minute token limit. `setup-claude` prints the window it wrote, and the larger one when there is one. You can also give a number (`--context-window 400k`). Claude Code does not accept values below 100k. Prompts above the median window then go only to the models that can hold them. Run the command again after you add or remove keys for large-window models.

## Claude: "Zip file contains path with invalid characters"

**Symptom:** Claude (claude.ai or Claude Desktop) shows this message after you upload a zip and try to install it. (#2178, #2176)

**Cause:** The message comes from Claude's skill or plugin upload screen, not from FreeLLMAPI. FreeLLMAPI is not a skill, plugin or extension, so none of its files is meant to be uploaded into Claude.

**Fix:** Do not upload FreeLLMAPI into Claude. Connect Claude Desktop to it with a URL and a key, as in [Claude Desktop (third-party gateway)](../clients/01-agent-clients.md#claude-desktop-third-party-gateway). That section also has tips for your own skill zips.

## Streaming requests time out waiting for headers (502 after ~15s)

**Symptom:** Requests to slow reasoning models fail with a 502 or timeout after 10 to 15 seconds, and server logs show `client disconnected` with `ttfb: null`. (#2217)

**Cause:** Some clients and local HTTP proxies enforce a short timeout waiting for the first HTTP response headers. Reasoning models can think for more than 15 seconds before producing their first visible token.

**Fix:** Streaming keep-alive is off by default (`0`). Set `STREAM_KEEPALIVE_MS=10000` (10 seconds, recommended) so FreeLLMAPI sends HTTP 200 streaming headers before a 15-second client timeout fires (plus `: keepalive` or `ping` frames on SSE routes; non-SSE Ollama and Gemini JSON-array routes flush headers only). Keep-alive stops at the first real content, and provider failover before content still works.

- If your client or proxy uses a response-header timeout shorter than 10 seconds, set `STREAM_KEEPALIVE_MS` below it (minimum `1000`, for example `STREAM_KEEPALIVE_MS=5000`).
- Trade-off when enabled for requests with no content before the first tick: if every provider fails after early HTTP 200 headers were flushed, the error arrives as HTTP 200 with an in-stream error, so the client loses the non-200 HTTP status code and `Retry-After` header (SDK auto-retry on 429/5xx does not fire, though `retryAtMs` stays in the error body where supported). Keep `STREAM_KEEPALIVE_MS=0` if you run a router in front of FreeLLMAPI that depends on HTTP status codes (such as LiteLLM).

## Related

- [Desktop](../desktop/OVERVIEW.md) — `freeapi.log` rotation.
- [Proxy transports](../proxy/OVERVIEW.md) — fetch-relay protocol.
- [Env vars](../env/01-variables.md) — all knobs.
