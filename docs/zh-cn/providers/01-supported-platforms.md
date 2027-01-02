[English](../../en/providers/01-supported-platforms.md) · **简体中文**

# 支持的平台

[`shared/types.ts`（第 59 行）](../../../shared/types.ts) 中的 `Platform` 联合类型是平台身份的唯一事实来源；[`server/src/providers/index.ts`](../../../server/src/providers/index.ts) 中的运行时注册表必须与它保持一致。联合类型目前声明了 **108 个成员**：

- **106 个内置平台**，启动时注册为适配器（聊天、语音、媒体、搜索和决策提供方）；
- 加上 **`custom`** 占位（一个按 API 密钥逐个构建的真实 OpenAI 兼容适配器，因为它的 base URL 由用户提供），注册表共 **107 个条目**；
- 再加 **`sambanova`**——保留在类型联合中但不再注册：它在 V23（2026 年 6 月）被移除，当时它的免费额度被永久收回（一次性 $5 试用额度用完后，每次聊天调用都返回 402「需要绑定支付方式」）。

106 个内置平台中，**71 个使用专属适配器类**（其中很多是 `OpenAICompatProvider` 的子类），**35 个直接搭载 `OpenAICompatProvider`** 对着各自提供方专属的 base URL。九个平台以免密钥方式注册：`kilo`、`ovh`、`aihorde`（它用文档记载的匿名哨兵密钥自动配置）、仅做决策的 `halx`、`aisense`、`classifierdev` 和 `tanod`，以及搜索提供方 `keenable` 和 `parallel`。下表只列出部分平台；另有若干平台在本目录或 `docs/` 顶层有各自的页面。公开目录的招牌数字比联合类型少，因为若干已注册的网关把免费名册放在托管目录里维护，而不是随每个二进制一起发布。

## 目录

