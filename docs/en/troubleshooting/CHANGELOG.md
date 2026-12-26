**English** · [简体中文](../../zh-cn/troubleshooting/CHANGELOG.md)

# Changelog — troubleshooting

| Commit | Date | Summary |
| --- | --- | --- |
| _(via #2217)_ | 2026-12-02 | Document streaming response-header timeouts (~15s 502) and the recommended opt-in `STREAM_KEEPALIVE_MS=10000` keep-alive setting (off by default). |
| `eab992f` | 2026-09-02 | Idempotency `409` — fingerprint/ TTL documented (landed via #1164) |
| `e852ff1` | 2026-08-23 | Empty chain authoritative `400` — `activeChainOrThrow` |
| `86368ac` | 2026-09-01 | System proxy auto-detect `scutil`/`registry`/`gsettings` |
| `56eb257` | 2026-08-31 | Fetch Relay `PROXY_MODE`/`FETCH_RELAY_TOKEN` loopback guard |
| `46ea0de` | 2026-09-02 | `TRUST_PROXY` forwarded headers |
| `90aaa5b` | 2026-08-24 | Desktop `freeapi.log` password-reset visibility |

Regenerate: `git log --oneline -- docs/troubleshooting/`
