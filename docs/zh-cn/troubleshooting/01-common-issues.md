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

## Windows：启用 BBR / BBR2 时 localhost 连接停滞

**现象：** FreeLLMAPI 正在运行，但同一台电脑上的编程工具或其他客户端连接 `127.0.0.1` / `localhost` 时卡住或超时，回答在第一个词之后就停止。在 0.16.90 之前的桌面版中，仪表盘窗口也可能一直是黑的。

**原因：** 当两个设置同时存在时，Windows 11（26100 及相近版本）会丢失电脑内部的消息：BBR2 拥塞控制提供程序（一些“网络优化”工具和教程会开启它），以及默认开启的环回 Large MTU。连接上的第一条小消息能送达，下一条则不会。所有使用 localhost 的程序都会受影响，不只是 FreeLLMAPI。

**检查：** 打开托盘菜单 → `Open Logs Folder`，在 `freeapi.log` 中查找 `[loopback]`。桌面应用每次启动都会做这项测试。也可以在 PowerShell 中查看设置：

```powershell
Get-NetTCPSetting | Format-Table SettingName, CongestionProvider -AutoSize
netsh int ipv4 show global
netsh int ipv6 show global
```

第一个列表中出现 `BBR2`，并且 `Loopback Large Mtu : enabled`，就是有问题的组合。

**修复：** 以管理员身份打开 PowerShell，关闭环回 Large MTU。立即生效，无需重启，BBR2 可以保留：

```powershell
netsh int ipv4 set global loopbacklargemtu=disabled
netsh int ipv6 set global loopbacklargemtu=disabled
```

要恢复，请在同样的两条命令中使用 `enabled`。该设置对整台电脑生效，但只影响电脑内部的流量。FreeLLMAPI 不会替你修改它。

也可以改为关闭 BBR2。请修改所有显示 BBR2 的模板，只改 `Internet` 模板是不够的：

```powershell
foreach ($t in 'Internet','InternetCustom','Datacenter','DatacenterCustom','Compat') { netsh int tcp set supplemental template=$t congestionprovider=cubic }
```

**参考资料：** [Microsoft Q&A：Fix BBR2 bugs on Windows 11](https://learn.microsoft.com/en-us/answers/questions/3879946/fix-bbr2-bugs-on-windows-11)、[Windows BBR2 环回复现项目](https://github.com/sentinelb51/win-bbr)。

## Windows：「智能应用控制阻止了可能不安全的应用」

**现象：** 在开启了智能应用控制的 Windows 11 上，`FreeLLMAPI-Setup-*.exe` 安装包（或它安装的应用）被拦截，提示「无法验证发布者」，并且没有「仍要运行」按钮（#1933）。

**原因：** GitHub 上的 `.exe` 没有代码签名。智能应用控制只运行微软云端已经信任的文件，或带有受信任证书颁发机构签名的文件，而且不支持按应用设置例外。

**修复：** 从 **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)** 安装 FreeLLMAPI：Store 会为它的包签名，所以开启智能应用控制时也能运行，并且由 Store 保持更新。Docker Desktop 同样可行（参见 `install/01-install.md`）。关闭智能应用控制也能解决，但在某些 Windows 版本上，关闭后不重装 Windows 就无法再打开。

