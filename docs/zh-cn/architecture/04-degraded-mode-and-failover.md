[English](../../en/architecture/04-degraded-mode-and-failover.md) · **简体中文**

# 降级模式与回退 —— 深度剖析

> **源码：** `server/src/services/degradation.ts`、`server/src/lib/fallback-loop.ts`、`server/src/routes/proxy.ts`、`server/src/services/ratelimit.ts`、`server/src/services/idempotency.ts`

> **交叉引用：** `Idempotency-Key` 面向客户端的契约（请求头、重放/409/未命中、指纹、TTL、curl 示例）见 [`../api/02-idempotency.md`](../api/02-idempotency.md)。本文件说明该重放如何与故障转移交互。

## 1. 降级模式状态机 (f412e97)

### 目的

当大量启用的提供方同时挂掉时，逐请求探测和老虎机探索只会在死路上烧重试预算。降级模式状态机跟踪**健康提供方比率**（由定时健康巡检驱动），一旦比率在持续期内跌破阈值，就把网关翻进降级态。

### 状态机

```
┌─────────────┐     比率 < 阈值 持续 DEGRADED_ENTRY_GRACE_MS     ┌─────────────┐
│   normal    │ ─────────────────────────────────────────────────────▶ │  degraded   │
└─────────────┘                                                       └─────────────┘
      ▲                                                                     │
      │     比率 ≥ 阈值 持续 DEGRADED_EXIT_GRACE_MS                       │
      └────────────────────────────────────────────────────────────────────┘
```

### 参数（环境变量可调）

| 变量 | 默认值 | 含义 |
|----------|---------|---------|
| `DEGRADED_HEALTHY_RATIO` | 0.5 | 必须有 ≥1 可用密钥的提供方占比 |
| `DEGRADED_MIN_PROVIDERS` | 3 | 评估用的最少启用提供方数（单提供方部署不抖动） |
| `DEGRADED_ENTRY_GRACE_MS` | 60,000 | 低于阈值多久后进入降级 |
| `DEGRADED_EXIT_GRACE_MS` | 120,000 | 高于阈值多久后退出（更长 = 迟滞） |

### 健康快照

```typescript
interface HealthSnapshot {
  healthyProviders: number  // 有 ≥1 密钥处于 {healthy, unknown} 的启用提供方数
  totalProviders: number    // 有 ≥1 密钥的启用提供方数（任意状态）
  ratio: number             // healthy / total（total=0 时为 1）
}
```

- `unknown` 算健康（未探测密钥 = 探测说不行前视为可用）。
- 每次健康巡检 + 按需（仪表盘、路由器入口）从 `api_keys` 表算出。

### 降级态下的行为变化

| 方面 | 正常 | 降级 |
|--------|--------|----------|
| 老虎机探索 | 10% 底线（若开启） | **禁用** —— 只按剩余健康提供方的评分顺序 |
| 路由器 | 路由时查 `isDegraded()` | 同 |
| 健康端点 | 报 `state: 'normal'` | 报 `state: 'degraded', degradedAt: timestamp` |
| 日志 | — | 进入时 `console.warn`，退出时 `console.log` |

### API

```typescript
isDegraded(): boolean                    // 只读，路由器用
getDegradationStatus(): DegradationStatus // {healthyProviders, totalProviders, ratio, state, degradedAt}
updateDegradationState(now?): DegradationStatus // 每次健康巡检后调
resetDegradationState()                  // 测试、启动后重探
```

---

## 2. 重试预算与对冲 (1d2226a)

### 挂钟重试预算

- **默认**：45 s（`FALLBACK_TIME_BUDGET_MS`、设置 `fallback_time_budget_ms`、0 = 关）。
- **在每次重试**前检查（尝试 ≥ 1）。尝试 0 总跑；尝试 1 总跑（这样尝试 0 即使耗尽整个预算，回退在结构上也是可能的）。
- **耗尽渲染**：`timedOut: true` + `budgetMs` 在 `ExhaustionContext` 里 → 消息含 "(stopped early: retry time budget 45s exceeded)"（429 路径上为 "(retry time budget 45s exceeded)"）。

