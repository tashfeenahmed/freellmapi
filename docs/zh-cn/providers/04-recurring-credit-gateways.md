[English](../../en/providers/04-recurring-credit-gateways.md) · **简体中文**

# ElectronHub 和 Experiential Labs

这两家提供方均使用 Bearer 鉴权，通过各自 `/v1` 基础 URL 下的 Chat Completions 接口提供服务。可用模型由经过签名的 Oracle 目录管理，不通过应用迁移预置。现有目录政策保持不变：Premium 用户可立即访问，Free 用户在 30 天后可访问。

| 提供方 ID | 基础 URL | 密钥校验端点 | 免费计划额度 |
| --- | --- | --- | --- |
| `electronhub` | `https://api.electronhub.ai/v1` | `GET /v1/user/me` | 每周共享 $0.25 额度，并非每月；仅适用于非 Premium、按额度扣费的路由 |
| `experiential` | `https://api.experientiallabs.ai/v1` | `GET /v1/models` | 公布的额度为每月共享 500 点，每点 $0.01（共 $5）；账户资格和余额需在其仪表盘确认 |

2026-09-06 的核验结果：23 个 ElectronHub 模型 ID 和 25 个 Experiential 模型 ID 返回了有效文本。ElectronHub 的账户 API 显示订阅为 Free，消费从每周额度中扣除，且没有购买的额度余额。Experiential 的鉴权和推理均正常，但账户余额只能通过网页登录会话查看；仅凭推理成功，无法确定账户消耗的是每月额度、欢迎额度还是购买的额度。两家提供方均有使用限额，也都不是按模型分别发放额度。

ElectronHub 的模型列表公开可访问，因此密钥校验使用需要鉴权的账户端点。其专用兼容子类会识别并拒绝 HTTP 200 响应中观察到的代理错误提示，包括提示跨越多个 SSE 数据块的情况。另外 7 个经过测试的 ElectronHub 候选模型未加入目录。

Experiential 的兼容子类会针对拒绝相应参数的特定 Claude 路由，省略固定 temperature 参数和不受支持的 top-p 参数。这个问题是通过使用仪表盘常规采样设置的适配器实测发现的，而非仅靠最简直接 API 请求。其他模型仍保留各自支持的设置。

密钥导入接受 `ELECTRONHUB_API_KEY`、`ELECTRON_HUB_API_KEY`、`EXPERIENTIAL_API_KEY`、`EXPERIENTIALLABS_API_KEY`、`EXPERIENTIAL_LABS_API_KEY` 和 `EXPLABS_API_KEY`。

适配器不会更改提供方的计费设置。它们依据共享额度池和提供方响应头处理额度，不会自行假定每个模型有独立的积分或词元额度。启用付费充值或自带提供方密钥的路由前，请先在提供方处设置支出控制。

