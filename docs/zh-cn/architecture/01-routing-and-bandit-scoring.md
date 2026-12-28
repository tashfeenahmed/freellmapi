[English](../../en/architecture/01-routing-and-bandit-scoring.md) · **简体中文**

# 路由与老虎机评分 —— 深度剖析

> **源码：** `server/src/services/router.ts`、`server/src/services/scoring.ts`

## 1. 概览

路由器为每个请求挑选一个 `(platform, model, key)` 三元组。它**不是**轮询负载均衡器——它是一个持续从实时流量学习的上下文老虎机，从五个归一化轴合成一个分数：

```
base = w_rel·reliability + w_speed·speed + w_intel·intelligence   （凸组合，权重和为 1）
effective = base × headroomFactor × rateLimitFactor               （护栏乘数 ∈ [floor, 1]）
```

**权重**来自可选策略（`balanced` / `smartest` / `fastest` / `reliable` / `custom` / `priority` / `decision`）。默认是 `balanced`（0.5 / 0.25 / 0.25）。操作者可从仪表盘或经 `PUT /api/fallback/routing` 切换策略。

模型内的密钥选择由独立的 `KeySelectionStrategy`（`auto` / `least-remaining` / `round-robin`）驱动，与模型排名老虎机相互独立，两者互不干扰（#919、#930）。

---

## 2. 链构建

启用的回退链按优先级从以下来源取：

1. **活跃配置档**（`profile_models` 表）——命名链如 "coding"、"long-context"
2. **全局 fallback_config**——旧版单链
3. **按名配置档**——`auto:my-profile`
4. **全局排序别名**——`auto:smart`、`auto:fast`、`auto:cheap`、`auto:reliable`、`auto:balanced`（没有同名配置档时）

每个链行（`ChainRow`）携带模型的静态元数据（`intelligence_rank`、`size_label`、`monthly_token_budget`、限流、能力）加上**端点作用域**（目录模型为 `''`，中继模型为该中继规范化后的 `base_url`），这样服务同一 `model_id` 的两个中继能独立评分、独立限流。

### 匹配层级

`match_tier`（默认 0）是**外层排序键**，支配分数。仅当统一组把一个 slug（如 `glm-4.7`）解析到提供方专属模型（如 `z-ai/glm-4.5`）时才设置——被匹配的成员得 `match_tier = 1`，这样无论它的实时数字多好，永远不会超越直接请求 `model_id` 的行。

---

## 3. 可靠性 —— 带 Beta 后验的 Thompson 采样

### 衰减加权样本

可靠性不是原始成功率。分析窗口 7 天，**2 天半衰期**指数衰减：

```
weight(age_days) = 0.5^(age_days / 2)
```

每个请求桶（按 `platform, model_id, key_id, age_days` 分组）贡献衰减加权的伪计数到 `successes` 和 `failures`。超时对可靠性算**失败**但对速度**有贡献**（挂钟延迟、零词元）。

密钥级和账号级失败（402 或余额不足、账号被停用、无效密钥）记录为 `failure_attribution = 'key_scoped'`。它们计入该密钥自己的可靠性（模型内的密钥选择），但不计入模型的可靠性。此标记出现之前记录的行仍会计入，直到移出 7 天窗口。

### 后验与采样

```
α = successes + community_successes + 1   （Beta(1,1) 均匀先验）
β = failures  + community_failures  + 1
```

- **路由（实时）**：`reliability = sampleBeta(α, β)` —— Thompson 采样。探索自动且与不确定性成正比。
- **仪表盘（显示）**：`reliability = α / (α + β)` —— 期望值，排序稳定。

### 社区先验（可选）

`routing_community_prior_enabled = 1` 时，来自其他自托管实例的去毒聚合计数折入后验作起始余额。每个先验封顶 **50 个有效样本**，所以本地证据（衰减加权、繁忙实例上百个样本）几百请求内就占主导。

### 探索底线（10%）