### 对冲（中止在途）

> v2 前：预算只拒绝**发起**下一次重试。一个停滞的尝试能跑几分钟，卡住链。
>
> **v2 (1d2226a)**：预算中途过期时，`abortInFlight()` 经 `AbortController` 取消上游取获（穿进 `CompletionOptions.signal`）。

```typescript
// 在 fallback-loop.ts 里
abortInFlight: () => hedgeAbort.abort(newHedgeAbortError())
```

- `HedgeAbortError` 是**非提供方健康** → 无冷却、无惩罚、无限额学习。例外：被中止的尝试单独运行了 ≥75% 的预算（`HEDGE_BENCH_MIN_SILENT_FRACTION`）时，按普通可重试失败记账（冷却和惩罚）。
- 渲染 `timedOut` 耗尽（不是提供方失败）。
- 流式面在首字节/头部刷出时调 `ctx.disarmHedge()` —— 过了那点答案已经在路上了，杀掉它只会为了无回退收益而截断健康响应。

### 断路器护栏

- `max_consecutive_upstream_fails`（设置 `max_consecutive_upstream_fails`，默认 0 = 关）。
- 计数尝试循环里连续的可重试上游失败。
- 触发 → `ExhaustionContext` 里的 `breakerFails` → **503 service_unavailable** 并带 "upstream_unhealthy" 码。
- "The enabled pool looks unhealthy right now, so the remaining candidates were skipped instead of burning quota on them."

---

## 3. X-Fallback-Detail 头 (8cb75ac)

### 目的

`X-Fallback-Trail` 告诉**哪些跳烧了、为什么**。`X-Fallback-Detail` 加上**烧了多久**——这是智能体重构不出来的部分（一个 40s 响应：一家卡了 39s vs 四家快速失败）。

### 格式

```
X-Fallback-Detail: platform/model keyN=outcome t=startOffset+durationMs msg=summary; +N more
```

- **逐跳耗时** + 脱敏提供方消息。
- **可选**：`FALLBACK_DETAIL_HEADER=1` 或设置 `expose_fallback_detail_header`（设置优先）。
- **预算**：总计 2048 字符，单条消息摘要 120 字符，最多显示 10 跳。
- **仅失败跳**：当前服务的跳在头部开着时不可知（dispatch 返回后才记），所以不显示。

### 示例

```
X-Fallback-Detail: google/gemini-2.5-pro key1=rate_limited t=0+1205ms msg=429 Quota exceeded; groq/llama-3.3-70b key2=upstream_error t=1205+3450ms msg=503 Service unavailable; +1 more
```

### 实现

```typescript
// fallback-loop.ts
formatAttemptDetail(records: AttemptTraceRecord[]): string
// AttemptTraceRecord: {platform, modelId, keyOrdinal, outcome, startOffsetMs, durationMs, errorSummary}

// 响应上设置（flush 前）：
if (isFallbackDetailHeaderEnabled() && records?.length) {
  res.setHeader('X-Fallback-Detail', safeHeaderValue(formatAttemptDetail(records), 2048));
}
```

---

## 4. 裸 Safe/Unsafe 分类输出回退 (a961d93)

### 问题

某些中继（目前只有 Kilo）把裸的 `"safe"` 或 `"unsafe"` 分类词作为**整个补全**吐出来，而不是被请求的答案。这是上游内容过滤器，不是模型输出。

### 修复

```typescript
// proxy.ts，非流补全后：
const text = completionTextFromChat(result);
if (!text) { throw empty completion... }

// #809：中继吐裸分类输出时回退
if (isUpstreamClassificationOutput(text, route.platform)) {
  throw Object.assign(
    new Error(`empty completion from ${route.displayName} (upstream classification output)`),
    result.choices?.[0]?.finish_reason === 'length' ? { skipBench: true } : {},
  );
}
```

