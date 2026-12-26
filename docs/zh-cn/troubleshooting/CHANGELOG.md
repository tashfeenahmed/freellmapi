[English](../../en/troubleshooting/CHANGELOG.md) · **简体中文**

# 故障排查域 —— 变更日志

`docs/troubleshooting/` 的文档修订历史。最新在前。

| 提交 | 日期 | 摘要 |
| --- | --- | --- |
| _(via #2217)_ | 2026-12-02 | 新增流式响应头超时（约 15 秒 502）排查条目及推荐可选值 `STREAM_KEEPALIVE_MS=10000`（默认关闭）说明。 |
| `eab992f` | 2026-09-02 | 幂等 `409`—— 指纹 / TTL 已文档化（经 #1164 合入） |
| `e852ff1` | 2026-08-23 | 空链权威 `400`—— `activeChainOrThrow` |
| `86368ac` | 2026-09-01 | 系统代理自动探测 `scutil` / `registry` / `gsettings` |
| `56eb257` | 2026-08-31 | Fetch Relay `PROXY_MODE` / `FETCH_RELAY_TOKEN` 环回防护 |
| `46ea0de` | 2026-09-02 | `TRUST_PROXY` 转发头 |
| `90aaa5b` | 2026-08-24 | 桌面端 `freeapi.log` 密码重置可见性 |

重新生成：`git log --oneline -- docs/troubleshooting/`