如果 Store 本身无法下载或安装该应用（例如重置 Store 缓存后出现「出现错误」），请改为直接从[最新发布](https://github.com/tashfeenahmed/freellmapi/releases/latest)安装：`FreeLLMAPI-Setup-<version>.exe`（安装包）或 `FreeLLMAPI-<version>-win.zip`（便携版；解压后运行 `FreeLLMAPI.exe`）。关闭智能应用控制后，SmartScreen 的「Windows 已保护你的电脑」提示可以通过 **更多信息 → 仍要运行** 放行（#2141）。

Store 包在 Windows 上由 `npm --prefix desktop run dist:store` 构建，在发布工作流中由「Package Microsoft Store MSIX」步骤构建；当仓库变量 `MSSTORE_SUBMIT` 为 `draft` 或 `auto` 时，`store` 作业会提交它。微软会对每个 Store 版本做认证，耗时一到三天，所以 Store 上的版本可能比 GitHub 落后一两个发布。`store` 作业不会替换仍在认证中的提交；等 Store 空出来后，`Microsoft Store catch-up` 工作流会发送最新的发布（#2103）。

## Windows：Microsoft Defender 报告 `Trojan:Win32/Wacatac.B!ml`

**现象：** 在 Windows 上安装或打开 FreeLLMAPI 后，Microsoft Defender 报告 `Trojan:Win32/Wacatac.B!ml`，并隔离 `FreeLLMAPI.exe`、开始菜单和桌面快捷方式，以及正在运行的 FreeLLMAPI 进程。Microsoft Store 版本也可能出现同样的检测，因为 Store 包里是同一个 `FreeLLMAPI.exe`（#2179）。

**原因：** 后缀 `!ml` 表示检测来自 Defender 的机器学习模型，而不是匹配到已知威胁的特征码。这类模型经常误报新发布的、未签名的 Electron 应用。`FreeLLMAPI.exe` 就是标准的 Electron `electron.exe`，只加上了我们的图标和版本文字。GitHub 上的 `.exe` 没有代码签名，而且每个发布的文件哈希都是新的，所以每个发布都从零信誉开始。

针对 v0.16.55，我们把发布文件与其来源做了比对：

- 发布页上的安装包和 zip，与公开的 [GitHub Actions 运行](https://github.com/tashfeenahmed/freellmapi/actions/runs/46302833938)从 `v0.16.55` 标签构建出的文件逐字节一致。
- `FreeLLMAPI.exe` 的代码与 Electron 官方发布中 Electron 38.8.6 的 `electron.exe` 相同，只有资源段（图标、版本文字、asar 校验和）不同。打包的 JavaScript 与对应标签源码的构建结果一致，应用加载的原生模块也与其上游发布一致。
- Store 包中的 `FreeLLMAPI.exe` 与 GitHub zip 中的是同一个文件（v0.16.55 的 SHA-256 为 `1cc2975f47ae8fd6086bd3ad46e75c67f0a4d4f70a860d8eea37de4a9fa85536`）。

我们已把该检测作为误报报告给微软。在微软更新其定义之前，检测可能还会再次出现。

**校验你的下载：** 计算你下载的文件的 SHA-256，并与发布页上的 **SHA-256 checksums** 小节、`SHA256SUMS.txt` 或 GitHub 为该发布记录的值比对（另见简短的 [Windows 安全警告与下载校验](../install/04-windows-warnings.md) 指南）：

```powershell
Get-FileHash .\FreeLLMAPI-Setup-0.16.55.exe -Algorithm SHA256
```

`https://api.github.com/repos/tashfeenahmed/freellmapi/releases/tags/v0.16.55` 中每个文件的 `digest` 字段必须显示相同的值（例如 `FreeLLMAPI-Setup-0.16.55.exe` 为 `sha256:5ac27d3f98c87aa1fbe4a2b87e52ac9e189664ea9b5d0894c4bbd95618f98867`）。其他发布请替换命令和 URL 中的版本号。如果值不一致，请勿运行该文件，只从[发布页](https://github.com/tashfeenahmed/freellmapi/releases)重新下载。

**恢复应用（仅在完成上述校验之后）：** 你需要这台电脑的管理员权限。

1. 打开 **Windows 安全中心** → **病毒和威胁防护** → **保护历史记录**。
2. 选中被隔离的 `FreeLLMAPI.exe` 条目，然后 **操作** → **还原**。
3. Defender 随后会为同一文件显示一个新的 **发现威胁 - 需要执行操作** 条目。选中它并选择 **在设备上允许**。

逐个还原每个被隔离的条目（应用和快捷方式）。如果 Defender 直接删除了文件而不是隔离，请重新安装应用后再允许它。详情见微软的[保护历史记录](https://support.microsoft.com/windows/protection-history-f1e5fd95-09b4-46d1-b8c7-1059a1e09708)页面。保护历史记录只保留两周内的事件。

**帮助我们：** 如果你遇到了这个检测，请在 issue 中附上 Defender 的检测名称、Defender 定义版本和 FreeLLMAPI 版本。这有助于向微软报告。

## 更新检查显示无更新 / 未签名构建无法自动更新

**现象：** 仪表盘检查器显示 `latest > running`，但 `Squirrel.Mac` 拒绝更新，或 DMG 自动更新失败。

**原因：** `Squirrel.Mac` 会校验代码签名。未带证书的本地 `npm run dist` 能产出应用，但不会产生有效的更新源（`desktop/02-logging-and-updates.md`）。DMG 在 `Apple stapler` 公证后需经 `refresh-mac-update-metadata.mjs` 重新盖戳。

**修复：** 从 GitHub Releases 下载已签名的发布包，或使用 `CSC_*` / `APPLE_ID` 进行签名。

## 反向代理 `TRUST_PROXY` 未获取到真实客户端 IP

**现象：** 分析 / 限流显示 `127.0.0.1` 而非真实客户端。

**原因：** `TRUST_PROXY` 默认 `false`（防伪造）。

**修复：** 单个反向代理（与宿主机同机的 Caddy / nginx / Traefik）设为 `TRUST_PROXY=1`，或使用 CIDR 列表（`TRUST_PROXY=100.64.0.0/10,192.168.1.10`）。参见 `env/01-variables.md` 中 `TRUST_PROXY` 与 `server/src/lib/config.ts:117-135` 的 `parseTrustProxy()`。

## Claude Code 在约 105k 词元时压缩上下文

**现象：** 通过 FreeLLMAPI 使用 Claude Code 时，上下文约为 105k（`/context` 显示 `… / 104.9k`）。在大型项目上，第一或第二个提示词就会触发压缩。（#2122，#2087）

**原因：** 连接功能和 `setup-claude` 会把 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 设为 `auto` 的 `context_window`。这个值是你多数模型都能容纳的窗口（偏上的中位数，#1717），再除以路由器 1.25 的安全余量。许多免费模型的窗口是 131,072 词元，所以该值为 131,072 / 1.25 = 104,857。Claude Code 随后会为回答和缓冲预留约 33k，因此在约 72k 时压缩。池中有少数几个 1M 模型并不会改变中位数。

**为什么不总是用最大的窗口：** 超过中位数后，只有你的大窗口模型能服务该请求。它们被限流时（例如每天 20 次请求的 Gemini 免费档），请求会失败，对这段长对话的压缩也会失败。按中位数压缩，能让会话留在你数量充足的模型上。

**修复：** 如果你的大窗口模型额度充足，就按它们来设定 Claude Code：

```bash
npx freellmapi setup-claude --url http://localhost:3001 --context-window max
# 或者只针对一次会话：
npx freellmapi launch --context-window max
```

`max` 使用 `GET /v1/models` 中 `auto` 条目上的 `max_context_window`：在活跃链中已启用、支持工具且有密钥的模型里取最大的窗口，并计入 1.25 的余量和该模型的每分钟词元限制。当大模型不支持工具或每分钟词元限制较小时，它可能低于默认值。`setup-claude` 会打印它写入的窗口，若存在更大的窗口也会一并打印。你也可以直接给出数字（`--context-window 400k`）。Claude Code 不接受低于 100k 的值。这样一来，超过中位数窗口的提示词只会发给能容纳它们的模型。添加或移除大窗口模型的密钥后，请重新运行该命令。

## Claude：「Zip file contains path with invalid characters」

**现象：** 在 Claude（claude.ai 或 Claude Desktop）中上传一个 zip 并尝试安装后，显示这条消息。（#2178，#2176）

**原因：** 这条消息来自 Claude 的技能或插件上传界面，而不是 FreeLLMAPI。FreeLLMAPI 不是技能、插件或扩展，它的任何文件都不该上传到 Claude 里。

**修复：** 不要把 FreeLLMAPI 上传到 Claude。用 URL 和密钥把 Claude Desktop 连接到它，做法见 [Claude Desktop（第三方网关）](../clients/01-agent-clients.md#claude-desktop第三方网关)。该小节也有关于你自己的技能 zip 的提示。

## 流式请求等待响应头超时（约 15 秒后返回 502）

**现象：** 访问较慢的推理模型时，请求在 10 到 15 秒左右超时或报错 502，服务器日志出现 `client disconnected` 且 `ttfb: null`。（#2217）

**原因：** 部分客户端或本地 HTTP 代理对首个 HTTP 响应头设有较短的硬超时，而推理模型在输出首个可见词元前可能思考超过 15 秒。

**修复：** 流式保活默认关闭（`0`）。设置 `STREAM_KEEPALIVE_MS=10000`（10 秒，推荐值），让 FreeLLMAPI 在 15 秒客户端超时前刷出 HTTP 200 流式响应头（SSE 接口发送 `: keepalive` 或 `ping`，非 SSE 的 Ollama / Gemini JSON 数组接口仅刷出响应头）。保活在首个真实内容提交时立即停止，内容开始前仍支持自动故障转移。

- 如果你的客户端或代理的响应头超时短于 10 秒，将 `STREAM_KEEPALIVE_MS` 设到该超时以下（下限 `1000`，例如 `STREAM_KEEPALIVE_MS=5000`）。
- 开启后对首个间隔内无内容的请求的权衡：如果提前刷出 HTTP 200 响应头后所有提供方都失败，错误会以 HTTP 200 附带流内错误返回，客户端不会收到非 200 状态码和 `Retry-After` 响应头（SDK 基于 429/5xx 的自动重试不会触发，但支持该字段的错误体中仍保留 `retryAtMs`）。如果前置了依赖 HTTP 状态码的路由器（例如 LiteLLM），保持 `STREAM_KEEPALIVE_MS=0`。

## 相关

- [桌面端](../desktop/OVERVIEW.md) — `freeapi.log` 轮转。
- [代理传输](../proxy/OVERVIEW.md) — fetch-relay 协议。
- [环境变量](../env/01-variables.md) — 全部配置项。
