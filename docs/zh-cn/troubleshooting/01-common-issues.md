[English](../../en/troubleshooting/01-common-issues.md) · **简体中文**

# 常见问题

## Docker 容器无法访问提供方

**现象：** 容器内访问 `127.0.0.1:11434`（Ollama）或 `localhost` 时出现 `ECONNREFUSED` 或超时，宿主机却可达。

**原因：** 容器内的 `127.0.0.1` 指向容器本身，而非宿主机。参见 `deployment/01-docker.md` 中 container-cannot-reach-providers 坑点。

**修复：** 在 Docker Desktop 上使用 `host.docker.internal`，Linux 上使用 `172.17.0.1` 或宿主机局域网 IP，并确保代理（Clash / v2rayN / sing-box）监听 `0.0.0.0` 而非 `127.0.0.1`。Compose 的 `host-gateway` 映射：`extra_hosts: ["host.docker.internal:host-gateway"]`。

**诊断：** 镜像里没有 `curl`，请用 Node：`docker compose exec freellmapi node -e "fetch('http://host.docker.internal:11434/api/tags').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"`。

## 空链 `400`

**现象：** `POST /v1/chat/completions` 返回 `400` "The active fallback chain '<name>' has no enabled models."（对 `auto:<name>` 则为 `Profile '<name>' has no enabled models.`）。

**原因：** 活跃的回退链存在但未启用任何模型——自 `e852ff1` / `b3bf20f` 起，空链被视为权威配置，不再静默回退到目录全量。

**修复：** 打开 `Fallback` 页面 → 在活跃链中启用模型，或设置 `profiles.auto_include_new_models=1`，或切换活跃 profile。参见 `fallback/01-named-chains.md`。

## Fetch Relay 环回防护

**现象：** 在仪表盘保存 Fetch Relay URL 时返回 `400` "Fetch Relay URL must use https, or http only for a loopback relay."；通过环境变量设置 `PROXY_MODE=fetch-relay` 时，服务器在启动时把同样的文字记入日志。

**原因：** `fetchRelayUrlError` 接受 `https://` URL，`http://` 只允许环回主机（`localhost`、`127.x.x.x`、`::1`；`isLoopbackRelayHostname`），因为提供方密钥和中继令牌都在被中继的请求里传输。启动时，`enforceRelayUrlPolicy` 对明文 http 的远程中继只给出警告，而 `socks5://` 这类非 http(s) URL 会带着警告回退为正向代理。

**修复：** 使用公开的 `https://relay.example.workers.dev` URL，本地中继则用 `http://127.0.0.1:<端口>`。参见 `server/src/lib/proxy.ts`（`fetchRelayUrlError`、`enforceRelayUrlPolicy`）和 `proxy/01-fetch-relay.md`。

## 幂等 `409` 冲突

**现象：** 重试时返回 `409`，错误消息为 `idempotency_key_conflict`。

**原因：** 同一个 `Idempotency-Key` 携带了不同的指纹（`model` / `messages` / `temperature` / `top_p` / `max_tokens` / `tools` / `tool_choice` 或 `stop` 等其他生成选项有差异）。参见 `api/02-idempotency.md`。

**修复：** 为每个不同的请求使用全新的 UUID，或重放完全相同的请求体。进行中窗口不会去重（`95bc46f`）—— 使用相同 key 的并发重试仍可能竞态。

## 额度面板显示陈旧或排序延迟

**现象：** 额度面板更新缓慢或显示大量行。

**修复：** `QUOTA_OBSERVATIONS_RETENTION_DAYS=30` / `QUOTA_OBSERVATIONS_MAX_ROWS=200000` 会以 `5k` / `250ms` 为块每日清理（`4a8f095`）；请确保数据库位于高速卷上。检查 `server/src/services/request-retention.ts:68-137` 与 `provider-quota.ts:532-586` 中相关的 `LIMIT 1` 索引查找。

## 密码重置验证码不可见（桌面端）

**现象：** `POST /api/auth/forgot-password` 在控制台打印了一次性验证码，但桌面应用未显示。

**原因：** 从 Finder / Explorer 启动的 Electron 没有附加 `stdout`。

**修复：** 打开托盘 → `Open Logs Folder` → `freeapi.log`（`desktop/src/logger.ts` 的 tee，`installFileLogger` 在 server 启动前安装）。或使用 `docker logs`。

## 更新检查显示无更新 / 未签名构建无法自动更新

**现象：** 仪表盘检查器显示 `latest > running`，但 `Squirrel.Mac` 拒绝更新，或 DMG 自动更新失败。

**原因：** `Squirrel.Mac` 会校验代码签名。未带证书的本地 `npm run dist` 能产出应用，但不会产生有效的更新源（`desktop/02-logging-and-updates.md`）。DMG 在 `Apple stapler` 公证后需经 `refresh-mac-update-metadata.mjs` 重新盖戳。

**修复：** 从 GitHub Releases 下载已签名的发布包，或使用 `CSC_*` / `APPLE_ID` 进行签名。

## 反向代理 `TRUST_PROXY` 未获取到真实客户端 IP

**现象：** 分析 / 限流显示 `127.0.0.1` 而非真实客户端。

**原因：** `TRUST_PROXY` 默认 `false`（防伪造）。

**修复：** 单个反向代理（与宿主机同机的 Caddy / nginx / Traefik）设为 `TRUST_PROXY=1`，或使用 CIDR 列表（`TRUST_PROXY=100.64.0.0/10,192.168.1.10`）。参见 `env/01-variables.md` 中 `TRUST_PROXY` 与 `server/src/lib/config.ts:117-134` 的 `parseTrustProxy()`。

## 流式请求等待响应头超时（约 15 秒后返回 502）

**现象：** 访问较慢的推理模型时，请求在 10 到 15 秒左右超时或报错 502，服务器日志出现 `client disconnected` 且 `ttfb: null`。（#2217）

**原因：** 部分客户端或本地 HTTP 代理对首个 HTTP 响应头设有较短的硬超时，而推理模型在输出首个可见 token 前可能思考超过 15 秒。

**修复：** 流式保活默认关闭（`0`）。设置 `STREAM_KEEPALIVE_MS=10000`（10 秒，推荐值），让 FreeLLMAPI 在 15 秒客户端超时前刷出 HTTP 200 流式响应头（SSE 接口发送 `: keepalive` 或 `ping`，非 SSE 的 Ollama / Gemini JSON 数组接口仅刷出响应头）。保活在首个真实内容提交时立即停止，内容开始前仍支持自动故障转移。

- 如果你的客户端或代理的响应头超时短于 10 秒，将 `STREAM_KEEPALIVE_MS` 设到该超时以下（下限 `1000`，例如 `STREAM_KEEPALIVE_MS=5000`）。
- 开启后对首个间隔内无内容的请求的权衡：如果提前刷出 HTTP 200 响应头后所有提供方都失败，错误会以 HTTP 200 附带流内错误返回，客户端不会收到非 200 状态码和 `Retry-After` 响应头（SDK 基于 429/5xx 的自动重试不会触发，但支持该字段的错误体中仍保留 `retryAtMs`）。如果前置了依赖 HTTP 状态码的路由器（例如 LiteLLM），保持 `STREAM_KEEPALIVE_MS=0`。

## 相关

- [桌面端](../desktop/OVERVIEW.md) — `freeapi.log` 轮转。
- [代理传输](../proxy/OVERVIEW.md) — fetch-relay 协议。
- [环境变量](../env/01-variables.md) — 全部配置项。