| 平台 | 显示名称 | 鉴权 | 适配器 | 备注 |
| --- | --- | --- | --- | --- |
| `google` | Google Gemini | 带密钥 | 原生（`GoogleProvider`） | Gemini 线上格式；默认超时 60s，因为 Gemma 推理变体冷启动要花 20–60 秒。 |
| `groq` | Groq | 带密钥 | OpenAI 兼容 | `api.groq.com/openai/v1` 的标准兼容端点；[Orpheus 语音](09-groq-speech.md)使用同一个密钥。 |
| `cerebras` | Cerebras | 带密钥 | OpenAI 兼容 | `api.cerebras.ai/v1`。 |
| `zro` | Zro (MoonMath.ai) | 带密钥 | OpenAI 兼容子类 | 指定路由共享每日免费用量，并非每月现金赠金；不推断任何数值额度。密钥校验为需鉴权的只读请求，按文档对别名做身份检查，模型行仅在托管目录中。[设置与额度说明](zro.md)。 |
| `electronhub` | ElectronHub | 带密钥 | OpenAI 兼容子类 | 共享的每周额度池；对 `/v1/user/me` 校验密钥，拒绝 HTTP 200 的代理错误横幅。[额度与集成说明](04-recurring-credit-gateways.md)。 |
| `experiential` | Experiential Labs | 带密钥 | OpenAI 兼容子类 | 共享的每月额度池；需鉴权的 `/v1/models`，按模型处理 Claude 采样参数兼容。[额度与账户验证说明](04-recurring-credit-gateways.md)。因为需要验证银行卡，新用户的设置清单不再推荐。 |
| `sail` | Sail Research | 带密钥（循环额度需要绑定支付方式） | 原生（`SailProvider`） | 稳定的 `/v1/responses` 集成：提交后台任务并轮询到完成；每个任务都使用 `flex` 完成窗口，因为 Sail 对后台任务拒绝 `asap`。绑定支付方式期间 Sail 每月发放 $5 额度，超出部分按用量收费。因为需要绑定支付方式，新用户的设置清单不再推荐。 |
| `bai` | B.AI | 带密钥 | OpenAI 兼容 | #918 加入的网关；目录里唯一的一行是限时 0 额度促销，保留在托管目录中。 |
| `anyapi` | AnyAPI | 带密钥 | OpenAI 兼容 | 免费档 $0 / 无需信用卡 / 循环发放，上限为「免费和基础」模型每日 10 万词元；未公布 RPM/RPD（#772）。模型 id 经由目录同步送达，绝不盲目播种。 |
| `powertokens` | PowerTokens | 带密钥 | OpenAI 兼容 | 免费模型 `glm-4.7-flash`（Models 详情：$0 / 1M 输入+输出，0 Credits）；2026-11-10 复测 chat 与流式均 200（约 3 秒）。上游高负载时返回 429（代码 `1305`），由常规冷却处理。限定了其他模型的密钥会返回 403 `token_model_forbidden`。模型行仅托管目录（RPM/RPD 未公布）：付费版即时获得，免费版 30 天后获得。 |
| `puter` | Puter | 带密钥 | 原生 /drivers/call | 使用独立免费 Puter 账户的账户令牌；把它当作账户凭据，而不是仅限 AI 的密钥。原生驱动、固定模型 ID、拒答时不回退。每月额度在各路由之间共享。仅托管目录。 |
| `cheapllm` | cheapllm.shop | 带密钥 | OpenAI 兼容 | 同一密钥下有免费和付费模型，目录只收录免费模型。免费模型无需信用卡；付费模型在没有预付额度时返回 HTTP 402。并发请求数按账户限制（[文档](https://cheapllm.shop/docs)，2026-12-25）。繁忙时排队；超时 180s。模型行仅托管目录。 |
| `llmkiwi` | LLM.kiwi | 带密钥 | OpenAI 兼容（`LlmKiwiProvider`） | 免费套餐无需信用卡，提供 `auto`（路由，不公开具体模型）和 `hrllm`（克罗地亚语方向）；其他模型仅限 Pro（返回 403）。每个账户每分钟 20 次请求，来自其 `x-ratelimit-*` 响应头（[价格](https://llm.kiwi/pricing)，2026-11-23 实测）。`/v1/models` 公开，因此密钥检查为空的聊天请求（有效密钥 400，无效密钥 401），每个密钥只发送一次。模型行仅托管目录。 |
| `tokenreply` | TokenReply | 带密钥 | OpenAI 兼容 | 中转服务，同一模型列表混有免费、试用和付费模型；只有实测确认免费的模型 ID 才进入目录（[免费模型](https://www.tokenreply.com/guides/free-ai-api)，2026-11-23 实测）。部分免费模型需要绑定 Discord 账户（否则返回 403）。未公布限速，也没有限速响应头。推理模型超时 60s。模型行仅托管目录。 |
| `radeon` | AMD Radeon Cloud TokenFactory | 带密钥 | OpenAI 兼容 | 共享 Model API 位于 `developer.amd.com.cn/radeon/api/v1`；公开模型免费、不消耗实例额度，名册为轮换的实验性模型。当前的每账户限额从响应头读取，不写死在代码里。并行工具调用已禁用，适配器允许文档记载的十分钟生成时长。 |
| `nvidia` | NVIDIA NIM | 带密钥 | OpenAI 兼容 | `parallel_tool_calls` 固定为 false（#255）；180s 超时兼任流式首字节宽限（#584）。 |
| `mistral` | Mistral | 带密钥 | OpenAI 兼容 | `api.mistral.ai/v1`。也提供嵌入（`/v1/embeddings`）。 |
| `sambanova` | SambaNova | 已退役（V23） | 未注册 | 免费额度永久消失；因历史密钥行而保留在类型联合中。 |
| `openrouter` | OpenRouter | 带密钥 | OpenAI 兼容 | 发送 `HTTP-Referer`/`X-Title` 头；`:free` 模型后缀标记零成本路由。 |
| `cohere` | Cohere | 带密钥 | 原生（`CohereProvider`） | 使用 Cohere 的 OpenAI 兼容端点。 |
| `cloudflare` | Cloudflare Workers AI | 带密钥（`account_id:token`） | 原生（`CloudflareProvider`） | 复合凭据格式由适配器解析。FLUX.2 图像部署接受最多 4 张源图像用于编辑（multipart 形式的 `input_image_N`）。 |
| `zhipu` | Zhipu (Z.ai / bigmodel.cn) | 带密钥 | 原生（`ZhipuProvider`） | 控制台自动探测：国内密钥被拒后会改向全球 `api.z.ai` 主机重新探测；60s 超时覆盖 glm-4.7-flash 的隐藏推理。 |
| `ollama` | Ollama Cloud | 带密钥 | OpenAI 兼容 | 为前沿推理模型设 120s 超时；推理内容放在 `message.reasoning` 里返回；目录过滤到确认免费的行。如果你是 Ollama Cloud 付费用户，请用你的密钥将其添加为自定义端点（`https://ollama.com/v1`），这样就能使用套餐内的所有模型。 |
| `kilo` | Kilo Gateway | 免密钥 | OpenAI 兼容 | 匿名 `:free` 路由按 IP 限流每小时 200 次请求；提示词/输出会被记录用于训练；校验探测 `/api/gateway/models`（#181）。 |
| `pollinations` | Pollinations | 带密钥 | 原生（`PollinationsProvider`） | 即使密钥已被撤销，`GET /v1/models` 也返回 200，因此校验改为探测需鉴权的 `/account/key`（#608）。 |
| `llm7` | LLM7.io | 带密钥（基础模型可匿名） | OpenAI 兼容 | 免费档每小时 100 次请求。 |
| `huggingface` | Hugging Face Router | 带密钥 | OpenAI 兼容 | `router.huggingface.co` 元路由器（V13 重新加入）；免费档每月循环发放 $0.10 路由额度。 |
| `opencode` | OpenCode Zen | 带密钥 | OpenAI 兼容 | 自 2026-09 起免费名册仅限 OpenCode 客户端使用（403 FreeTierError，#1249），已在目录中停用；仅支持付费模型。 |
| `ovh` | OVHcloud AI Endpoints | 免密钥 | OpenAI 兼容 | 匿名档：每 IP 每模型每分钟 2 次请求（实测更严）；鉴权档要求绑定了支付方式的 Public Cloud 项目（`migrateModelsV26`）。也提供嵌入，其匿名档每个模型每个自然年只有一次调用。 |
| `agnes` | Agnes AI | 带密钥 | OpenAI 兼容 | 专有模型以 $0/词元促销提供；约 30 个并发请求后开始出现 429；为推理首字节设 60s 超时。也可生成图像（`/v1/images/generations`）。 |
| `reka` | Reka | 带密钥 | OpenAI 兼容 | 自 2026-09 起新账号不再免费：需预付额度（#1202）。仍有余额的账号可继续使用；余额只在仪表盘可见。 |
| `siliconflow` | SiliconFlow | 带密钥 | OpenAI 兼容 | 主要为生成媒体模型而注册（FLUX.1-schnell 图像、CosyVoice2 TTS），经由 `services/media.ts` 路由。按量计费。 |
| `routeway` | Routeway | 带密钥 | OpenAI 兼容 | 要求浏览器风格的 User-Agent（Cloudflare 对其他值报错误 1010）；实测免费池约 5 rpm，比文档写的 20 rpm / 200 rpd 更严。 |
| `bazaarlink` | BazaarLink | 带密钥 | OpenAI 兼容 | 只有 `auto:free` 路由进了目录——直接指定模型 id 是付费的（#385）。 |
| `ainative` | AINative Studio | 带密钥 | OpenAI 兼容 | 仅有付费套餐（Pro/Business/Enterprise，截至 2026-11 无免费额度，#2019）；新用户的设置清单不再推荐，已有密钥继续可用。 |
| `aion` | Aion Labs | 带密钥 | OpenAI 兼容 | 免费额度须先验证支付卡（[定价说明](https://www.aionlabs.ai/pricing/)，#2702）。新用户的设置清单不再推荐，已有密钥和模型仍可使用。 |
| `requesty` | Requesty | 带密钥 | OpenAI 兼容 | 路由端点位于 `router.requesty.ai/v1`；免费行随月度目录逐步纳入；免费档为所有免费模型共享每天 200 次请求。 |
| `navy` | NavyAI | 带密钥 | OpenAI 兼容 | 免费计划：每日 15 万词元、20 RPM；线上冒烟测试需要显式 User-Agent 头。 |
| `nara` | NaraRouter | 带密钥 | OpenAI 兼容 | 免费计划额外要求 Telegram 频道/链接验证；2026 年 7 月 9 日做过线上探测。 |
| `sealion` | SEA-LION (AI Singapore) | 带密钥 | OpenAI 兼容 | 第一方 API；Google 登录、无需信用卡、没有地区墙；循环免费档 10 RPM。 |
| `orcarouter` | OrcaRouter | 带密钥 | OpenAI 兼容 | 循环 `$0` 免费别名，限额刻意不予公布（#896）：429 是干净的额度信号，因为免费路由从不回退到付费模型。 |
| `unorouter` | UnoRouter | 带密钥 | OpenAI 兼容 | 免费模型带 `:free` 后缀；每分钟限流（达上限即 429）。`GET /v1/models` 公开（无密钥也返回 200），但错误密钥会得到 401；默认密钥校验有效。目录行在托管目录中（目前是付费，30 天观察期后转免费）。 |
| `xkiro` | xKiro | 带密钥 | OpenAI 兼容 | 免费计划：免费模型（Mistral、MiniMax、DeepSeek 系列）每日 500 万词元；付费模型返回 403。`GET /v1/models` 公开（无密钥返回 200），所以 `validateUrl` 指向 `/v1/usage`，缺失或无效密钥时返回 401。接受 Bearer 或 `x-api-key`。目录行在托管目录中（目前是付费，30 天观察期后转免费）。 |
| `modelscope` | ModelScope (Alibaba) | 带密钥 | 原生（`ModelScopeProvider`） | 调用需要绑定完成实名的阿里云中国站账号；`GET /v1/models` 接受任意垃圾令牌，所以校验采用单词元聊天探测；退役模型以 429「余额不足」回应（#581）。 |
| `modelscopeintl` | ModelScope International (Alibaba) | 带密钥 | 原生（`ModelScopeIntlProvider`） | modelscope.ai 国际站：账号、主机和模型 ID 与 `modelscope` 相互独立。每日免费额度（登录 200 + 绑定阿里云账号 50，每次调用约 0.5 至 2）；阿里云账号必须完成身份认证。仅限非商业用途，不提供 SLA（#2325）。 |
| `qianfan` | Baidu Qianfan | 带密钥 | OpenAI 兼容 | 付费。百度已不再列出 ERNIE-Speed/Lite/Tiny 的免费优惠（#2617）。需要中国实名认证（#936）。 |
| `volcengine` | Volcengine Ark (ByteDance) | 带密钥 | OpenAI 兼容 | 个人开发者在一次性 50 万词元新用户赠金之外，还有每模型每日 200 万词元的循环奖励额度；需要实名认证（#936）。 |
| `longcat` | LongCat (Meituan) | 带密钥 | OpenAI 兼容 | 每日免费额度；是中国提供方中的例外——中国大陆之外也能用邮箱注册。同时在 `/anthropic` 提供 Anthropic 线上格式（此处未使用）（#936）。 |
| `xfyun` | iFlytek Spark | 带密钥 | OpenAI 兼容 | 鉴权是把控制台的 APIPassword 当作 Bearer 令牌使用；Lite 是文档记载的免费模型；未公布词元/QPS 上限（#936）。 |
| `aihorde` | AI Horde | 免密钥（匿名哨兵 `0000000000`；注册密钥可提升队列优先级） | 原生（`AIHordeProvider`） | 社区志愿算力经队列代理接入：max_tokens >= 16、stop 必须是数组、不支持工具、用量以 kudos 计、120s 超时、无上游流式（#345）。原生 v2 图像生成也接受一张 `source_image` 用于图生图编辑。 |
| `nexroute` | NexRoute | 需要密钥 | OpenAI 兼容子类（`NexRouteProvider`） | 邮箱注册、无需绑卡；固定的免费 `granite-4.0-h-micro` 聊天与 `bge-base-en-v1.5` 嵌入共享每账户每天 100K tokens / 200 次请求（UTC 日，2027-01-01 核对公开配置/文档，尚未用真实密钥验证）。公开的 `/v1/models` 还列出付费模型，因此其他 id 会在请求前被拒绝；没有文档记载的带认证密钥校验端点，密钥有效性保持未知而不消耗每日配额。模型行仅来自托管目录（#2759）。 |
| `custom` | 自定义（OpenAI 兼容） | 用户提供的 base URL 存于各 `api_keys` 行 | 经 `resolveProvider()` 按密钥构建的 OpenAI 兼容适配器 | 注册占位让 `getProvider('custom')`/`hasProvider('custom')` 行为良好；为缓慢的本地运行时（llama.cpp、vLLM、LM Studio）设 120s 超时（#145）。 |

## 自定义端点分组

自定义端点可以归入你命名的**分组**（#1176）：添加端点时填写**分组**字段，或之后在**编辑密钥**中修改。分组属于端点本身，因此该端点密钥池中的所有密钥会一起移动，之后新增的密钥也会自动加入同一分组。留空即使用默认的 **Custom (OpenAI-compatible)** 分组。

- **密钥页面**：每个分组单独成段，并显示 `#handle` 标记（标签的 slug 形式：`Work relays` → `#work-relays`）。分组开关只启用或停用该分组内的端点。
- **请求**：在模型 ID 后加上分组 handle，即可让请求只在该分组内路由：`custom:deepseek-v3.1#work-relays`（或 `deepseek-v3.1#work-relays`）只会在提供该模型的分组端点之间路由与故障转移。端点自己的 handle（`custom:deepseek-v3.1#relay-a.example.com-v1`）仍只指向单个端点，且与同名分组冲突时优先。
- **API**：`GET /api/keys` 返回 `groupLabel`；`PATCH /api/keys/:id` 与 `POST /api/keys/custom` 接受 `groupLabel`（`""` 表示清除）；`PATCH /api/keys/platform/custom` 接受 `group`（分组名，或 `null` 表示未分组端点），只切换该范围内的端点。

## 相关历史

- Moonshot 直连集成与 MiniMax 直连在 `migrateModelsV4` 中移除（仅付费 / 被 OpenRouter 路线取代）。
- Hugging Face 在 V4 中移除（「工具调用格式问题」），并在 V13 经 Inference Providers 元路由器重新加入。
- Chutes 曾为 V11 评估过然后放弃：所有模型都返回 402 要求非零余额，与项目「无需信用卡」的标准冲突。