`routing_explore_enabled = 1` 时（默认关），未测量模型（衰减加权 `successes + failures < 5`）获得**保底 10% 概率**被优先尝试，防止被先验重的对手饿死。老虎机的 Thompson 采样本身就会探索；这是个硬底线。

---

## 4. 速度轴 —— 吞吐 + TTFB 混合

```
throughputScore(tok/s) = 1 - exp(-tok/s / 60)          # 饱和，60 tok/s ≈ 0.63
ttfbScore(ms)          = 线性斜坡 300ms→1.0 … 5000ms→0.0
speedScore             = 0.6·throughput + 0.4·ttfb       # 两者皆有时
```

- 无成功样本 → 返回 `SPEED_PRIOR = 0.6`（乐观，让未测模型在速度上也被探索）。
- 仅有吞吐（无 TTFB）→ 单用吞吐。
- 仅有 TTFB（无吞吐）→ 单用 TTFB。

**超时喂速度**（#619）：超时把其封顶挂钟延迟（最长 120s）算进吞吐分母且**零输出词元**，同一延迟也作 TTFB 样本（落在 `TTFB_WORST_MS` 之后，得零延迟信用）。一个老是挂起的模型不能再靠着优秀的速度数混日子。

### 观测速度秩回写

每 10 分钟，拥有 ≥20 个衰减加权速度承载样本（成功+超时）且无用户设置 `speed_rank` 覆盖的模型，把观测速度投影回目录 1..10 的 `speed_rank` 刻度（1 = 最快）。这让仪表盘的按速度排序预设对中继模型也诚实。

---

## 5. 智能轴 —— 层优先，√-压缩秩

```
tierValue: Frontier=4, Large=3, Medium=2, Small=1, unknown=0
intelligenceComposite = tierValue * 1000 - sqrt(rank) * 31
```

- **层严格占优**：某层最差秩（√1000·31 ≈ 980）仍打赢下一层最好秩（1000）。
- **秩编辑可见**：√ 压缩让 1→3→10 的变化在轴上明显移动，不像旧线性秩被层乘数淹没。
- 在启用链上做 min-max 归一化到 [0,1]。

自定义模型按目录中位数层播种（"unknown" = 无意见，不是"最差"）。

---

## 6. 护栏 —— 乘法，从不重排好模型

### 余量因子（额度保护）

```
remaining = 1 - usedTokens / budgetTokens
if remaining >= rampStart:  factor = 1.0
else:                       factor = floor + (1 - floor) * (remaining / rampStart)
```

- `budgetTokens` = `monthly_token_budget` × `usableKeyCount(platform)` —— 汇聚 N 个密钥的免费额度。
- 未知预算（0 或 NULL）→ factor = 1（无意见）。

### 可调余量阈值（设置：`routing_headroom_ramp_start`、`routing_headroom_floor`）

斜坡现在可由操作者经 `GET/PUT /api/settings/headroom` 调整（#989、#899）。阈值**每条链读取一次**，而不是每个模型读取一次：

| 设置 | 默认值 | 用途 |
|---------|---------|---------|
| `rampStart`（`HEADROOM_RAMP_START`） | 0.2（剩余 20%） | 开始降级的剩余比例 |
| `floor`（`HEADROOM_FLOOR`） | 0.1（分数的 10%） | 预算剩余为 0 时的分数底线 |

超出范围或非有限的操作者输入会回退到默认值，而不是静默钳制到一个合法但非本意的值。**同一**斜坡与阈值也驱动限流窗口余量护栏（见第 8 节）——一对由操作者调整的阈值同时管两者。

### 限流因子（实时惩罚）

```
penalty ∈ [0, 10]   （来自 429 升级阶梯，每 2 分钟衰减 1）
factor = 1 - (penalty / 10) * 0.6   # 最大惩罚时保留 40% 分数
```

- 强降但不排除——惩罚衰减时模型恢复。

### 限流窗口余量因子（RPD/TPD/RPM/TPM 降级，#899）