- `isUpstreamClassificationOutput(text, platform)` 在 `CLASSIFICATION_RELAY_PLATFORMS` 中的平台（目前只有 `kilo`）上检查精确的 `"safe"` / `"unsafe"`（大小写不敏感、去首尾空白）。在任何平台上，它也匹配简短的中继内联额度通知（"to prevent abuse of free resources…"）。
- 视同空补全：**回退**，`finish_reason === 'length'` 时 `skipBench: true`（推理吃光预算）。
- 流式路径：流结束时对累积文本做同一检查。

---

## 5. 统一回退循环 (`lib/fallback-loop.ts`)

### 所有面共享

| 面 | 路由 | 派发 |
|---------|-------|----------|
| `/v1/chat/completions` | `proxy.ts` | SSE 流式 + 非流 |
| `/v1/responses` | `responses.ts` | Responses API 分帧 |
| `/v1/messages` | `anthropic.ts` | Anthropic SSE 事件 |
| `/v1/completions` | `proxy.ts` | 旧版 text_completion SSE |

### 循环契约

```typescript
interface FallbackHooks {
  maxRetries?: number;              // 默认 20
  timeBudgetMs?: number;            // 默认 getFallbackTimeBudgetMs()
  breakerLimit?: number;            // 默认 getMaxConsecutiveUpstreamFails()
  attemptLog?: AttemptRecord[];     // 突变，用于 X-Fallback-Trail
  state: FallbackState;             // skipKeys, skipModels, skipPlatforms
  clientGone?: () => boolean;       // 每次重试前查
  abortInFlight?: () => void;       // 对冲 (v2)
  route(attempt): RouteResult;      // 同步耗尽时抛 RouteError
  dispatch(route, attempt, ctx): Promise<'done' | 'committed'>;
  logFailure(route, err, attempt): void;
  onFatal(route, err, attempt): void;           // 非可重试 → 502
  onRoutingExhausted(lastError, routeErr, exhaustion, info): void; // 零尝试
  onExhausted(exhaustion, info): void;          // 重试耗尽
}
```

### 尝试分类 (recordRetryableFailure)