来源：[ElectronHub 额度](https://docs.electronhub.ai/billing/credits)、[模型访问](https://docs.electronhub.ai/billing/model-access)、[账户 API](https://docs.electronhub.ai/api-reference/usage)、[Experiential 定价](https://www.experientiallabs.ai/pricing)、[计费](https://platform.experientiallabs.ai/docs/billing)、[API 参考](https://platform.experientiallabs.ai/docs/reference)。

## Inferbase 和 SimpleLLM

2026 年 10 月 9 日加入。这两个适配器的模型行同样只通过经过签名的目录下发；添加密钥不会发现或预置更大范围的付费模型列表。

| 提供方 | API 基础 URL | 只读密钥校验 | 共享免费额度 |
| --- | --- | --- | --- |
| `inferbase` | `https://api.inferbase.ai/v1` | `GET https://api.inferbase.ai/api/v1/inference/credits` | 每月 5,000 次请求，另有每日上限：100 次托管请求、$0.50 模型用量；无需信用卡 |
| `simplellm` | `https://api.simplellm.eu/v1` | `GET /v1/rate-limit` | 免费模型按小时/按天计的请求数和词元数，由账户 API 报告；不是每月的美元额度 |

导入 `INFERBASE_API_KEY` 或 `SIMPLELLM_API_KEY`，或在密钥页选择对应的提供方。购买余额为零的密钥同样有效。鉴权失败会与临时的额度或服务器故障区分开。会检查模型的确切身份；SimpleLLM 经过测试的两个免费别名可能报告其已知的底层模型名。两个适配器都不会开启计费、购买额度，也不会自动回退到付费模型。提供方一侧的支出控制仍然适用。

Inferbase 的 Free 托管推理允许 8,192 个输入词元和 1,024 个输出词元。适配器遵守这个上游输出上限，不会另加 FreeLLMAPI 自己的请求额度。SimpleLLM 会把标量形式的 stop 字符串归一化为数组。

ElectronHub 的嵌入使用 `/v1/embeddings`，编码为 float，与聊天共用同一个每周钱包。接受向量之前，会检查返回的模型 ID、维度、向量值是否有限以及批次索引。迁移中不附带任何嵌入模型行。

来源：[Inferbase 定价](https://inferbase.ai/pricing)、[SimpleLLM API](https://simplellm.eu/docs/)、[SimpleLLM 限额](https://simplellm.eu/docs/reference/getRateLimit.html)、[ElectronHub 嵌入](https://docs.electronhub.ai/api-reference/embeddings)。

## One AI、Inferway 和 Malibu（#2453）

2026 年 12 月 17 日加入。三者都是使用 Bearer 鉴权的标准 `OpenAICompatProvider` 注册项；模型行由托管目录维护，不随迁移预置。One AI 和 Malibu 的额度覆盖所有合格模型，因此每个平台只对应一个额度池；Inferway 的两个免费模型各有独立的每日词元额度（由同一账户下所有密钥共享），因此按模型分池。

| 提供方 ID | API 基础 URL | 密钥校验端点 | 免费计划额度 |
| --- | --- | --- | --- |
| `oneai` | `https://api.oneaiapikey.com/v1` | `GET /v1/models`（没有有效密钥时返回 401） | 下列 22 个 `:free` id 在免费网页应用中共享每天 100 次请求 / 300 万词元（无需信用卡）。用自己的代码调用 API 并不免费：Verified Go 为每月 $5，包含 1 个密钥、每天 300 请求额度和 1000 万词元；也可使用预付额度。 |
| `inferway` | `https://api.inferway.ai/v1` | `GET /v1/usage` | 两个免费模型分别有每天 200 万和 60 万词元的独立额度（00:00 UTC 重置），各自由同一账户下所有密钥共享。可在控制台用「Free tier only」支出限制把密钥限定为免费模型。 |
| `malibu` | `https://api.malibu.tech/v1` | `GET /v1/usage` | 符合条件的 GitHub、钱包或即时注册账户，在可用的标准 Apple Silicon 池模型上每天共享 100 万输入+输出词元（UTC 重置）；无需信用卡。 |

One AI 的 22 个免费通道 id（2026-12-17 对照[免费模型](https://oneaiapikey.com/models/free)核对）：

```text
step-5:free
stepaudio-3-chat-preview:free
gpt-6-luna:free
deepseek-v4-flash-0731-1:free
nemotron-3.5-super-vl:free
agnes-3.0-flash:free
auto/chat:free
qwen/qwen4-35b-a3b:free
qwen4-35b-abliterated:free
deepseek-v4.1-flash-1214:free
deepseek-v4.1-flash-1214-uncensored:free
deepseek-v4.1-flash-1017-ultrafast:free
deepseek/deepseek-v4.1-flash-1017:free
qwen/qwen3.8-27b:free
nemotron-3.5-super-vl-2:free
nemotron-3-5-lightning-1:free
nvidia-nemotron-3-ultra-550b-a55b-3:free
nemotron-3-nano-omni-30b-a3b-reasoning-1:free
glm-5.3-flash:free
dealignai/glm-5.3-flash-uncensored:free
dealignai/glm-5.3-uncensored:free
nvidia-nemotron-3-ultra-550b-a55b-1:free
```

Inferway 的两个免费档 id（2026-12-17 对照[模型与价格](https://inferway.ai/models)核对）：

```text
qwen/qwen4-35b-a3b-uncensored         每天 200 万词元
inferway/qwen3.8-27b-uncensored       每天 60 万词元
```

Malibu 的 12 个标准 Apple Silicon 池 id（2026-12-17 对照
[model-health.json](https://malibu.tech/model-health.json) 核对，条件为
`trust_tier: apple_silicon`）。实际可用模型会轮换，由 `/v1/stats/models` 和
`/v1/stats/routability` 报告：

```text
glm-5.3-flash-uncensored
minimax-m3.1-flash-abliterated
deepseek-v4-flash-abliterated
inkling-2-mini-uncensored
qwen3.8-27b-uncensored
llama-3.2-3b-instruct
glm-5.3-flash
inkling-2-mini
qwen3-8b
deepseek-v4-flash
qwen3.6-35b
ternary-bonsai-2-2b-mlx-2bit
```

密钥导入接受 `ONEAI_API_KEY`、`ONE_AI_API_KEY`、`ONEAIAPIKEY_API_KEY`、
`INFERWAY_API_KEY`、`INFERWAYAI_API_KEY`、`MALIBU_API_KEY` 和
`MALIBUAI_API_KEY`；auth.json 提供方别名为 `oneai`、`one-ai`、
`oneaiapikey`、`inferway`、`inferway-ai`、`malibu`、`malibu-ai` 和
`malibu-tech`。Inferway 和 Malibu 的 `/v1/models` 无需密钥即返回 200，所以
`validateUrl` 指向 `/v1/usage`——缺失或无效密钥时返回 401。One AI 的
`/v1/models` 需要密钥，默认校验探测已经有效。适配器不会虚构数值额度上限；
冷却仍由 429 和提供方额度响应头驱动。

来源：[One AI 免费模型](https://oneaiapikey.com/models/free)、[Verified Go 条款](https://oneaiapikey.com/resources/verified-go-plan)、[One AI 开发者文档](https://oneaiapikey.com/docs)、[Inferway 模型](https://inferway.ai/models)、[Inferway 文档](https://inferway.ai/docs)、[Malibu API 密钥文档](https://malibu.tech/docs/getting-started/api-key)、[Malibu 免费额度](https://malibu.tech/uncensored/free-uncensored-ai-api/)、[Malibu 模型健康](https://malibu.tech/model-health.json)。