月度预算护栏只对声明了 `monthly_token_budget` 的模型有意见。更常见的免费额度形态是按天的请求或词元上限（RPD/TPD，外加按分钟的 RPM/TPM），过去这是**二值**的：硬闸在 100% 时拒绝，而路由器会一直把模型钉在第 1 位，直到恰好耗尽它的那次请求，然后吃一个 429 再往下回退。

修复：使用同一可调斜坡，但由**实时窗口利用率**而不是月度词元驱动：

```
usedFraction = consumed / limit   （0 = 空闲，1 = 耗尽）  —— 取四个窗口中最差者
factor = headroomRamp(1 - usedFraction, opts)          —— 同一组可调阈值
```

- `usedFraction` 在 `ratelimit.ts` 内被记忆为 **5 秒快照**（`WINDOW_USAGE_TTL_MS = 5000`）——对 `rate_limit_usage` 做一次分组扫描、对 `api_keys` 读一次，由每条链的每个条目共享。硬闸不受影响——它们仍读实时计数。
- `null` 表示该模型未声明窗口限制，或没有可路由的密钥可供测量——factor = 1（无意见）。
- **合并余量**：路由器取 `Math.min(monthlyHeadroom, windowHeadroom)`——两者中**更差**的那个，绝不取乘积（乘积会把两者都低的模型压到 floor²，低于操作者配置的底线）。

选取的密钥是**余量最多的合格密钥**（路由器**下一个**会挑的那个），而不是最差的密钥——一个平台有一个耗尽的密钥和一个空闲的密钥时，路由完全正常（#921）。

### 高峰时段调整（可选，#760、#909）

在操作者声明的高峰窗口内，免费中继拥堵，模型的原始吞吐作为信号不如其可靠性：一部分速度权重被移到可靠性上。

| 参数 | 默认值 | 用途 |
|-----------|---------|---------|
| `enabled` | `false` | 设计上需主动开启——随挂钟静默变化的路由无法推理 |
| `startHour` / `endHour` | 18 / 6（跨午夜） | 操作者 IANA 时区中的窗口 |
| `timezone` | `UTC` | IANA 名称；经 `Intl` 读取（绝不用 `Date#getHours`，因为主机常是 UTC，而它服务的流量不是） |

- **转移量**：`PEAK_SPEED_TO_RELIABILITY = 0.6`（速度权重的 60% 移到可靠性）。
- **豁免策略**（`PEAK_EXEMPT_STRATEGIES`）：`fastest` 与 `reliable` **豁免**——它们是速度↔可靠性轴的两端，选了其中一个的操作者已经决定要哪一端。`priority` 与 `custom` 也从不改写（操作者的明确选择）。
- 调整只作用于混合预设（`balanced`、`smartest`），在这些预设里用一些速度换可靠性，仍处在预设本身描述的范围之内。
- `peakAdjustedWeights()` 返回 `{ weights, adjusted }`——仪表盘根据 `adjusted` 标志为权重摘要加标注。
- `startHour === endHour` 是**空**窗口（不是 24 小时）——操作者把两端拖到同一值，意思是“不启用”。

---

## 7. 按模型权重覆盖（环境变量：`MODEL_ROUTING_OVERRIDES`）

```
MODEL_ROUTING_OVERRIDES='{"gpt-4o": 0.5, "llama-3.3-70b": 1.5}'
```

每个值是 0 到 2 之间的普通乘数，其他值被忽略。缩放**最终有效分数**（护栏之后），让又慢又烂的模型降级而不禁用。手动 `priority` 链仍可选它。

---

## 8. 模型内密钥选择（密钥级老虎机）

模型有多密钥时，密钥按**密钥级 Thompson 分数**排序：

```
keyReliability = sampleBeta(α_key + community_α, β_key + community_β)
keySpeed       = speedScore(keyStats.tokPerSec, keyStats.avgTtfbMs)
keyScore       = 0.75·keyReliability + 0.25·keySpeed
```

