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

## Vercel AI Gateway

2026 年 12 月 10 日加入。`vercel` 使用现成的 `OpenAICompatProvider`，基础 URL 为 `https://ai-gateway.vercel.sh/v1`；模型行只通过经过签名的目录下发。`GET /v1/models` 公开可访问（无密钥返回 200；2026-12-10 实测 532 行，其中 28 个嵌入模型），因此密钥校验探测 `GET /v1/credits`，缺失或无效密钥时返回 401。

| 提供方 | API 基础 URL | 只读密钥校验 | 共享免费额度 |
| --- | --- | --- | --- |
| `vercel` | `https://ai-gateway.vercel.sh/v1` | `GET /v1/credits` | 每个团队都有免费档，覆盖目录中的一部分模型，且每个模型的限流更低（达上限即 429，稍候重试），并包含**每月 $5 额度**；额度从首次请求开始，购买额度后不再适用（定价页最后更新于 2026-11-13）。 |

导入 `VERCEL_API_KEY` 或 `AI_GATEWAY_API_KEY`，或在密钥页选择对应的提供方。嵌入使用 `/v1/embeddings`，与聊天共用同一份账户额度；迁移中不附带任何嵌入模型行。错误遵循 `{ error: { message, type, param, code } }`：401 表示鉴权失败，402 表示没有正余额或已达到预算，429 表示限流。

来源：[Vercel AI Gateway 定价](https://vercel.com/docs/ai-gateway/pricing)、[限流](https://vercel.com/docs/ai-gateway/rate-limits)、[鉴权](https://vercel.com/docs/ai-gateway/authentication)。
