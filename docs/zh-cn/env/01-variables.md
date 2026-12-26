[English](../../en/env/01-variables.md) · **简体中文**

# 环境变量参考

FreeLLMAPI 从 `.env` 读取的全部变量，按主题分组。默认值和说明仅依据 [`.env.example`](../../../.env.example) 中的注释与取值推导而来。在 `.env.example` 中以注释形式出现的变量是可选的；此处列出的是它们文档记载的默认值。

- [服务器与绑定](#服务器与绑定)
- [出站代理（本地目的地）](#出站代理本地目的地)
- [安全与加密](#安全与加密)
- [限流](#限流)
- [路由覆盖、超时与故障转移](#路由覆盖超时与故障转移)
- [出站代理](#出站代理)
- [请求正文与媒体限制](#请求正文与媒体限制)
- [存储、缓存、分析与杂项](#存储缓存分析与杂项)
- [幂等性](#幂等性)

相关阅读：[02-security-and-keys.md](02-security-and-keys.md) 详述 `ENCRYPTION_KEY`；[03-outbound-proxies.md](03-outbound-proxies.md) 详述代理链；[`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md) 详述 Fetch Relay 传输。

## 服务器与绑定

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PORT` | `3001` | 服务器端口。 |
| `HOST` | `::`（IPv4+IPv6 双栈） | 服务器监听的网络接口。禁用了 IPv6 的主机会自动回退到 IPv4。设为 `0.0.0.0` 表示仅 IPv4，设为 `127.0.0.1` 则只允许本机访问。注意与 `HOST_BIND` 区分：后者只影响 Docker 的端口发布。 |
| `HOST_BIND` | `127.0.0.1` | 仅 Docker 有效：容器的端口发布在宿主机的哪个接口上。默认值让仪表盘/API 只能从运行 Docker 的那台机器访问；设为 `0.0.0.0` 可对局域网开放（例如树莓派上的 `http://192.168.1.x:3001`）——只在可信网络上这么做，因为这个代理是单用户的，唯一的防护就是统一 API 密钥。 |
| `FREELLMAPI_HOST_BIND` | 由 `docker-compose.yml` 设置 | 由 Compose 设置，无需手动配置：Compose 把 `HOST_BIND`（默认 `127.0.0.1`）的值传入这里。它是环回地址时，Docker 宿主机上的浏览器无需启动代码即可创建第一个账户。未设置（直接 `docker run`、旧的 Compose 文件）或不是环回地址时，需要启动代码。 |
| `DASHBOARD_ORIGINS` | 允许 `localhost:5173`、`127.0.0.1:5173`、`[::1]:5173` | 额外允许从浏览器调用 API 的来源，逗号分隔。只有当仪表盘部署在与 API 不同的主机上时才需要（例如 `http://my-server.local`）。 |
| `CSP_UPGRADE_INSECURE_REQUESTS` | 自动（未设置） | 控制 Content-Security-Policy 的 `upgrade-insecure-requests` 指令（#682）。未设置：仅当请求经 TLS 到达、或位于 HTTPS 反向代理之后（`X-Forwarded-Proto: https`）时才输出该指令，纯 HTTP 的局域网安装仍可正常渲染。`true`：即使走纯 HTTP 也强制开启该指令（很少有用）。`false`：即使在 HTTPS 之后也强制关闭（例如存在混合内容的反向代理）。 |
| `TRUST_PROXY` | `false` | 信任反向代理传来的转发头（`X-Forwarded-For` / `X-Forwarded-Proto`），让分析和基于 IP 的限流看到真实的客户端 IP（`server/src/lib/config.ts:117-135`，`.env.example:446-455`）。可取 `false`（默认——不信任；直连的调用者无法伪造）、`true`（信任每一跳——只在完全可信的网络上使用）、非负整数跳数，例如单个反向代理（同一主机上的 Caddy/nginx/Traefik，即 Express 的 `trust proxy: 1` 惯用法）设为 `1`，或者逗号分隔的代理地址/CIDR 列表，例如 `100.64.0.0/10,192.168.1.10`。由 `parseTrustProxy()` 解析后传给 Express 的 `trust proxy`；开启信任后，`client-context` 和按 IP 的限流器读取 `X-Forwarded-For` 中最左边的那个不受信任条目。见 [03-outbound-proxies.md](03-outbound-proxies.md) 中关于入站与出站的提示框。 |

## 出站代理（本地目的地）

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `FREEAPI_PROXY_LOCAL_DESTINATIONS` | `false` | 允许代理 localhost/局域网目的地（Ollama、llama.cpp、LM Studio）。默认情况下本地和局域网目的地（localhost、127.0.0.0/8、::1、0.0.0.0、RFC1918/ULA/CGNAT 地址）总是绕过出站代理——远程代理没有路由回你自己的机器。仅当代理它们才是目的时设为 `true`，例如 `ssh -D` 动态隧道，其中经由 SOCKS 代理的 `http://127.0.0.1:11434` 本意是要到达**远程**主机的 Ollama。 |

## 安全与加密

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ENCRYPTION_KEY` | 占位值；生产环境必填，非生产环境使用自动生成的密钥文件 | 用于 API 密钥存储的服务器加密密钥。生成方式：`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`。优先级：先看这个环境变量，再看 SQLite 数据库旁边的 `.encryption-key` 文件（不在数据库里面，权限 0600），再看旧 settings 表里的遗留密钥（首次启动时迁移到文件），最后才新生成一把密钥。参见 [02-security-and-keys.md](02-security-and-keys.md)。 |
| `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS` | 未设置——自定义提供方仍然允许 localhost 和私有局域网地址 | 自定义提供方的 URL 策略。云元数据和链路本地地址（`169.254.169.254`、`metadata.google.internal`、`fe80::/10` 等）作为自定义提供方 base URL 时一律被阻止。设为 `true` 可以连环回地址和 RFC1918/ULA 私有网段一起阻止——把服务放在 VPS 或任何别人能访问到仪表盘的地方时建议开启。在仪表盘中设置的代理和 Fetch Relay URL（全局和单个密钥）也适用同样的规则；通过环境变量设置的代理不受检查。 |
| `FREEAPI_DB_DIR_HARDENING` | 在安全的前提下自动启用 | 是否把存放数据库的目录限制为本账户可见，这样 SQLite 的 `-wal`/`-shm` 边车文件也能得到保护（它们在第一次写入时才创建，任何启动期的权限检查都来不及顾及）。对默认的 `server/data` 目录以及 FreeLLMAPI 自行创建的目录会自动执行；`FREEAPI_DB_PATH` 指向某个已存在的目录时会跳过，因为那里可能是共享位置。设为 `1` 强制启用，设为 `0` 彻底关闭。 |

首次运行说明：来自环回连接（`127.0.0.0/8` 或 `::1`）时，可以无需额外步骤地创建第一个仪表盘账户；在 Docker 中，端口只发布在环回地址上时（见下方 `FREELLMAPI_HOST_BIND`），宿主机上的浏览器也可以。其他所有请求（包括 Docker 发布在 `0.0.0.0` 或局域网地址时的任何浏览器）还需要一个一次性的启动代码，它会在尚无账户时的启动阶段打印到服务器日志中。见 [02-security-and-keys.md](02-security-and-keys.md#首次运行的启动代码)。

## 限流

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ALLOWED_HOSTS` | 未设置（关闭） | 可选开启的 Host 头允许列表，用于防御 DNS 重绑定。设为逗号分隔的主机名/IP 列表（例如只允许环回时设为 `localhost`，或 `192.168.1.50,freellmapi.home.arpa`）后，`Host` 指向这些名称和环回地址（`localhost`、`127.0.0.1`、`::1`、`*.localhost`）以外的请求会在鉴权和路由之前以 403 拒绝。未设置或设为 `*` 时不做检查。由 `server/src/lib/config.ts` 中的 `parseAllowedHosts()` 解析，由 `server/src/middleware/allowed-hosts.ts` 执行（#1637）。 |
| `PROXY_RATE_LIMIT_RPM` | `120` | 每个客户端 IP 每分钟可发送的 `/v1` 代理请求上限。设为 `0` 可关闭代理限流。相关的旋钮见 [03-outbound-proxies.md](03-outbound-proxies.md)。设置了 `TRUST_PROXY` 时，限流器按 `X-Forwarded-For` 中的真实客户端 IP 计数，而不是套接字对端。 |
| `ADMIN_RATE_LIMIT_RPM` | `600` | 每个客户端 IP 每分钟可发送的 `/api` 仪表盘请求上限。这是一道防洪水闸——登录有自己的按邮箱锁定机制，密钥导出有自己每分钟 10 次的上限，密钥显示有自己每分钟 60 次的上限。设为 `0` 关闭。同样遵循 `TRUST_PROXY`。 |

## 路由覆盖、超时与故障转移

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MODEL_ROUTING_OVERRIDES` | 未设置 | 按模型的路由评分乘数（#738），JSON 对象，键为模型 id，值为 `0..2`。`1.0` 保持不变，低于 `1` 降低优先级，高于 `1` 提升优先级，`0` 表示自动路由器绝不选它（手动指定优先级仍可用）。匹配只按模型 id 进行，覆盖所有提供该 id 的平台，精确且区分大小写；id 可以从仪表盘的模型页复制。匹配不到任何模型的 id 会被静默忽略，但目录同步完成后，启动日志会对它警告一次。 |
| `PROVIDER_TIMEOUT_<PLATFORM>` | 内置于各提供方：多数 OpenAI 兼容平台 `60s`，NVIDIA `180s`，Ollama Cloud / AI Horde / 自定义提供方 `120s`，Google 注册时为 `60s` | 各提供方的聊天 HTTP 超时时间，单位毫秒（平台名大写）。对流式请求，这个值同时充当首字节的宽限预算：流在首个字节之前可以沉默多久（issue #584——NVIDIA NIM 这类提供方会立刻发回 SSE 响应头，然后花几分钟预填充长提示词）。`0` 彻底关闭超时。启动时读取。示例：`PROVIDER_TIMEOUT_NVIDIA=300000` 给 NVIDIA NIM 缓慢的推理模型 5 分钟。 |
| `PROVIDER_STREAM_STALL_TIMEOUT_MS` | `90000` | 流中途的停滞超时，单位毫秒。如果一条 SSE 流在首字节已到达之后持续这么久没有任何字节，网关就放弃：若尚无输出到达客户端，则故障转移到下一个候选；若已有输出，则以一个错误帧结束流。到「第一个」字节为止的时间由 `PROVIDER_TIMEOUT_<PLATFORM>` 管（两者取较大者）。在免费额度上排长队的提供方可能在流中途停顿超过 90 秒——如果流式响应总是提前中断，就调高这个值。`0` 彻底关闭停滞看门狗。 |
| `PROVIDER_STREAM_STALL_TIMEOUT_<PLATFORM>` | 先回落到上面的全局值，再到内置的 `90000` | 按提供方的变体（平台名大写）。优先级：按平台 > 全局 > 内置 90 秒默认。示例：`PROVIDER_STREAM_STALL_TIMEOUT_OLLAMA=240000` 允许 Ollama Cloud 在流中途停顿 4 分钟，而其他地方的看门狗不受影响。 |
| `PROVIDER_DAILY_REQUEST_CAP_<PLATFORM>` | 各提供方内置的默认值 | 按提供方的每日请求上限（平台名大写）。覆盖该提供方的内置默认值；设为 `0` 关闭上限。示例：`PROVIDER_DAILY_REQUEST_CAP_OPENROUTER=50`。 |
| `CLOUDFLARE_DAILY_NEURON_CAP` | `9000` | 每个 Cloudflare 账户每天的 Workers AI neuron 上限，由 FreeLLMAPI 在派发时计量（先估算，再按实际用量）。即使在 Workers Paid 套餐上（Cloudflare 在那里会直接计费而不是拒绝），也能把用量控制在每天 10,000 的免费额度之内。`0` 关闭该上限。 |
| `CLOUDFLARE_NEURON_ANALYTICS` | `1` | 另外每 5 分钟拉取一次 Cloudflare 自己统计的该账户 neuron 用量（GraphQL analytics；令牌需要 Account Analytics: Read 权限），取两者中较大的那个。`0` 关闭。 |
| `STREAM_KEEPALIVE_MS` | 关闭（`0`） | 可选开启的流式推理首内容前保活间隔（毫秒）（#1642，#2217）。推理模型在吐出第一个词元前可能静默 15 秒以上；如果你的客户端或本地 HTTP 代理设有较短的响应头超时或空闲看门狗（例如 15 秒），建议设为 `STREAM_KEEPALIVE_MS=10000`。开启后，等待首个真实内容期间到达间隔时会刷出 HTTP 200 响应头：SSE 接口发送无内容保活帧（OpenAI、Responses、Gemini SSE 发 `: keepalive` 注释，`/v1/messages` 发原生 `ping` 事件）；非 SSE 格式（Ollama NDJSON、Gemini JSON 数组）仅刷出一次响应头，不写入任何正文保活字节。首个真实内容提交后定时器立即停止，因此快速流在整个生命周期内与关闭时完全逐字节一致；在真实内容开始前仍可在同一条打开的流上自动故障转移。开启后对首个间隔内无内容的请求的权衡：提前刷出 HTTP 200 响应头后，若最终失败将以 HTTP 200 携带符合协议的流内错误返回，客户端无法拿到非 200 状态码和 `Retry-After` 响应头（SDK 基于 429/5xx 的自动重试不会触发，但支持该结构的错误体中仍保留 `retryAtMs`），且无法事后补充 `X-Routed-Via` / `X-Fallback-*` 响应头（流式分块中仍包含实际模型名）。若前置路由（例如 LiteLLM）依赖非 200 HTTP 状态码，请保持未设置或设为 `0`。下限 1000 毫秒。每次请求读取，改完即生效。 |
| `LLMTR_VALIDATION_MIN_GAP_MS` | `2000` | 两次 LLMTR 密钥校验探测开始之间至少间隔的毫秒数（issue #1369）。探测本来就是逐个串行发出的，同一密钥的并发检查也共用一次请求；这个值为其余探测拉开间距，使一串相同的探测绝不会紧接着离开网关。这是我们自己流量的下限，不是 LLMTR 公布的限制——他们的文档对该端点没有给出任何限制——之所以这样设，是因为同一 IP 短时间内反复发出相同的「不存在的模型」POST，正是他们的安全系统识别为自动化的模式，被标记的账号会被停用。它覆盖所有调用方：5 分钟健康巡检、仪表盘的「检查全部」、唤醒后的重新探测、冷却探测任务，以及 401 触发的重新校验。如果账号仍被标记，请调高该值；`0` 关闭节流。聊天与流式流量从不节流。启动时读取。 |
| `FALLBACK_TIME_BUDGET_MS` | `45000` | 提供方故障转移的基础挂钟时间预算，单位毫秒。始终允许首次尝试及一次故障转移；之后预算耗尽时会停止发起新尝试，也可能取消仍在等待首个有效响应的进行中尝试。流式响应收到首个有效响应后会解除此计时器。成功请求的首字节耗时历史可为慢端点延长预算，详见下方。`0` 彻底关闭该预算（包括自适应延长），一直重试直到触及尝试次数上限。也可以在运行时通过 `fallback_time_budget_ms` 设置键修改，后者优先。 |
| `FALLBACK_ATTEMPT_SILENT_MS` | `60000` | 流式请求的单次尝试静默窗口，单位毫秒（#1960）。上游打开流后在此时间内没有发送任何字节时，该尝试会作为停滞被取消，按普通超时记录，请求随即故障转移到下一条路由，避免一条失效路由耗尽整个故障转移预算。任何上游字节都证明尝试仍然存活：SSE keep-alive 注释、仅含 role 的分块和推理增量都算在内；收到第一个字节后，该尝试不再受此窗口约束，因此不会在 token 之间截断流。不适用于非流式请求、由阻塞调用合成流的适配器，以及自身首字节超时高于 60 秒的平台（NVIDIA NIM、CheapLLM、Radeon、自定义端点、任何把 `PROVIDER_TIMEOUT_<PLATFORM>` 调到 60000 以上的平台），这些平台保留各自的首字节看门狗。`0` 表示关闭。也可以在运行时通过 `fallback_attempt_silent_ms` 设置键修改，后者优先。 |
| `SLOW_ENDPOINT_BUFFER_MS` | `10000` | 在历史成功请求的首字节耗时（TTFB）P95 上增加的缓冲，单位毫秒。样本按平台 + `endpoint_scope` 分组，有效故障转移预算为 `max(基础预算, P95 TTFB + 缓冲)`，上限为基础预算的三倍，且仅适用于 P95 不低于基础预算一半的端点。样本数少于 `TTFB_BUDGET_MIN_SAMPLES` 的端点，以及 P95 加缓冲不超过基础预算的端点，仍使用基础预算。`0` 表示不额外增加缓冲。运行时的 `slow_endpoint_buffer_ms` 设置键优先于此环境变量。 |
| `TTFB_BUDGET_WINDOW_MS` | `604800000`（7 天） | 计算自适应故障转移预算时使用的成功 TTFB 样本滚动时间窗口，单位毫秒。运行时的 `ttfb_budget_window_ms` 设置键优先于此环境变量。 |
| `TTFB_BUDGET_HALF_LIFE_MS` | `172800000`（2 天） | 成功 TTFB 样本权重的半衰期，单位毫秒。越旧的成功记录权重越低，使 P95 随端点速度的变化而调整。运行时的 `ttfb_budget_half_life_ms` 设置键优先于此环境变量。 |
| `TTFB_BUDGET_MIN_SAMPLES` | `5` | 端点在时间窗口内至少需要多少条成功 TTFB 样本，其历史才会放宽预算，避免单次慢速成功就放宽预算。运行时的 `ttfb_budget_min_samples` 设置键优先于此环境变量。 |
| `TTFB_BUDGET_DISABLED` | 关闭 | 设为 `1` 可关闭 TTFB 自适应预算，仅使用基础故障转移预算。 |
| `FALLBACK_DETAIL_HEADER` | 关闭 | 可选开启的 `X-Fallback-Detail` 响应头（`=1` 开启）。`X-Fallback-Trail` 已经列出了每一跳的失败原因；这个详情头额外给出每一跳的「代价」——例如 `groq/llama-3.3-70b key1=rate_limited t=0+39000ms msg=...`——这样调用者不用打开仪表盘就能分辨一次 39 秒的卡顿和四次快速失败。默认关闭，因为它会把各跳的耗时和提供方错误文本暴露在响应上。运行时通过 `expose_fallback_detail_header` 设置键覆盖，后者优先。 |
| `VALIDATE_TOOL_ARGUMENTS` | 关闭（`=1` 开启） | 对照调用方声明的 schema 校验工具调用参数，违反时触发故障转移。`lib/tool-args.ts` 已经修复它能确证可修的部分；这个开关负责剩下的漏网之鱼——它们如今到达 Anthropic 客户端时会是一个带 `input: {}` 的 `tool_use` 块。默认关闭，因为误报的代价是一跳故障转移——先打开它，盯着 `X-Fallback-Trail` 观察 `invalid_tool_arguments`，再决定去留。适用于回合仍可故障转移的所有场合（非流式端点，外加 `/v1/chat/completions`、`/v1/messages`、Gemini 与 Ollama 模拟）；`/v1/responses` 的流式在第一个工具调用增量上就已提交，属于例外。运行时通过 `validate_tool_arguments` 设置键调整。 |
| `REQUEST_MAX_TOKENS_BUDGET` | `0`（关闭） | 按请求的词元护栏：估算输入词元加所请求的 max_tokens 必须落在这个上限之内，否则在任何提供方被尝试之前就以 413 拒绝请求；没有发送 max_tokens 的请求，其输出会被截断到剩余额度。可在运行时通过 `request_max_tokens_budget` 设置键调整（仪表盘 API `PUT /api/settings/guardrails`）。 |
| `MAX_CONSECUTIVE_UPSTREAM_FAILS` | `0`（关闭） | 故障转移断路器：单个请求内连续上游失败达到这个次数后，以 503 终止故障转移链，而不是在一个不健康的池子里试遍每个剩余候选。可在运行时通过 `max_consecutive_upstream_fails` 设置键调整。 |
| `HEALTH_TRANSPORT_PARK_AFTER` | `0`（关闭） | 可选开启：某个密钥的健康探测连续这么多次因网络错误（DNS、连接被拒、超时）失败后，把它移出轮换（状态 `error`）。建议值为 `6`，在默认 5 分钟间隔下约 30 分钟。被搁置的密钥每轮都会重新探测，只要有一次探测成功或一次请求被成功服务就会恢复。未设置或 `0` 保持默认的持续重试行为：网络错误从不改变密钥的状态。 |
| `HEALTH_CHECK_INTERVAL_MS` | `300000`（5 分钟） | 定期密钥健康检查的基本间隔，单位毫秒（#1593）。在不喜欢频繁校验密钥的提供方上持有大量密钥的运维者可以放慢检查（唯一校验方式是一次空搜索的提供方，例如 SerpSearch、Exa 和 Parallel，无论如何每个密钥只检查一次，#1599）；刚装好、正在磨合的实例可以调快。每轮按这个间隔 ±20% 抖动触发；低于 60000（或无效）的值回落到 5 分钟默认值，这样配置失误永远不会把检查变成提供方看得见的洪水。启动时读取。 |
| `MODELSCOPE_VALIDATE_CACHE_MS` | `86400000`（24 小时） | ModelScope（魔搭）用一次消耗额度的单词元聊天补全来校验 API 密钥（`GET /v1/models` 不做鉴权），每次探测都要花费魔粒额度——实测每个超档请求约 2 魔粒。为了不让每 5 分钟一轮的健康检查每天烧掉约 288 次付费探测，校验成功后会按密钥缓存这么长时间（毫秒）。`0` 表示每轮都探测；被撤销的密钥仍会被下一次真实请求的 401 抓住。 |
| `FREELLMAPI_CONTEXT_HANDOFF` | 关闭 | 模型切换时的上下文交接。启用后（`on_model_switch`），每当一个会话从一个模型切换到另一个（例如发生故障转移之后），FreeLLMAPI 会向出站请求注入一条精简的系统消息。 |

## 出站代理

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PROXY_MODE` | `forward` | 选择出站代理 URL 的使用方式（`server/src/lib/proxy.ts:72` 的 `PROXY_MODES`，`.env.example:96-101`）。`forward`（默认）——普通正向代理（HTTP/SOCKS），经由 undici 的 `ProxyAgent` / `SocksProxyAgent`；`fetch-relay`（需主动开启）——应用层中继，带上 `Fetch-Relay-Target` / `Fetch-Relay-Authorization` 头转发提供方请求（`server/src/lib/proxy.ts`）。取 `fetch-relay` 时，`PROXY_URL` 被当作中继端点，必须是 `https`（只有按 `isLoopbackRelayHostname` 判定为环回的主机——`localhost`、`127.0.0.1`、`::1`、`127.*`——才允许 `http`）。仪表盘会拒绝其他 URL；通过环境变量设置的远程 `http` 中继仍会使用，但启动时给出警告；非 HTTP 的中继 URL 会回退为 `forward`。没有显式 `PROXY_MODE` 的旧式 `PROXY_URL` 始终保持 `forward`，不管仪表盘里保存的是什么模式。见 [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md)（由另一位作者维护；此链接假定该页面存在）。 |
| `PROXY_URL` | 未设置 | 提供方请求的出站代理。通常在仪表盘里设置（密钥 → 出站代理）；环境变量是为无界面的安装准备的。协议：`http`、`https`、`socks4`、`socks4a`、`socks5`、`socks5h`——带 `h`/`a` 的变体在代理解析 DNS，这正是 DNS 污染网络下想要的。位于下方优先级链的最高一环。在 `fetch-relay` 模式下，这是中继的 URL，而不是正向代理。 |
| `FETCH_RELAY_TOKEN` | 未设置（空 → 不鉴权） | FreeLLMAPI 向 Fetch Relay 鉴权时使用的 bearer 凭据（`server/src/lib/proxy.ts:441-466`，`.env.example:101`）。在中继这一跳上以 `Fetch-Relay-Authorization: Bearer <token>` 发送（与提供方自己的 `Authorization` 头分开，后者原样保留）。通过仪表盘保存时会静态加密（`encodeFetchRelayToken` → `encrypt()` 生成的 JSON 信封 `{encrypted,iv,authTag}`，存于 settings 表；由 `decodeFetchRelayToken` 解密）；环境变量 `FETCH_RELAY_TOKEN` 从不进入数据库，并且优先于仪表盘里的值（`readEnv('FETCH_RELAY_TOKEN') \|\| dbValue`）。为空表示中继不鉴权。明文连接远程主机上的中继会同时泄露提供方密钥和这个令牌——`fetchRelayUrlError()` 会在启动时警告，探测因中继拒绝而以 401/403 失败。详见 [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md)。 |
| `ALL_PROXY` | 未设置 | 标准代理变量，优先级链第三位。 |
| `HTTPS_PROXY` | 未设置 | 标准代理变量，优先级链第四位。 |
| `HTTP_PROXY` | 未设置 | 标准代理变量，优先级链第五位（排在系统回退之前）。 |
| `NO_PROXY` | 未设置 | 必须直连、绕开上述代理的主机。逗号分隔；裸域名同时涵盖其子域名，`*` 则彻底禁用代理。本地/局域网的绕过另见上面的 `FREEAPI_PROXY_LOCAL_DESTINATIONS`。 |

**优先级：** `PROXY_URL` → 仪表盘设置 → `ALL_PROXY` → `HTTPS_PROXY` → `HTTP_PROXY` → `detectSystemProxy()` 系统回退 → 直连。标准变量的全小写拼写同样会被读取。最后的回退读取操作系统范围的代理（`server/src/lib/proxy.ts`，`resolveProxySource` / `detectSystemProxy`）：macOS 用 `scutil --proxy`（HTTPEnable/HTTPProxy 或 SOCKSEnable/SOCKSProxy），Windows 读注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`（`ProxyEnable` + `ProxyServer`），Linux GNOME 用 `gsettings`（`org.gnome.system.proxy` 的 `mode == 'manual'`，加上 `org.gnome.system.proxy.http` 的 host/port）。这只是最后手段（提交 `86368ac`）；尽力而为且从不抛错——失败时直接落到直连。按密钥的代理覆盖（`withKeyProxy` `AsyncLocalStorage`，`#590`）随请求作用域生效，在该请求上优先于全局代理，但仍遵守 `NO_PROXY` / 本地绕过 / 禁用 / 按平台绕过。

在 Docker 里，`127.0.0.1` 指的是容器而不是你的机器——见 [03-outbound-proxies.md](03-outbound-proxies.md)。Fetch-Relay 环回防护：只有中继主机名是环回地址时才允许 `http`（`isLoopbackRelayHostname`——`localhost`、`127.0.0.1`、`::1`/`[::1]`、`127.*`）；否则 `fetchRelayUrlError()` 要求使用 `https`。

## 请求正文与媒体限制

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `REQUEST_BODY_LIMIT_MB` | `25` | 推理端点（`/v1`、`/v1beta`、`/mcp`、Ollama `/api/*`）的 JSON 正文大小上限，单位 MB。视觉请求会把 base64 图片嵌进正文并随每一轮回放，大型会话很容易超过 10MB；这个上限只管解析——入站图片归一化随后会缩小载荷。如果更大的载荷被 413 `request_too_large` 拒绝，就调高它。 |
| `MCP_INFERENCE_DEFAULT_MODEL` | `auto` | 调用方省略 `model` 时，MCP `ask_freellmapi` 工具使用的默认模型 id 或命名链。这就是 ChatGPT 连接的模型设置；每次工具调用仍可覆盖它。 |
| `MCP_INFERENCE_TIMEOUT_MS` | `120000` | `ask_freellmapi` 的超时时间，取值 1,000 到 300,000 毫秒。无效值回落到 120 秒。它不改变普通 `/v1` 请求的超时。 |
| `IMAGE_NORMALIZE` | `on` | 入站图片归一化的总开关（`off` 彻底关闭）。超过阈值的数据 URL 图片会在路由前被降采样到长边上限并重新编码（JPEG，或仅在 alpha 通道携带真实透明度时保留 PNG），把回放的截图缩小约 6–10 倍。同时会把上游拒收的冷门格式归一化（bmp/gif/tiff/avif/webp → jpeg/png）；gif 只保留第一帧。反正每个上游内部都会自行缩放（OpenAI 到 2048px，Anthropic 到 1568px），超出上限的像素纯属传输浪费。 |
| `IMAGE_NORMALIZE_MAX_DIMENSION` | `2048` | 归一化图片的长边像素上限。 |
| `IMAGE_NORMALIZE_THRESHOLD_KB` | `1024` | 超过这个大小（KB）的图片才会进入降采样候选。 |
| `IMAGE_NORMALIZE_QUALITY` | `90` | 归一化图片重新编码的质量。 |
| `IMAGE_NORMALIZE_MAX_PIXELS` | `67108864` | 归一化时解码的图片最大像素数（宽 x 高）。更大的图片原样发送。 |

## 存储、缓存、分析与杂项

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `RESPONSE_CACHE` | `false` | 可选开启的响应缓存。开启后，一次成功的 `/v1/chat/completions` 回答（流式与非流式皆可）会存进一个有界的内存 LRU（以整个请求的规范化哈希为键），因此完全相同的后续请求直接由内存应答，不再消耗提供方额度。只做精确匹配——近似请求绝不会返回另一个提示词的答案。可在运行时通过仪表盘切换（`PUT /api/cache/config`），也可按请求用 `X-FreeLLM-Cache: on\|off` 头控制。 |
| `RESPONSE_CACHE_PERSIST` | `true` | 将缓存的**非流式**回答持久化到 SQLite，使其在重启后依然可用（流式重放仅存于内存，重启后必定丢失）。仅在 `RESPONSE_CACHE` 开启时生效，因此默认安装下完全不起作用。请注意：这会把**明文的模型响应**写入数据库文件，纯内存缓存从不这样做；设为 `false` 可继续使用缓存但只保留在内存中。条目一旦离开内存缓存（TTL 过期、LRU 逐出、`DELETE /api/cache`）对应的行会立即删除，启动时还会再清扫一次。 |
| `RESPONSE_CACHE_TTL_SECONDS` | `3600`（1 小时） | 缓存的回答保持新鲜多久，单位秒。 |
| `RESPONSE_CACHE_MAX_TEMPERATURE` | `1.0` | 只缓存温度不高于该值的请求；更高的温度需要新鲜多样的输出。默认在开启时全部缓存；调低它（如 `0.2`）则只缓存接近确定性的调用。 |
| `RESPONSE_CACHE_MAX_ENTRIES` | `5000` | 存储条目的硬上限，由 JSON 与流式两个存储共用（同一提示词两种方式各占一个名额）；超过后按最近最少使用逐出。 |
| `FREELLMAPI_COMPRESSION` | `off` | 请求侧的提示词/上下文压缩。`lossless` 应用空白清理、完全重复块的引用以及可逆的表格化 JSON 编码；`standard` 再过滤工具输出和已被取代的文件读取；`aggressive` 追加基于年龄/相关性/预算的浓缩。仪表盘可以在设置里实时更改。单个请求可以用 `X-FreeLLM-Compress` 把配置的模式调低，但不能越过全局 `off` 总开关。 |
| `REQUEST_ANALYTICS_RETENTION_DAYS` | `90` | 请求分析的留存天数。设为 `0` 取消此限制。 |
| `REQUEST_ANALYTICS_MAX_ROWS` | `100000` | 请求分析的行数上限。设为 `0` 取消此限制。 |
| `REQUEST_ANALYTICS_LOG_CLIENT` | `true` | 把每次请求的调用者身份（客户端 IP + User-Agent）记入请求分析，并显示在仪表盘的「最近调用」表里。设为 `false` 则改存 null（聚合分析不受影响）。设置了 `TRUST_PROXY` 时，记录的 IP 是 `X-Forwarded-For` 中的真实客户端。 |
| `SERVER_LOGS_RETENTION_DAYS` | `7` | 仪表盘日志查看器后面的持久化服务器日志。只有 warn/error 行会写入数据库（实时视图是内存环），所以这些界限比上面的分析界限紧得多。设为 `0` 取消此限制。 |
| `SERVER_LOGS_MAX_ROWS` | `50000` | 持久化服务器日志的行数上限。设为 `0` 取消此限制。 |
| `QUOTA_OBSERVATIONS_RETENTION_DAYS` | `7` | 提供方额度观测审计记录的时间界限（`provider_quota_state` 背后的 `provider_quota_observations`，`.env.example:335-339`，`server/src/services/request-retention.ts:27-28`）。每个池子只会读取最新的一行（借助 `20260901_000002` 复合索引做索引查找；以前是对整个日志跑窗口函数）。早于此界限的历史每天清理一次。`0` 关闭按时间清理。在 `77e0ecc` 中从分析留存里拆分出来。 |
| `QUOTA_OBSERVATIONS_MAX_ROWS` | `50000` | 同一审计记录的数量界限（`QUOTA_OBSERVATIONS_MAX_ROWS=50000`，`.env.example:335-339`）。保留最新的 N 行，多出的部分每天通过 `ORDER BY created_at DESC, rowid DESC LIMIT … OFFSET maxRows` 清理。`0` 关闭按数量清理。这两个旋钮合起来就是 `getQuotaObservationRetentionConfig()`；在每日闸门上清理（间隔 24 小时，若仍有积压则在下一个 60 秒节拍继续），按 `5k` 行 / `250ms` 的预算分块执行（`QUOTA_OBSERVATIONS_PRUNE_CHUNK` / `QUOTA_OBSERVATIONS_PRUNE_BUDGET_MS`，`server/src/services/request-retention.ts:132-133`，在 `4a8f095` 中由 20k/870ms 调整而来）。数量界限远高于实际的池子数量，因此一定能保住每个池子的最新一行。 |
| `SEARCH_LOGS_RETENTION_DAYS` | `90` | 网络搜索尝试日志（仪表盘搜索页背后的 `search_requests`）的时间界限。每次搜索尝试都会追加一行；最宽的分析时间窗口是 90 天，所以更旧的行纯属磁盘增长。与分析清理在同一个 60 秒清理轮次中执行。`0` 关闭按时间清理。 |
| `SEARCH_LOGS_MAX_ROWS` | `100000` | 同一日志的数量界限：保留最新的 N 行。`0` 关闭按数量清理。这两个旋钮合起来就是 `getSearchLogRetentionConfig()`。 |
| `DECISION_LOGS_RETENTION_DAYS` | `90` | 决策模型尝试日志（仪表盘模型 → 决策页背后的 `decision_requests`）的时间界限。每次 `/v1/decisions` 尝试都会追加一行；它唯一的读取者是一个按月统计的计数，所以更旧的行纯属磁盘增长。与分析清理在同一个 60 秒清理轮次中执行。`0` 关闭按时间清理。 |
| `DECISION_LOGS_MAX_ROWS` | `100000` | 同一日志的数量界限：保留最新的 N 行。`0` 关闭按数量清理。这两个旋钮合起来就是 `getDecisionLogRetentionConfig()`。 |
| `FREEAPI_DB_PATH` | `server/data/freeapi.db` | 可选的 SQLite 位置覆盖。适合只有某一个目录做了持久化挂载的主机，或者想把数据库放到 `server/data` 之外的场景。示例：`/app/server/data/freellmapi.db`。 |
| `FREEAPI_DB_BACKUP_PATH` | 未设置 | 可选的加密 SQLite 备份目标（文件路径）。启动时若配置的数据库文件缺失，FreeLLMAPI 会恢复这份备份；运行期间则定期上传新的备份。 |
| `FREEAPI_DB_BACKUP_URL` | 未设置 | HTTP(S) 备份目标，上面路径的替代方案。 |
| `FREEAPI_DB_BACKUP_TARGET` | 未设置 | 备份目标的通用名称：可以是文件路径，也可以是 HTTP(S) URL。三个目标变量都接受这两种形式。设置了多个时，`FREEAPI_DB_BACKUP_TARGET` 优先，其次 `FREEAPI_DB_BACKUP_URL`，最后 `FREEAPI_DB_BACKUP_PATH`。设置了但值为空的变量也算已设置，会关闭备份。 |
| `FREEAPI_DB_BACKUP_TOKEN` | 未设置 | 向 `FREEAPI_DB_BACKUP_URL` 上传时可选的 bearer 令牌。 |
| `FREEAPI_DB_BACKUP_KEY` | 省略时使用 `ENCRYPTION_KEY` | 备份信封专用的 64 位十六进制密钥，可与主密钥分开。 |
| `FREEAPI_DB_BACKUP_INTERVAL_MS` | `300000`（5 分钟） | 后台备份之间的间隔。 |
| `AUTO_BACKUP_DUMP_RETENTION` | `10` | Backups 页面自动转储文件的数量上限（#1675）：保留来源为 `scheduled` 或 `pre-update` 的最新 N 个转储，在下次写入转储时删除更早的文件及其记录。手动与 pre-restore 转储永不被自动删除。`0` 表示禁用清理（永久保留所有自动转储）。 |
| `FREEAPI_CONFIG_PATH` | 未设置 | 可选的声明式启动配置：指向一个 JSON 文件的路径，每次启动都会在迁移之后幂等地应用。示例：`/app/server/data/freellmapi.config.json`。 |
| `FREEAPI_CONFIG_JSON` | 未设置 | 同样的声明式配置，以内联方式而非文件给出，例如 `{"keys":[{"platform":"groq","key":"gsk_...","label":"main"}],"routing":{"strategy":"balanced"}}`。 |
| `FREELLMAPI_UPDATE_CHECK` | 启用 | 手动的应用更新检查器。设为 `off` 可把它从设置页隐藏，并阻止 Git 发现和对外发出的更新检查请求。这也会一并关掉自动版本提醒——那是另一个独立的仪表盘设置项（设置 > 常规），在被打开之前始终保持关闭。 |
| `FREELLMAPI_UPDATE_GITHUB_TOKEN` | 空（匿名检查） | 仅用于对 GitHub 做更新检查的令牌。检查器默认匿名；只有在需要更高限额时才使用窄权限令牌。通用的 `GITHUB_TOKEN` 会被有意忽略。 |
| `FREELLMAPI_COMMIT_SHA` | 由官方构建注入 | 标识确切提交的构建元数据。一般不应写进 `.env`。 |
| `FREELLMAPI_INSTALL_METHOD` | 由官方构建注入（Docker 镜像设为 `docker`） | 更新检查器使用的安装类型元数据。一般不应写进 `.env`。 |
| `CLIENT_DIST` | 随附的客户端构建 | 指向要伺服的预构建客户端 `dist` 目录的路径。只有单独构建仪表盘时才需要设置。 |
| `FREEAPI_ENV_PATH` | 仓库根目录下的 `.env` | 要加载的 `.env` 文件的显式路径。对嵌入式场景有用（例如桌面应用，代码从打包内部运行）；dotenv 对缺失文件静默忽略。 |

留存说明：上面的请求分析、服务器日志、额度观测、搜索日志和决策日志界限由同一个清理轮次执行（`server/src/services/request-retention.ts` 中的 `pruneRequestAnalytics`）。它在一条请求写入请求分析之后运行，也由一个 5 分钟的定时任务（`startRetentionSweep`）运行，所以收不到请求的服务器也会清理这些表。两个调用方共用同一个闸门：清理轮次最多每 60 秒运行一次；「每日」的额度观测清理和按小时聚合的清理也都在这同一个轮次里按闸门执行。

## 幂等性

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `IDEMPOTENCY_TTL_MS` | `86400000`（24 小时） | 已完成的 `Idempotency-Key` 认领的重放窗口（`server/src/services/idempotency.ts:36,40-42`，`.env.example` 尚未列出——`24*60*60*1000`）。每次调用时经 `envNum()` 读取，测试可以实时切换；非有限值或负值 → 回退到默认值。只存储调用方密钥的 SHA-256 哈希（`hashIdempotencyKey`，从不存原始密钥），并与指纹 `SHA-256(model+messages+temperature+top_p+max_tokens+tools+tool_choice)` 绑定。同一密钥 + 同一指纹 → 以零提供方成本重放原始的 `200` 与正文，并带 `X-Routed-Via: idempotency`；同一密钥 + 不同指纹 → `409 idempotency_key_conflict`。只适用于非流式的 `POST /v1/chat/completions`（`stream:true` 一律绕过；`finish_reason: length` 被截断的回合不存储）。原始请求仍在进行中时到达的重复请求**不会**被去重——只有已完成的响应才可被认领，所以两次尝试都会执行（提交 `95bc46f` 修正了文件头注释以如实说明这一点；刻意不采用带短 TTL 的待定认领，因为那可能把某个密钥卡死——`server/src/services/idempotency.ts:16-20`）。过期行会在下一次 `storeIdempotencyResult` 时按 `key_hash` 清扫（`DELETE … WHERE expires_at_ms <= ?`），所有过期行也会被 60 秒清理轮次删除（`server/src/services/request-retention.ts` 中的 `pruneExpiredClaims`）。 |