| 错误 | 跳过范围 | 冷却 | 模型惩罚 | 限额学习 |
|-------|------------|------|---------------|-------------|
| 401 无效密钥（也包括说明 API 密钥无效的 403） | 密钥 | 5 min | 否 | 否 |
| 402 需付款（也包括以 429/403 返回的余额不足） | **密钥，覆盖该平台全部模型** (#1239) | 24h | 否 (#2271) | 否 |
| 403 账号被停用 | **密钥，覆盖该平台全部模型**；本次请求跳过该平台 | 24h | 否 (#2271) | 否 |
| 403 模型被禁，或套餐不包含该模型 | **模型** | 24h | 轻 (1)\* | 否 |
| 403 账号需要先完成某个步骤：绑定 Discord、验证邮箱、添加银行卡 (#2706) | 密钥 | 24h | 否 | 否 |
| 同一密钥连续 402 或不带原因的 403 (#2490、#2429) | **密钥，覆盖该平台全部模型** | 24h | 与单次失败相同 | 否 |
| 429 每日耗尽 | 模型+密钥 | Retry-After，否则到下一个 UTC 午夜（Gemini：下一个太平洋时间午夜，不会更短） | **重 (3)**\* | 是 |
| 429 瞬时 (rpm/tpm) | 密钥 | 90s / 阶梯 | 重 (3)\* | 是 |
| 5xx / 超时 / 传输 | **平台** (#788) | 90s / 阶梯 | 轻 (1)\* | 否 |
| 空补全（仅推理） | **模型** (#2519) | `finish_reason=length` 时豁免（直到连续 3 次） | 否 | 否 |
| 上下文过大 | 模型 | — | 否 | 是（上下文窗口） |
| response_format 被忽略 | 模型 | — | 否 | 否 |
| 无效工具参数 | 密钥 | — | 否 | 否 |

\* 仅当该模型没有其他可用密钥时。开启提供方时段归因（`routing_provider_moment_attribution`）后，429 / 5xx / 超时 / 传输失败不计模型惩罚。

### 模型级失败停用 (#806)

- 15 分钟内跨密钥 3 次可重试失败 → 模型在**其所有密钥**上停用 10 分钟（启发式、可探测）。
- 密钥级和账号级失败（401、402、账号被停用）以及 APINex 签到不计入：它们与模型本身无关（#2271）。
- 一次服务成功的请求清空失败窗口。

### 空补全连击限制 (#751)

- 同一模型+密钥上连续 3 次推理截断补全 → 豁免取消 → 正常冷却/惩罚/限额学习生效。
- 成功或正常惩罚失败时重置。

### 提供方级跳过 (#788)

- 5xx / 超时 / 传输 / 降级 → `skipPlatforms.add(platform)`。
- 只指明某个模型繁忙的 5xx（Google：“This model is currently experiencing high demand”）只排除该模型（#1757）。同一平台有两个不同的模型繁忙后（`BUSY_MODELS_PLATFORM_LIMIT`），先尝试其他提供方；只有它们都无法服务时，才会再次尝试该平台（#2779）。
- 整个提供方在本请求里排除——循环直接跳到下一提供方，而不是按密钥烧一跳。

### 耗尽渲染 (exhaustedRetryError)

**按尝试类最具体优先聚合：**

1. **全 auth** → 502 `provider_error` (`provider_authentication_failed`) —— 区别于限流，从不怪客户端密钥。
2. **全 context_too_large** → 413 `invalid_request_error` (`context_length_exceeded`)。
3. **全 model_not_found** → 404 `invalid_request_error` (`model_not_found`)。
4. **末尾错误 = degraded 400**（NVIDIA NIM） → 503 `service_unavailable` (`provider_degraded`)。
5. **全 provider_bad_request**（或无 trail 的旧形态且末尾错误 = 提供方坏请求） → 400 `invalid_request_error` (`provider_rejected_request`)。混合 trail 中仅部分为坏请求时落到第 9 条——末尾一跳的形态不再单独归咎于调用方请求（#1239）。
6. **全 method_not_allowed**（中继入口返回 405） → 502 `provider_error` (`upstream_failed`)，消息指向入口，而不是请求。
7. **断路器** → 503 `service_unavailable` (`upstream_unhealthy`)。
8. **全 UNAVAILABLE_UNTIL_KNOWN_TIME**（rate_limited、daily_quota_exhausted、out_of_credits、forbidden） → 429 `rate_limit_error` (`rate_limit_exceeded`) 带 `retryAtMs` + `Retry-After`。
9. **混合/其他** → 502 `provider_error` (`upstream_failed`) —— 绝不 500（那是我们的 bug）。消息带有按类别的计数（`provider_bad_request ×5, out_of_credits ×3`），并且只有在没有任何一跳是提供方侧的请求拒绝时，才会说“not a problem with your request”。

**账号或套餐被拒绝 (#2706)：** 如果每条路由上唯一的障碍都是说明了用户该做什么的 403，则返回 400 `permission_error` (`provider_account_action_required`)，引用提供方的原文，不带 `Retry-After`。24h 停用期间的请求得到相同的回答：`getAccountRefusal` 从请求日志中读回原因。之所以用 400，是因为编程代理会把 403 当作自己的登录问题。混合链路仍按第 8、9 条处理，429 只统计其他路由。

**同步耗尽（零尝试）：** `routingExhaustionBody(routeErr)` 把 diagnostics 映射到同一分类：
- 全配置（无密钥、无提供方） → 400 `no_providers_configured`，因为编程代理会多次重发 503 才显示错误；若有已启用的密钥只是健康检查失败，则仍为 503
- 全 too_large (+ 配置) → 413 `context_length_exceeded`
- 部分 time_bound、其余配置/too_large → 429 带 `retryAtMs`
- 否则 → 429 `routing_exhausted`

---

## 6. 尝试轨迹与头部

### X-Fallback-Attempts

成功**和**耗尽响应上、本次响应前的失败跳数。

### X-Fallback-Trail

```
platform/model key1=class; platform/model key2=class; +N more
```

- `class` ∈ `AttemptErrorClass`（auth、out_of_credits、daily_quota_exhausted、model_not_found、forbidden、context_too_large、provider_bad_request、method_not_allowed、empty_completion、format_ignored、invalid_tool_arguments、timeout、rate_limited、upstream_error、error）。
- 最多显示 10 个，1024 字符上限。

### X-Fallback-Detail（可选）

见 §3 上文。

---

## 7. 关键函数 (degradation.ts)

| 函数 | 用途 |
|----------|---------|
| `computeHealthSnapshot()` | 读 `api_keys` → `{healthyProviders, totalProviders, ratio}` |
| `updateDegradationState(now)` | 状态机步进，健康巡检后调 |
| `isDegraded()` | 路由器闸门 |
| `getDegradationStatus()` | 仪表盘 + 健康端点 |
| `resetDegradationState()` | 测试 / 启动重探 |

---

## 8. 关键函数 (fallback-loop.ts)

| 函数 | 用途 |
|----------|---------|
| `runFallbackLoop(hooks)` | 主循环 |
| `newFallbackState()` | 新 `{skipKeys, skipModels, skipPlatforms}` |
| `cooldownDecisionForError(route, err)` | 阶梯 + Retry-After + 来源 |
| `recordRetryableFailure(route, err, state, now)` | 完整记账 |
| `recordAuthFailure(route, state)` | 401：跳密钥、5min 停用、触发重校验 |
| `recordUpstreamSuccess(route, tokens)` | 核算 + 清连击 + 标密钥健康 |
| `exhaustedRetryError(lastError, maxRetries, ctx)` | 诚实终态 + 响应体 |
| `routingExhaustionBody(routeErr)` | 从 diagnostics 来的零尝试耗尽 |
| `setFallbackHeaders(res, failedAttempts, trail)` | X-Fallback-Attempts + X-Fallback-Trail |
| `setExhaustionHeaders(res, body)` | 从 `retryAtMs` 算 Retry-After |
| `formatAttemptTrail(attempts)` | 耗尽消息里的尝试轨迹（`keyN: class`）；头部值在 `setFallbackHeaders` 里生成 |
| `formatAttemptDetail(records)` | X-Fallback-Detail 值 |
| `isFallbackDetailHeaderEnabled()` | 设置 → 环境 → false |
| `getFallbackTimeBudgetMs()` | 设置 → 环境 → 45s |
| `msUntilNextUtcMidnight()` | 没有 Retry-After 时的每日额度停用时长（非 Google） |
| `msUntilNextPacificMidnight()` | Google 的每日额度停用时长（Gemini 在太平洋时间午夜重置） |

---

## 9. 流程：请求进入降级网关

```
request → /v1/chat/completions
  ├─ isDegraded() = true
  │   └─ router: 探索 禁用，只按评分顺序
  ├─ runFallbackLoop()
  │   ├─ 尝试 0: route() → 最佳健康模型
  │   ├─ dispatch() → 429 每日耗尽
  │   │   └─ recordRetryableFailure() → 冷却（权威性：Retry-After，否则到下一个 UTC 午夜；Gemini：太平洋时间午夜）
  │   │   └─ skipKeys.add()（每日耗尽 = 该模型+密钥）
  │   ├─ 尝试 1: route() → 下一健康（遵守 skipKeys）
  │   ├─ ... 每次重试前预算检查 ...
  │   ├─ 预算中途过期于尝试 3
  │   │   └─ abortInFlight() → HedgeAbortError
  │   │   └─ 循环停、timedOut 耗尽
  │   └─ onExhausted() → 429 带 X-Fallback-Detail + Retry-After
  └─ 响应头：X-Fallback-Attempts、X-Fallback-Trail、X-Fallback-Detail
```

---

## 10. Idempotency-Key 重放 —— 与故障转移的交互

> 完整客户端契约：[`../api/02-idempotency.md`](../api/02-idempotency.md)。本节是架构侧的交叉引用。

### 在请求路径中的位置

```
request → /v1/chat/completions
  ├─ [路由之前、响应缓存查找之后] 幂等查找  (proxy.ts:~2488-2535)
  │   ├─ 命中 + 指纹匹配  → 重放 200，带 X-Routed-Via: idempotency（零成本、不路由）
  │   ├─ 命中 + 指纹不同 → 409 idempotency_key_conflict（快速失败、不打提供方）
  │   └─ 未命中 / 流式 / 无键 → runFallbackLoop() → 提供方
  └─ [成功之后，仅非流式] 若 finish_reason !== 'length' 则持久化响应
      └─ storeIdempotencyResult(keyHash, fingerprint, 200, body)  (proxy.ts:~3461-3476)
```

查找发生在响应缓存查找**之后**（缓存 `HIT` 先返回；缓存按请求内容做键，幂等按调用方的键哈希划分作用域），并在 `newFallbackState()` **之前**——重放从不进入回退循环、从不触碰 `routeRequest`，也从不消耗额度租约。

### 存储与重放的内容

- 只持久化 `SHA-256(key)` 与 `SHA-256(规范化的 model+messages+temperature/top_p/max_tokens/tools/tool_choice + 生成选项：stop、parallel_tool_calls、采样参数)` 指纹；原始键从不存储（`server/src/services/idempotency.ts:46-70` 中的 `hashIdempotencyKey`、`computeIdempotencyFingerprint`）。
- `response_status` + `response_body`（客户端收到的、经净化的 `outboundBody`）原样重放。重放不带 `X-Fallback-*` 头，也不写分析行——与缓存 `HIT` 同样的零成本语义。
- 流式（`stream: true`）与被截断的轮次（`finish_reason === 'length'`）从不存储——与响应缓存一致。

### 在途请求**不**去重（95bc46f）

第一个请求**仍在途时**到达的、带同一 `Idempotency-Key` 的第二个请求**不会**合并：只有**已完成**的认领可被认领，所以两者都会执行。第二次 `storeIdempotencyResult` 会替换第一次。要守住这个窗口，需要一个短 TTL 的 `pending` 认领，以免崩溃把某个键卡住 24 小时——这刻意不在范围内（`idempotency.ts:17-20`）。

### TTL 与过期

- `IDEMPOTENCY_TTL_MS`（默认 `24 h`，`idempotency.ts:40-42` 中的 `idempotencyTtlMs()`，带 `envNum` 防护）设置 `expires_at_ms = now + ttl`。
- 过期行在下一次 `storeIdempotencyResult` 时按 `key_hash` 惰性清扫（`DELETE WHERE key_hash = ? AND expires_at_ms <= ?`），并借助 `idx_idempotency_claims_expires` 索引；`expires_at_ms <= now` 的查找视为 `miss`。

### 与降级模式和对冲的交互

- `idempotency` 重放完全绕过 `isDegraded()`——它本身已是成功，不会查询路由器的探索闸门。
- 未命中（`miss`）后进入回退循环的请求，遵守正常的降级模式规则（探索禁用、重试预算、经 `abortInFlight` 的对冲）。`409` 路径从不进入循环。
- `HedgeAbortError` 及其他导致 `timedOut` 耗尽的非提供方健康失败，不会为该 `Idempotency-Key` 持久化认领——该尝试并未成功。

请求头契约、指纹细节、`409` 响应体、逐字段 TDD 以及完整的 `curl` 重试示例，见 [`../api/02-idempotency.md`](../api/02-idempotency.md)。
