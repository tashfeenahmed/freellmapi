[English](../../en/architecture/06-observability.md) · **简体中文**

# 可观测性 —— 深度剖析

> **源码：** `server/src/lib/server-logs.ts`、`server/src/routes/logs.ts`、`server/src/lib/request-log.ts`、`server/src/lib/log-redaction.ts`、`server/src/lib/attempt-trace.ts`

## 1. 服务器日志查看器 (`server-logs.ts`)

> **面向用户的指南：** 仪表盘查看器、其双层存储、轮询 API（`/api/logs`，同时返回各级别计数，以及 `/api/logs/clear`）、环境变量和 React 客户端实现，记录在 **[`logs/01-server-logs-viewer.md`](../logs/01-server-logs-viewer.md)**。本节介绍该指南刻意略去的内部实现。

存储在单一的、基于 `sinceId` 的 ID 空间之后，保有一个 1000 条的内存环（全部级别）和一张持久化的 `server_logs` SQLite 表（仅 warn/error）。面向运维的契约（各层容量、留存、游标语义、请求/响应形状）见[服务器日志查看器指南](../logs/01-server-logs-viewer.md#双层存储)及其 [API 契约](../logs/01-server-logs-viewer.md#api-契约)。

### 入口路径

```
console.log/warn/error/debug/trace
    │
    ▼
lib/log-redaction.ts (console 包装器)
    ├─ 脱敏机密（API 密钥、令牌、认证头等）
    ▼
server-logs.ts.recordConsoleLine(level, args)
    ├─ 格式化参数（Error → 堆栈、对象 → inspect 深度 2）
    ├─ 噪音过滤 + 长度上限
    ├─ 推入环（>1000 则 splice）
    └─ 若 level ∈ {warn, error} → persist(entry) → INSERT INTO server_logs
```

**重入守卫**：
- `mirroring` —— `providerLog()` 经包装过的 console 镜像回 stdout；防二次入口。
- `persisting` —— DB 层会记日志（忙超时、权限）；跳过持久化写但环仍收。
- `seeding` —— 启动种子探 DB，那也能记日志。

### 结构化提供方日志

```typescript
providerLog(level, message, { provider, model, event, requestId })
```

- 带元数据记录供仪表盘过滤，**并**镜像到 stdout（已脱敏）。
- 用于：健康检查器、冷却探测、模型探测、模型退役、预算提醒。

### 启动预加载

首次入口（或显式 `initServerLogs()` 调用）时：
1. 从 `server_logs` 的 `MAX(id)` 种子 `lastId`。
2. 预加载最近 200 条持久化行（最新优先，反转成最旧优先进环）。
3. 把持久化最大 ID **之上**的任何启动前环条目**重打戳**（ID 跨层唯一）。

### 查询与维护

公开查询 API（`queryLogs({ levels, q, provider, event, sinceId, limit })`）、级别计数徽章（`levelCounts()`）以及清空/重置行为（`clearLogs()`、`resetServerLogsForTest()`）在[服务器日志查看器 API 契约](../logs/01-server-logs-viewer.md#api-契约)中规定。ID 计数器在 `clearLogs()` 后保留，因此仪表盘游标永远不会看到重复的 ID。

### 桌面端文件日志器

桌面应用没有连接终端，所以它不依赖内存环，而是把每一行 console 输出分流到**文件日志器**（`desktop/src/logger.ts`，于 `90aaa5b` 加入）：`<数据目录>/logs/freeapi.log`，外加一个轮转出的 `freeapi.log.1`，各 1 MB。同一个脱敏包装器同时供给环（服务端）和文件（桌面端），所以机密也永远不会写进文件。桌面端的密码重置码就出现在这里——见[安装与部署](../install/01-install.md)的常见问题“日志在哪里？”。

---

## 2. 请求分析 (`request-log.ts`)

### 逐请求行 (`requests` 表)

| 列 | 来源 |
|--------|--------|
| `platform`, `model_id`, `key_id` | RouteResult |
| `request_type` | `'chat'`（默认）、`'embedding'`、`'moderation'`、`'rerank'`、`'search'`，或媒体行的模态（如 `'image'`、`'transcription'`） |
| `status` | `'success' \| 'error' \| 'canceled'` |
| `input_tokens`, `output_tokens` | 提供方用量 + 估算 |
| `latency_ms` | 挂钟 |
| `ttfb_ms` | 首词元（内容**或**推理） |
| `error` | 脱敏提供方消息 |
| `created_at` | 时间戳（SQLite `datetime('now')`，UTC） |
| `client_ip` | 调用方 IP 地址，按原样存储（不做哈希），显示在仪表盘的最近调用中。`REQUEST_ANALYTICS_LOG_CLIENT=false` 时改存 `NULL` |
| `client_user_agent` | 调用方 `User-Agent`，取前 256 个字符（同一开关） |
| `client_agent` | 从请求识别出的客户端类别（同一开关） |
| `served_model` | 上游报的模型（可观测性） |
| `attempts_request_id` | 回退中途的失败行上：保存尝试轨迹的终端行 |
| `caller` | 产生该请求的网关通路 |

### `execution_id` 与 `caller` 维度

聊天补全路由发出的每个 JSON 响应体——成功、缓存/幂等重放、错误一律——都带一个
顶层 `execution_id`，其值与 `X-Request-ID` 头相同，于是只留下响应体的客户端也能
找回对应行及其尝试轨迹。它盖在**出站副本**上，因此重放的缓存命中报的是*本次*请求
的 id，而不是当初填充缓存那次的。流式帧不带它（那里由头部承载）。

`requests.caller` 记录请求来自哪个面：目前所有推理通路都写 `http`（OpenAI 兼容
代理、`/v1/responses`、`/v1/messages`、Ollama 与 Gemini 线路、fusion 子调用，以及
`ask_freellmapi`）。MCP 推理工具刻意绕回同一个本地 `/v1/chat/completions` 路由，因此
继承完全相同的路由、回退、缓存、词元核算和错误处理，而不必维护第二套推理实现。其他
`/mcp` 工具是本地的内省/控制调用。仪表盘试验台调用的也是与其他客户端相同的 HTTP 端点。
该列是自由文本，新增一个面无需迁移。

### 尝试轨迹 (`request_attempts` 表)

每个尝试一行：

| 列 | 用途 |
|--------|---------|
| `request_id` | FK 到终端 `requests` 行 |
| `ordinal` | 0-based |
| `platform`, `model_id` | 试了什么 |
| `key_ordinal`, `key_label` | 本请求内的密钥序号和尝试时的密钥标签（从不存密钥 id） |
| `outcome` | `ok` / `committed` / `client_abort` 或一个 `AttemptErrorClass`（auth、rate_limited、upstream_error、...） |
| `start_offset_ms`, `duration_ms` | 相对回退开始的偏移、逐尝试挂钟 |
| `error_summary` | 脱敏提供方消息（≤200 字符） |

- 响应结束后每个请求写一次，包括成功的最后一次尝试。`X-Fallback-Trail` / `X-Fallback-Detail` 头来自同一个内存轨迹，不来自此表。
- 让仪表盘能按请求钻取。

### 聚合（`request_hourly` 表 + `settings` 中的累计总数）

`logRequest()` 在同一事务中更新每小时一行的 `request_hourly`（请求数、成功/错误数、输入/输出词元）和累计的 `total_requests` / `total_input_tokens` / `total_output_tokens` 设置，所以原始行被修剪后总数仍保留。仪表盘图表（24h / 7d / 30d / 90d 窗口）：
- 延迟 p50 / p95 / p99
- TTFB p50 / p95
- 词元吞吐
- 成功率
- 估算成本节省
- 按提供方 / 模型 / 密钥细分

---

## 3. 日志脱敏 (`log-redaction.ts`)

### 脱敏什么

| 模式 | 替换 |
|---------|-------------|
| `Bearer <token>` | `Bearer [redacted]` |
| `x-api-key: <key>` | `x-api-key: [redacted-key]` |
| `x-goog-api-key: <key>` | `x-goog-api-key: [redacted-key]` |
| 已知提供方密钥前缀（`sk-`、`gsk_`、`AIza…`、`hf_`、`freellmapi-`、…） | `[redacted-key]` |
| 查询串、环境变量输出和 JSON 正文中的 `api_key=`、`token=`、`secret=`、`password=`、`encryption_key=`、… | `<name>=[redacted-key]` |
| JWT、带点的组合密钥、32+ 字符的字母数字串 | `[redacted-token]` |

- 在 console 包装器单次通过 → **所有**日志路径（console、providerLog、启动行）都被脱敏。
- 幂等：已脱敏文本原样通过。

---

## 4. 尝试追踪 (`attempt-trace.ts`)

### AsyncLocalStorage 作用域

每个请求得一个 `AsyncLocalStorage<RequestTrace>` 作用域：

```typescript
interface RequestTrace {
  records: AttemptTraceRecord[];
  requestRowIds: number[]; // 本次运行记录的 `requests` 行；最后一个是终端行
}

interface AttemptTraceRecord {
  ordinal: number;         // 回退中的 0-based 位置
  platform: string;
  modelId: string;
  keyOrdinal: number;      // 本请求内 1-based
  keyLabel: string | null; // 尝试时的 api_keys.label
  outcome: AttemptOutcome; // 'ok' | 'committed' | 'client_abort' | AttemptErrorClass
  startOffsetMs: number;   // 相对请求开始
  durationMs: number;
  errorSummary: string | null; // 脱敏、≤200 字符
}
```

- `runWithRequestTrace(trace, fn)` 包装回退循环。
- `runFallbackLoop()` 记录每次尝试的开始偏移、时长、结果和摘要。
- `getRequestTrace()` 读当前作用域（给 `X-Fallback-Detail` 头）。

### 结果

| 结果 | 含义 |
|---------|---------|
| `ok` | 该尝试产生了客户端收到的响应 |
| `committed` | 流已刷出真实字节，然后没有正常结束 |
| `client_abort` | 客户端在尝试中途断开；不做失败记账 |
| 一个 `AttemptErrorClass`（`rate_limited`、`timeout`、`auth`、…） | 尝试失败，循环转移到下一个 |

---

## 5. 健康端点 (`/api/health`、`/livez`、`/readyz`、`/v1/providers`)

| 端点 | 用途 |
|----------|---------|
| `GET /livez` | 进程活着：DB 可达且加密密钥已加载，否则 503（k8s 存活探针） |
| `GET /readyz` | 可服务：DB 可达且至少一个启用的密钥状态为 `healthy` 或 `unknown`，否则 503 带 `reason`。它不看冷却和速率窗口：提供方暂时全部被限速时网关仍算就绪，编排器不会重启或摘除它。该状态请看 `/v1/providers` |
| `GET /v1/providers` | 需统一密钥。供元网关使用的逐提供方状态：`{providers: [{platform, name, status, keys, resume_at?, cooling_routes?, last_error?, requests_remaining_pct?}], counts}`。仅当该提供方没有任何启用的模型此刻有可用密钥时（与路由和 `/v1/models` 的 `execution_status` 使用同一检查），`status` 才为 `rate_limited`；单个模型或密钥冷却不会标记整个提供方。速率窗口用满（rpm/rpd/tpm/tpd、提供方级上限、月度预算用完）与冷却同样计入，因为路由也会跳过该密钥。`resume_at`（仅在 `rate_limited` 时出现）是最早一条冷却路由恢复的时间；若没有任何路由处于冷却、只是速率窗口用满，则不返回该字段。`cooling_routes`（可选）统计此刻处于冷却的 (模型, 密钥) 路由数，让部分路由冷却的 `healthy` 提供方也可见。 |
| `GET /api/health` | 需仪表盘鉴权。完整状态：`{platforms: [{platform, hasProvider, totalKeys, healthyKeys, rateLimitedKeys, invalidKeys, errorKeys, unknownKeys, enabledKeys}], keys: [...], quotaStates, degradation, keyStore: {decryptable}}` |

- 降级模式经 `degradation.getDegradationStatus()` 上报。
- 提供方健康来自 `api_keys` 状态（healthy/unknown/rate_limited/invalid/error）。

---

## 6. 路由追踪头部（每个响应都有）

| 头部 | 值 |
|--------|-------|
| `X-Request-ID` | UUID（或客户端 `x-request-id`） |
| `X-Routed-Via` | `platform/model` (safeHeaderValue) |
| `X-Fallback-Attempts` | 成功/耗尽前的失败跳数 |
| `X-Fallback-Trail` | `platform/model keyN=class; …`（最多 10，1KB） |
| `X-Fallback-Detail` | **可选**：`platform/model keyN=outcome t=start+dur msg=summary; …`（2KB） |
| `Retry-After` | 到最近冷却过期的秒数（429 耗尽） |
| `X-FreeLLM-Cache` | `HIT` / `MISS` / `OFF`（响应缓存） |
| `X-FreeLLM-Compress` | 压缩管线元数据 |

---

## 7. 仪表盘分析页

| 页 | 数据源 |
|------|-------------|
| **分析** | `requests` + `request_hourly` + 累计总数；响应缓存统计来自 `GET /api/cache/stats` |
| **模型** | 逐模型延迟、词元、成功率、成本节省 |
| **密钥** | 逐密钥健康、用量、冷却、重校验历史 |
| **日志** | `server_logs` 环 + 持久化（按级别、提供方、搜索过滤） |

---

## 8. 关键函数 (server-logs.ts)

| 函数 | 用途 |
|----------|---------|
| `recordLogEntry(options)` | 单一入口（console 抽头、providerLog、启动预加载） |
| `recordConsoleLine(level, args)` | 被 log-redaction 包装器调 |
| `providerLog(level, message, meta)` | 结构化 + stdout 镜像 |
| `initServerLogs()` | 强制种子/预加载（首次轮询时路由调） |
| `queryLogs(query)` | 过滤、分页、游标式 |
| `levelCounts()` | 仪表盘徽章 |
| `currentMaxId()` | 游标上界 |
| `clearLogs()` | 清两层（ID 计数器保留） |
| `resetServerLogsForTest()` | 测试冷启动模拟 |

---

## 9. 关键函数 (request-log.ts)

| 函数 | 用途 |
|----------|---------|
| `logRequest(platform, modelId, keyId, status, inTokens, outTokens, latencyMs, error, ttfbMs, requestedModel, servedModel, caller, failureAttribution)` | 插入请求行 + 更新 `request_hourly` 和累计总数 |
| `persistRequestAttempts(trace)` | 批量插入尝试轨迹，关联到终端行 |

---

## 10. 环境变量

| 变量 | 默认值 | 用途 |
|----------|---------|---------|
| `RESPONSE_CACHE` | `0` | 启用响应缓存（可选） |
| `REQUEST_MAX_TOKENS_BUDGET` | `0`（关） | 逐请求词元天花板 |
| `FALLBACK_TIME_BUDGET_MS` | `45000` | 重试预算（影响耗尽） |
| `MAX_CONSECUTIVE_UPSTREAM_FAILS` | `0`（关） | 断路器阈值 |
| `FALLBACK_DETAIL_HEADER` | `0` | 可选 X-Fallback-Detail |
| `COOLDOWN_PROBE_DISABLED` | `0` | 探测任务熔断开关 |

---

## 11. 隐私与安全

- **日志无 PII**：请求体从不记。仅元数据（模型、平台、词元、延迟、脱敏错误）。
- **先脱敏**：Console 包装器在 `server-logs` 看到行前先脱敏。
- **单用户设计**：无多租户日志隔离需求。
- **本地优先**：除非操作员配置外部日志传输，日志永不出机器。

---

## 12. 表

```sql
-- 服务器日志（仅 warn/error，跨重启保留）
CREATE TABLE server_logs (
  id INTEGER PRIMARY KEY,
  level TEXT CHECK(level IN ('warn','error')),
  source TEXT, provider TEXT, model TEXT, event TEXT, request_id TEXT,
  message TEXT, created_at_ms INTEGER
);

-- 逐请求分析
CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  platform TEXT, model_id TEXT, key_id INTEGER,
  request_type TEXT, status TEXT,
  input_tokens INTEGER, output_tokens INTEGER,
  latency_ms INTEGER, ttfb_ms INTEGER,
  error TEXT, created_at TEXT,
  requested_model TEXT, served_model TEXT,
  client_ip TEXT, client_user_agent TEXT, client_agent TEXT,
  caller TEXT, model_db_id INTEGER, media_model_db_id INTEGER,
  failure_attribution TEXT, attempts_request_id INTEGER
);

-- 逐尝试轨迹
CREATE TABLE request_attempts (
  id INTEGER PRIMARY KEY,
  request_id INTEGER REFERENCES requests(id) ON DELETE CASCADE, ordinal INTEGER,
  platform TEXT, model_id TEXT, key_ordinal INTEGER, key_label TEXT,
  outcome TEXT, start_offset_ms INTEGER, duration_ms INTEGER,
  error_summary TEXT
);

-- 每小时聚合（logRequest 在同一事务中更新）
CREATE TABLE request_hourly (
  hour TEXT PRIMARY KEY,
  total_requests INTEGER, success_count INTEGER, error_count INTEGER,
  input_tokens INTEGER, output_tokens INTEGER
);
```