模型少于 2 个密钥或没有任何密钥有记录数据时返回 `null`（回退轮询）。捕捉汇总模型桶看不见的过期/耗尽/区域封锁密钥。

---

## 9. 回退循环与耗尽诊断

共享循环（`lib/fallback-loop.ts`）驱动所有面（`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、旧版 `/completions`）：

- **每个请求最多 20 次尝试**（`FALLBACK_MAX_RETRIES`，固定）。
- **挂钟重试预算**（默认 45s，设置 `fallback_time_budget_ms`）。预算用完后不再发起新尝试；第一次重试总会放行。
- **对冲**（1d2226a）：预算中途过期时，`abortInFlight()` 取消上游取获，而不是等停滞。
- **断路器**：`max_consecutive_upstream_fails`（默认 0 = 关）在池看起来不健康时以 503 停下循环。
- **逐尝试轨迹**：`X-Fallback-Trail` 头 + `X-Fallback-Detail`（可选）含耗时和脱敏错误摘要。
- **同步耗尽**（零上游调用）：`RouteError.diagnostics` 逐行记录每个被考虑模型及其不能服务的理由（无密钥、冷却、提供方上限、rpm/rpd、tpm/tpd、上下文太小……）。`summarizeExhaustion()` 把这卷成客户端安全的分桶消息（如 "All models exhausted: 5 routes checked (3 rate-limited or on cooldown, 2 no usable key configured). Add more API keys or wait for rate limits to reset. Soonest reset ~2m."）。

### 失败分类与记账

| 错误 | 跳过范围 | 冷却 | 模型惩罚 | 限流学习 |
|-------|----------|------|----------|----------|
| 401 无效密钥（也包括说明 API 密钥无效的 403） | 仅密钥 | 5 min（健康周期） | 否 | 否 |
| 402 需付款（也包括以 429/403 返回的余额不足） | 仅密钥 | 24h | 否 (#2271) | 否 |
| 403 账号被停用 | 该密钥在平台全部模型上；本次请求跳过该平台 | 24h | 否 (#2271) | 否 |
| 403 模型被禁 | **模型** | 24h | 轻 (1)\* | 否 |
| 429 每日耗尽 | 模型+密钥 | Retry-After，否则到下一个 UTC 午夜（Gemini：下一个太平洋时间午夜，不会更短） | 重 (3)\* | 是 |
| 429 瞬时 (rpm/tpm) | 仅密钥 | 90s / 升级阶梯 | 重 (3)\* | 是 |
| 5xx / 超时 / 传输 | **平台** (#788) | 90s / 阶梯 | 轻 (1)\* | 否 |
| 空补全（仅推理） | 模型 (#2519) | `finish_reason=length` 时**豁免**（直到连续 3 次） | 否 | 否 |
| 上下文过大 | 模型 | — | 否 | 是（上下文窗口） |
| response_format 被忽略 | 模型 | — | 否 | 否 |

\* 仅当该模型没有其他可用密钥时。开启提供方时段归因（`routing_provider_moment_attribution`）后，429 / 5xx / 超时 / 传输失败不计模型惩罚。

- **模型级失败停用**（#806）：15 分钟内跨密钥 3 次可重试失败 → 模型在**其所有密钥**上停用 10 分钟（启发式、可探测）。密钥级和账号级失败（401、402、账号被停用）以及 APINex 签到不计入（#2271）。
- **密钥级连击停用**（#2490、#2429）：同一密钥在至少 3 个模型上失败 5 次，首末间隔至少 10 分钟且都在 1 小时内 → 该密钥在**平台全部模型**上停用 24 小时。402 与不带原因的 403 分别计数。该密钥任意一次成功都会重置两者。
- **请求过大**（#2520）：因请求过大被拒绝的尝试记录为 `failure_attribution = 'request_size'`，不计入模型或密钥的可靠性。
- **空补全连击限制**（#751）：同一模型+密钥上连续 3 次推理截断补全会取消豁免。

---

## 10. 粘性会话

- 键 = 客户端发送的 `x-session-id` 头；没有时为 SHA-1(首条用户消息 [:: strategyKey])。TTL 30 分钟。
- 防止会话中途换模型 → 幻觉激增。
- 会话亲和推理轨迹记忆（#797）：恢复客户端回放时剥离的 `reasoning_content`，作用域限定在生成它的模型。

---

## 11. 统一模型组（Unify）

启用时，逻辑模型（如 `glm-4.7`）把多提供方折叠成一个 `/v1/models` 条目。路由**严格在组内回退**——绝不去别的模型。slug 解析成员上的 `match_tier = 1` 防止静默替换。

---

## 12. 策略预设

| 策略 | 可靠性 | 速度 | 智能 |
|----------|-------------|-------|--------------|
| balanced | 0.50 | 0.25 | 0.25 |
| smartest | 0.35 | 0.10 | 0.55 |
| fastest  | 0.35 | 0.55 | 0.10 |
| reliable | 0.70 | 0.15 | 0.15 |
| custom   | 用户自调（归一化） | | |
| priority | 手动顺序 + 429 惩罚（密集秩 + 惩罚） | | |
| decision | 上面四个预设之一，由决策模型按请求挑选 | | |

### 决策路由（可选，#1354）

选中 `decision` 后，决策模型（模型 → 决策：Cloudflare 上的 Clef、OpenRouter 上的 Mercury Decide）读取每个请求并回答一个 `choice` 问题：`smartest` / `fastest` / `balanced` / `reliable` 中哪一个最适合它。该预设的权重为这一个请求给链评分。其他一切不变：能力闸、护栏以及持续尝试的故障转移遍历，与任何预设下都相同。

- **读取内容：** 系统提示词的开头（400 字符）和最新一条用户消息（1,600 字符）。从不读取整段对话。
- **何时询问：** 每个用户回合一次。答案按其判断的文本缓存（30 分钟），因此智能体在一个回合内的工具调用循环只花一次决策。固定了模型的请求，或粘性会话已映射到某个模型的请求，从不询问。
- **拿不准时按均衡（`balanced`）路由：** 情形包括：最高概率低于最低置信度（`routing_decision_min_probability`，默认 0.5）、决策耗时超过 1.5 秒、没有决策模型拥有可用密钥，或调用失败。
- **由哪个模型决策：** `routing_decision_model`，默认 `auto`（第一个已启用且有密钥的决策模型）。`auto` 会跳过 BeatAPI 的免费 JEV 路由，因为它们每分钟 1 次请求跟不上聊天流量；显式固定其中一个仍然可用。
- **可见性：** 每个路由的响应都带 `X-FreeLLM-Routing-Strategy: <preset>`（或 `balanced; fallback=<reason>`），决策记录在模型 → 决策下、客户端为 `freellmapi-router`，`GET /api/fallback/routing` 返回 `decision: { model, minProbability, ready, counts, fallbacks, recent }`。

### 密钥选择策略（#919、#930、#2022）

刻意与路由策略相互独立——模型排名与密钥选择是两个独立的选择，若把它并入策略枚举，切换密钥策略就会同时切换（或停用）模型老虎机。

| 策略 | 行为 |
|----------|----------|
| `auto`（默认） | 模型有 ≥2 个密钥且至少一个有记录数据时用密钥级老虎机分数，否则轮询 |
| `least-remaining` | 额外按观测到的剩余额度排序——最宽裕的密钥优先，这样最接近上限的密钥会被留后，而不是成为下一个吃 429 的 |
| `round-robin` | 从实时游标起在模型的密钥上严格轮转，每个密钥一个请求，忽略密钥级分数；冷却、限流、上限与停用仍会跳过密钥（#2022） |

- `least-remaining` **叠加**在现有顺序之上（有数据时用老虎机排名，否则用轮询轮转）——平局时回退到该顺序，而不是 rowid。
- 账户级池（`<platform>::account`）**跳过**剩余额度加权，因为每个密钥都报告同一个共享数字，重排只会搅乱轮转（#919）。
- 通过带缓存、按平台过滤的 `getKeyQuotaHeadroom()` 查询读取额度余量。
- 额度追踪器从未见过的密钥得到中性的 `UNKNOWN_QUOTA_HEADROOM = 0.5`——无意见，既不是偏好它的理由，也不是回避它的理由。
- `round-robin` 游标与旧版轮转所用的内存游标相同：每个模型（平台、模型 id、端点作用域）一个、每个进程一个，重启后从第一个密钥重新开始。

---

## 13. 关键函数 (router.ts)

| 函数 | 用途 |
|----------|---------|
| `routeRequest(...)` | 主入口：选路由，应用所有过滤（视觉、工具、粘性、组、response_format） |
| `orderChain(chain, strategy, sampled)` | 按策略排序链；`sampled=true` 实时路由，`false` 稳定仪表盘 |
| `scoreChainEntry(...)` | 算五轴 + 护栏 → 最终分 |
| `orderKeysByScore(entry, keys)` | 密钥级 Thompson 排序 |
| `orderKeysByRemainingQuota(entry, ordered)` | 按观测到的剩余额度重排（最宽裕者优先） |
| `quotaWeightingApplies(entry)` | 剩余额度加权对该链条目是否有意义 |
| `resolveRoutingChain(modelString)` | 解析 `auto`、`auto:smart`、`auto:profile-name` |
| `getKeySelectionStrategy()` / `setKeySelectionStrategy(s)` | 读/写 `key_selection_strategy` 设置 |
| `getHeadroomThresholds()` / `setHeadroomThresholds(rampStart, floor)` | 读/写可调余量阈值 |
| `getPeakHoursConfig()` / `setPeakHoursConfig(patch)` | 读/写高峰时段设置 |
| `getActiveRoutingWeights()` | 当前权重向量 + 高峰调整是否改动了它 |
| `recordRateLimitHit/recordModelFailure/recordSuccess` | 惩罚突变 |
| `summarizeExhaustion(diag, soonestResetMs)` | 客户端安全耗尽消息 |

---

## 14. 关键函数 (scoring.ts)

| 函数 | 用途 |
|----------|---------|
| `reliabilityPosterior(s, f, community?)` | 返回 `{alpha, beta}` |
| `expectedReliability(s, f, community?)` | 确定性 α/(α+β) |
| `sampleBeta(α, β)` | Marsaglia & Tsang 双 Gamma 抽样 |
| `speedScore(tok/s, ttfbMs)` | 混合 [0,1] 速度 |
| `intelligenceComposite(sizeLabel, rank)` | 层优先复合 |
| `intelligenceScore(composite, min, max)` | Min-max 归一化 |
| `headroomFactor(used, budget, opts?)` | 额度护栏乘数（可调阈值） |
| `rateWindowHeadroomFactor(usedFraction, opts?)` | 实时窗口利用率护栏 |
| `rateLimitFactor(penalty)` | 惩罚护栏乘数 |
| `combineScore(inputs, weights)` | 凸基础 × 护栏 |
| `peakAdjustedWeights(base, strategy, config, now)` | 高峰时段重新加权 + 是否触发 |
| `isPeakHours(config, now)` | `now` 是否落在配置的窗口内 |

---

## 15. 缓存键 v4（#901）

精确匹配响应缓存的键现为**第 4 版**。取默认值的采样参数（`top_p: 1`、`n: 1`、`presence_penalty: 0`、`frequency_penalty: 0`）被归一化为 `undefined`，这样总是序列化完整参数集的客户端，与省略默认值的客户端共享同一个缓存条目。`reasoning_effort` 与 `compression` 也加入了键中。改变键的形态时要升版本——`v: 4` 嵌在规范化 JSON 中。