[English](../../en/api/01-rest-api.md) · **简体中文**

# API 参考

[← 返回 README](../README.md) · [文档索引](../README.md)

任何兼容 OpenAI 的客户端都能用（Anthropic / Claude 客户端也可以，见 [Anthropic 与 Claude 客户端](#anthropic-与-claude-客户端)）。Base URL 为 `http://localhost:3001/v1`，统一密钥在仪表盘的密钥页获取。`GET /v1/docs` 提供一个覆盖所有代理端点的交互式 OpenAPI 浏览器；规范文件本身在 `GET /v1/openapi.json`。

- [聊天补全](#聊天补全)
- [路由策略 `auto:*`](#路由策略-auto)
- [模型列表](#模型列表)
- [流式输出](#流式输出)
- [工具调用](#工具调用)
- [Gemini 的 Google 搜索接地](#gemini-的-google-搜索接地)
- [原生 Gemini API](#原生-gemini-api)
- [Ollama 模拟](#ollama-模拟)
- [可撤销的 URL 令牌](#可撤销的-url-令牌)
- [视觉与图像输入](#视觉与图像输入)
- [文档附件](#文档附件)
- [图像与视频生成及文本转语音](#图像与视频生成及文本转语音)
- [Fusion 多模型合成](#fusion-多模型合成)
- [响应头](#响应头)
- [嵌入](#嵌入)
- [Anthropic 与 Claude 客户端](#anthropic-与-claude-客户端)
- [用量 API `GET /v1/usage`](#用量-api-get-v1usage)
- [免费档预算 API](#免费档预算-api)
- [备份 API](#备份-api)

## 聊天补全

**Python**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="freellmapi-your-unified-key",
)

resp = client.chat.completions.create(
    model="auto",  # 交给路由器挑选；也可以指定具体模型，例如 "gemini-2.5-flash"
    messages=[{"role": "user", "content": "用一句话概括罗马的衰亡。"}],
)
print(resp.choices[0].message.content)
print("Routed via:", resp.headers.get("x-routed-via"))
```

**curl**

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

## 路由策略 `auto:*`

单写 `auto` 会走你当前生效的回退链。加个后缀可以只影响这一次请求，不用改仪表盘：

- `auto:smart` —— 偏向智能评分最高的模型
- `auto:fast` —— 偏向实测速度（吞吐和首字节时间）
- `auto:cheap` —— 偏向省钱；目前和 `balanced` 是同一套权重（池子里的东西本来就都是免费的）
- `auto:reliable` —— 偏向近期成功率
- `auto:balanced` —— 默认权重（稳定性优先，速度和智能分摊剩下的部分）

这些策略会对 **所有已启用的模型** 重新排序，忽略你的链路顺序。常见的同义写法也能识别（`auto:fastest`、`auto:speed`、`auto:smartest`、`auto:cheapest`、`auto:budget` 等等），整个模型字符串不区分大小写。

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto:fast",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

`auto:<配置档名>` 会走某个具名配置档的链路，而不是当前生效的那条，这样不同工具可以通过同一把密钥使用不同的链路：

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto:coding",
    "messages": [{"role": "user", "content": "Write a binary search in Rust."}]
  }'
```

配置档名写错会返回一个明确的 `400`，而不是悄悄退回默认行为。配置档与上面的策略同名时，配置档优先：如果有一个叫 `reliable` 的配置档，`auto:reliable` 走的就是它。配置档就是具名的回退链（见 [功能](../../../README.zh-cn.md#功能)），在仪表盘里创建和切换；当前生效的那条就是单写 `auto` 会用的。

## 模型列表

`GET /v1/models` 列出整个目录，包括你暂时还调用不了的模型，这样客户端既能展示有哪些模型，也能展示哪些已经接通。`?available=true`（别名 `?connected=true`）只保留有已启用密钥的模型，即使那把密钥此刻正处于冷却中。`?ready=true` 只保留此刻就能处理请求的模型，与下文的 `?execution_status=ready` 相同。

每个目录条目还带有 `execution_status`，实时回答「现在发请求能不能成功」：

- `ready` —— 至少有一把密钥真的能处理它：已启用、健康或尚未探测、没有被限定到别的模型、不在限流冷却期内，并且处于速率窗口和词元窗口之内。`status` 仍为 `unknown` 的密钥也算 ready，因为探测是惰性的，新密钥在出现反证之前都视为可用。
- `needsKey` —— 模型已禁用，或者根本没有任何已启用的密钥与它匹配。
- `exhausted` —— 有密钥匹配这个模型，但此刻每一把都被挡住了，所以请求会立即失败。一连串 429 之后就是这个状态，冷却到期后会自行恢复。

`?execution_status=ready`（也可以是 `needsKey`、`exhausted`；不区分大小写）把目录行筛到某一种状态，这样智能体不用读完整张列表就能拿到它能调用的模型。无法识别的值不做任何过滤。和 `?available=` 一样，这个过滤只作用于目录行：`auto`、`fusion` 和各条 `auto:<profile>` 链是路由入口，而不是自带密钥的模型，所以始终会列出。

```bash
curl "http://localhost:3001/v1/models?execution_status=ready" \
  -H "Authorization: Bearer freellmapi-your-unified-key"
```

### 按能力过滤

下面这些过滤条件可以互相组合，也可以和上面的过滤条件一起使用：

| 参数 | 保留的目录行 |
|---|---|
| `min_context=<tokens>` | `context_window` 不小于该值；窗口未知的模型会被排除 |
| `supports_tools=true\|false` | 支持或不支持工具调用 |
| `supports_vision=true\|false` | 支持或不支持图片输入 |
| `platform=<slug>` | 由该提供方提供，例如 `groq` |

每个目录条目都带有这些过滤条件所比较的值：`context_window`、`supports_tools`、`supports_vision` 和 `platforms`。格式错误的值（例如 `min_context=200k`）会返回 `400`，并指明是哪个参数。路由入口仍按上文所述列出。

```bash
curl "http://localhost:3001/v1/models?execution_status=ready&supports_tools=true&min_context=200000" \
  -H "Authorization: Bearer freellmapi-your-unified-key"
```

### 默认只列出可用的模型

有些客户端（比如 Open WebUI）请求 `/v1/models` 时不带任何查询参数，自己没法要求只看 `ready`。打开 **设置 > 常规 > 仅列出当前可用的模型**，就能让所有没有指定过滤条件（`execution_status`、`available`、`connected` 或 `ready`）的列表请求默认这样做。新安装上它是关闭的。开启后：

- 目录行就是 `ready` 的那些，再去掉上游已下线、且开关仍处于关闭状态的模型。冷却结束后，模型在下一次刷新时就会回来；这里没有缓存。
- 只有当前生效的链里有 ready 的模型时才列出 `auto` 和 `fusion`；每个 `auto:<profile>` 也只在它那条链里有 ready 模型时才列出。
- Claude 系列别名（`claude-sonnet-4-5`、`claude-haiku-4-5` 等）沿用原来的规则：只要有任何模型有密钥就一直列出，因为 Claude Desktop 和 Claude Code 靠它们发现网关。它们的路由方式和 `auto` 相同。
- 没有任何模型有密钥时，列表为空。
- Anthropic 形态的列表（带 `anthropic-version` 头的请求）遵循同样的规则。`GET /v1/models/{id}`、`/v1/codex/models`、Ollama 和 Gemini 的列表以及仪表盘都不受影响。

单个请求仍然可以自己选择过滤条件。设置开启时，`?execution_status=all`（或任何不是状态名的值）会返回完整目录。按能力过滤不算这类条件：设置开启时，`?supports_tools=true` 列出的是支持工具调用的 ready 模型。

### 分别列出每个提供商

像 `llama-3.3-70b` 这样的一个名称涵盖提供该模型的所有提供商。只显示平铺列表的客户端（比如 Open WebUI 或 Hermes）因此无法选择提供商。打开 **设置 > 常规 > 分别列出每个提供商的模型**，就会为每个提供商多加一行，例如 `groq:llama-3.3-70b` 和 `openrouter:llama-3.3-70b`。自定义端点还会带上它的标识：`custom:llama-3.3-70b#relay-a.example.com-v1`。新安装上它是关闭的。

使用这类名称的请求只会发给该提供商，不会切换到其他提供商。普通的行仍保留在列表中，上面的所有过滤条件也适用于新增的行。`?provider_qualified=true` 或 `?provider_qualified=false` 可以为单个请求做选择，不受设置影响。Anthropic、Gemini、Ollama 和 Codex 的列表不受影响。

## 流式输出

```python
stream = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Stream me a haiku about SQLite."}],
    stream=True,
)
for chunk in stream:
    if not chunk.choices:  # 最后一个分块只带 `usage`
        continue
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

每个流都以一个 `choices: []` 的用量分块结束，即使请求没有设置 `stream_options.include_usage` 也是如此。像上面那样跳过 `choices` 为空的分块，或者从中读取 `chunk.usage`。

## 工具调用

传入 OpenAI 风格的 `tools` 和 `tool_choice`，助手的响应会原样经代理往返，和直连 OpenAI API 一模一样。多步流程（助手发出 `tool_calls` → 以 `tool` 角色回填结果 → 最终答案）在路由器能触达的每一家提供方上都能跑通。

```python
tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Get current weather for a city.",
        "parameters": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"],
        },
    },
}]

# 1. 模型请求调用工具
first = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "What's the weather in Karachi?"}],
    tools=tools,
    tool_choice="required",
)
call = first.choices[0].message.tool_calls[0]

# 2. 你执行工具，把结果回填进去
final = client.chat.completions.create(
    model="auto",
    messages=[
        {"role": "user", "content": "What's the weather in Karachi?"},
        first.choices[0].message,
        {"role": "tool", "tool_call_id": call.id, "content": '{"temp_c": 32, "cond": "sunny"}'},
    ],
    tools=tools,
)
print(final.choices[0].message.content)
```

配合 `stream=True` 也可以，你会先收到一串 `delta.tool_calls` 分块，然后是一个 `finish_reason: "tool_calls"` 收尾。底层实现上，兼容 OpenAI 的提供方（Groq、Cerebras、Mistral、OpenRouter、HuggingFace、Cloudflare、Cohere 兼容模式）会直接透传请求；发往 Gemini 的请求会被翻译成 Google 的 `functionDeclarations` / `functionResponse` 结构，响应再翻译回来。

## Gemini 的 Google 搜索接地

Google 的模型可以把答案锚定在实时的 Google 搜索结果上。由于 OpenAI 的协议格式没法表达这件事，你可以请求一个名为 `google_search` 的工具，Google 提供方会把它翻译成 Gemini 原生的接地工具。它可以单独发送，也可以和你正常的函数工具一起发送。

```python
resp = client.chat.completions.create(
    model="gemini-2.5-flash",  # 固定到某个 Google 模型，让请求路由到那里
    messages=[{"role": "user", "content": "Who won the F1 race this weekend?"}],
    tools=[{"type": "function", "function": {"name": "google_search", "parameters": {}}}],
)
print(resp.choices[0].message.content)
```

## 网页搜索 `POST /v1/search`

`POST /v1/search` 把查询交给已启用的搜索引擎（例如 Tavily、Exa、Brave Search、Outcrawl、TinyFish 或 SearchApi）执行，返回 `{ query, results, provider, engine }`。`GET /v1/search/engines` 列出这些引擎，以及每个引擎是否可用。

**自定义搜索中继（#1777）。** 搜索也可以指向你自己的中继，而不是目录里的引擎：在仪表盘里打开 **密钥 → 添加密钥 → 自定义端点**，选择 **网页搜索**；或者用 `POST /api/media/custom` 注册，设置 `modality: "search"`，并提供中继的 `baseUrl`、一个 `model` id 和可选的 `apiKey`（无密钥的本地中继可以省略）。中继使用 Tavily 的协议格式：`POST {base_url}/search`，请求正文为 `{ query, max_results }`，返回 `{ results: [{ title, url, content, score? }] }`。已注册的中继排在所有目录引擎之前尝试，所以能用的中继总是最先应答；中继宕机时，会像任何引擎故障一样转移到目录引擎。

## 决策 `POST /v1/decisions` 与 `POST /v1/systemone`

决策模型针对一个 `state` 回答带类型的问题，而不是生成文本。发送 `{ model?, state, questions: { <id>: { type, instructions, criteria? } } }`，其中 `type` 为 `choice`、`noul`（是/否）或 `score`。回复为 `{ object: "decision", model, provider, answers: { <id>: … }, usage }`。`/v1/systemone` 是同一个端点，只是用了 System One 这个名字。`GET /v1/decisions/models` 列出可用的模型。

**自定义决策端点（#1777、#2148）。** 决策也可以指向你自己的服务器：在仪表盘里打开 **密钥 → 添加密钥 → 自定义端点**，选择 **决策** 并设置 **格式**；或者用 `POST /api/media/custom` 注册，设置 `modality: "decision"`，并提供服务器的 `baseUrl`、一个 `model` id、可选的 `apiKey`，以及 `decisionFormat`：

- `"decide"`（默认值，也是 #2148 之前添加的所有端点使用的格式）：`POST {base_url}/decide`，请求正文为 `{ model, prompt, choices, context }`，每个问题调用一次，应答为 `{ decision, confidence?, reasoning? }`。
- `"systemone"`：`POST {base_url}/systemone`，请求正文为 `{ model, state, questions }`，所有问题一次调用完成，应答为 `{ model?, answers, usage? }`，与本端点返回的形态相同。llama.cpp server、Ollama（0.35.0 及以上）和 LM Studio 的决策模型使用这种格式，串接另一个 FreeLLMAPI 也用它。LM Studio 的 base URL 是 `http://localhost:1234/v1`。

只有能按所选格式解析为决策的回复才算数。HTTP 200 但内容是别的东西时（LM Studio 对它不提供的路由也会返回 200 和一个错误正文），会转移到下一个决策模型，错误信息会提示检查 base URL 或切换格式。密钥检查发送的是同样的单问题决策：只提供决策的端点会显示为失败，并附上这条信息；同时提供聊天模型的端点保持原有状态，这条信息显示在密钥下方。提交的表单如果没有 `decisionFormat`，已登记过的模型会保留已存储的格式。`/decide` 的细节见 [无密钥决策与类型化抽取](../../decision-extraction.md)。

## 原生 Gemini API

Gemini 系列 SDK 和 Gemini CLI 可以使用原生的 `/v1beta` 接口：

- `GET /v1beta/models`
- `GET /v1beta/models/{model}`
- `POST /v1beta/models/{model}:generateContent`
- `POST /v1beta/models/{model}:streamGenerateContent`（Gemini CLI 需要加 `?alt=sse`）
- `POST /v1beta/models/{model}:countTokens`

```bash
curl "http://localhost:3001/v1beta/models/gemini-2.5-flash:generateContent" \
  -H "x-goog-api-key: freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"hello"}]}]}'
```

像 `gemini-2.5-flash` 这样的 Gemini 模型名，是通过 Gemini 系列映射（密钥 → Gemini 模型映射）解析的，而不是直接查目录，所以它们会路由到 Auto，或者路由到你为每个系列固定的那个目录模型。直接写目录里的 id 也一样能用。

客户端档案密钥（`sk-cp-…`）同样可以通过 `/v1beta` 的生成/流式路由鉴权，其强制提示词会注入在 `systemInstruction` 之前。

`contents` 里的文本、内联数据、函数调用与响应、系统指令、函数声明、结构化 JSON 输出、生成控制参数和思考额度，都会翻译进同一套内部的聊天与回退流程。Bearer 认证同样可用。Gemini 的 `?key=` 查询参数只在 `/v1beta` 下被接受；建议优先用请求头，因为写在 URL 里的凭据会泄漏到历史记录和日志中。

## Ollama 模拟

这个需要主动开启的 Ollama 接口，在 `/api/*` 下实现了 tags、chat、generate、show、version、embed 以及旧版 embeddings。流式输出是 Ollama 兼容的 NDJSON。它默认为 `off`，可以在 **密钥 → 智能体** 里选择 `open-loopback` 或 `key-required`。open-loopback 模式会检查直连的套接字对端，所以桌面端的局域网访问不会在你不知情的情况下把它变成一个无身份验证的局域网端点。

`/api/embeddings` 这个路径同时也归仪表盘所有。带着有效仪表盘会话的请求会交给仪表盘处理；其他所有打到这个确切路径的请求都被当作 Ollama 的旧版 embeddings，按上面的模拟策略处理。

## 可撤销的 URL 令牌

无法发送请求头的客户端，可以在 `/v1/t/{token}/…` 下访问模型列表、聊天补全、Responses，以及 Ollama 风格的 chat 和 tags。这些令牌是随机生成的，只以哈希形式存储，可以单独撤销，并且不是那把统一密钥。在 **密钥 → 智能体** 里创建和撤销它们。

即便如此也请把它们当作敏感信息：URL 常常会被 shell 历史、反向代理、浏览器历史和遥测数据留存下来。撤销是立即生效的。

## 视觉与图像输入

用标准的 OpenAI `image_url` 内容块发送图片（base64 的 `data:` URL 或者 `http(s)` URL 都行）。当请求里含有图片时，路由器会把自己限制在 **具备视觉能力的模型** 上，忽略纯文本模型。视觉模型在回退链页面上带有 **Vision** 标记；当前这批包括 Gemini（2.5 / 3.x）、Llama 4 Scout/Maverick（Groq、NVIDIA）、GLM-4.6V Flash（Z.ai）、Nemotron Nano 12B VL（OpenRouter），以及 GitHub 的 GPT-4o / GPT-4.1。

```python
resp = client.chat.completions.create(
    model="auto",  # 自动路由到视觉模型
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "What's in this image?"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,<...>"}},
        ],
    }],
)
print(resp.choices[0].message.content)
```

如果你的回退链里没有启用任何具备视觉能力的模型，带图片的请求会返回一个明确的 `422`（`code: "no_vision_model"`），而不是悄悄把图片丢掉。`/v1/responses` 也接受图像：使用带 `image_url`（https URL 或 base64 data URL）的 `input_image` 部分。Files API 的 `file_id` 引用会返回 `422`（`code: "unsupported_image_input"`）。

## 文档附件

`/v1/messages` 接受 Anthropic 的 `document` 内容块，前提是其来源已经是文本：

```json
{"type": "document", "title": "contract.txt",
 "source": {"type": "text", "media_type": "text/plain", "data": "PAYMENT TERMS: net 30."}}
```

`text` 和 `content` 来源会内联进提示词，外面包一层围栏，围栏的标记取自文档正文的哈希，这样模型能分清引用的材料和你的指令。标记由内容派生而不是随机生成，所以重复发送的附件能让提示词前缀保持稳定，依然可以缓存。

**二进制来源，即 `base64`（PDF、DOCX、XLSX 等）和 `url`，会返回 `400`。** 池里没有任何提供方接受它们，本地也没有转换器，所以诚实的做法是拒绝：转发请求会丢掉附件，然后对一份模型从没见过的文档给出一个自信的答案。拒绝发生在路由之前，不消耗任何提供方额度。请改为发送提取出来的文本。

`url` 来源会被拒绝，而不是由代理替你抓取；让代理去取任意 URL，会把它变成一个替客户端转发任意请求的工具。

## 图像与视频生成及文本转语音

`POST /v1/images/generations`、`POST /v1/videos/generations` 和 `POST /v1/audio/speech` 会在提供媒体模型的提供方之间路由。图像和语音也接受自定义的 OpenAI 兼容媒体端点，视频不接受。可以在仪表盘的 **模型 → 图像 / 视频 / 音频** 标签页里浏览和开关它们。

图像生成也可以编辑图像。在提示词之外发送 `image` 字段：一个字符串，或包含 1 到 4 个字符串的数组。每个字符串是 base64 图像、`data:` URL 或 `https://` URL。这是对生成端点的扩展。网关没有 OpenAI 的 multipart `POST /v1/images/edits`，所以 OpenAI SDK 的 `images.edit()` 不可用；请改为向 `/v1/images/generations` 发送 JSON：

```bash
curl http://localhost:3001/v1/images/generations \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"make the sky orange","image":"https://example.com/photo.png","response_format":"b64_json"}'
```

- 只有接受源图像的提供方会收到编辑请求：Cloudflare FLUX.2 模型（最多 4 张，每张不大于 512x512，以 `input_image_0` 到 `input_image_3` 发送）和 AI Horde（1 张，以 `source_image` 加 `source_processing: "img2img"` 发送）。网关不会把编辑请求发给只做文生图的提供方，因为它会忽略图像。
- 图像必须是 PNG、JPEG 或 WebP。网关根据字节判断类型，而不是根据 `data:` URL 或 `Content-Type` 头。每张图像上限 8 MB，所有图像合计上限 16 MB。
- `https://` URL 由网关下载。每次重定向都会检查 URL，回环、私有、链路本地和云元数据地址都会被拒绝，即使没有设置 `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS` 也是如此。`http://` URL 会被拒绝。
- 错误：图像无效、下载被拒绝或失败，或者指定的 `model` 不能编辑，返回 `400`。没有任何能编辑的提供方有可用密钥时，返回 `503`。
- `response_format` 对编辑与对生成的作用相同。

图像生成接受 `response_format`，`data` 中的每一项总会带有你要求的字段：

- `"b64_json"`：每一项都有 `b64_json`。提供方只返回 URL 时，网关会下载图像（每次重定向都检查 URL，上限 16 MB，超时 60 秒）并编码。下载失败时会尝试下一家提供方。
- `"url"`，或不传 `response_format`（OpenAI 的默认值）：每一项都有 `url`。提供方只返回 base64 时，`url` 是一个 `data:image/png;base64,...` URL（MIME 类型由图像字节判断）。提供方给出的 URL 原样返回。提供方的 URL 可能会过期，需要保存图像时请要求 `b64_json`。

网关不会删除提供方返回的字段。同一项可能同时带有 `url` 和 `b64_json`；把 base64 图像也作为 `url` 发送，会让响应大约变成两倍大。

视频生成由 `VIDEO_PLATFORMS` 中的平台提供：**`pollinations`**、**`huggingface`**、**`novai`**、**`varosity`** 和 **`apify`**。它接受一个 JSON 请求正文，包含 `prompt`、可选的 `model`（默认 `auto`），以及因提供方而异的 `duration`、`aspect_ratio`、`image`、`seed` 和 `audio` 选项。一个视频任务要跑好几分钟，所以整个接口**有 5 分钟的超时上限**（`VIDEO_FETCH_TIMEOUT_MS`）；到时提供方还没完成，请求就返回 `504`。客户端在生成中途断开时，会通过套接字的 `close` 事件被检测到，随即中止工作，网关就不会为一个没人等待的响应继续轮询（以及转移到第二家提供方）。

HuggingFace 的模型经由 **fal 队列**（`router.huggingface.co/fal-ai/…`）路由：请求以排队任务的形式提交，每 500 ms 轮询一次，直到 `COMPLETED`，再取回生成的视频 URL 并以流式传回。Pollinations 的模型直接请求。响应是生成视频的二进制数据（默认 MP4），带有 `X-Provider` 和 `X-Model` 响应头：

```bash
curl http://localhost:3001/v1/videos/generations \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","prompt":"a sunrise over a quiet lake","duration":6}' \
  --output video.mp4
```

## Fusion 多模型合成

请求虚拟模型 `fusion`，路由器会把你的提示词并行分发给一组风格各异的免费模型，再由一个评审模型从这些草稿中合成出一个答案。参与的模型组、评审模型和策略都可以在仪表盘的 **Fusion** 页配置，也可以按请求通过 `fusion` 字段指定；每一次子调用都会正常走路由、额度和分析统计。

## 响应头

每个响应都带一个 `X-Routed-Via: <平台>/<模型>` 头，你可以据此看出每次调用实际是哪家提供方处理的。如果请求在提供方之间转移过，还会看到 `X-Fallback-Attempts: N` 和 `X-Fallback-Trail`，后者列出每一个失败的跳转及其原因：

```
X-Fallback-Attempts: 2
X-Fallback-Trail: groq/llama-3.3-70b key1=rate_limited; google/gemini-2.5-flash key2=timeout
```

`X-Fallback-Detail` 进一步给出这些跳转各自的**代价**，这部分从 trail 里还原不出来：一个 40 秒才得到应答的请求，无论是一家提供方卡了 39 秒，还是四家都迅速失败，trail 看起来都一模一样：

```
X-Fallback-Detail: groq/llama-3.3-70b key1=rate_limited t=0+39000ms msg=Groq API error 429: rate limit; google/gemini-2.5-flash key2=timeout t=39000+12ms
```

`t=<start>+<duration>ms` 是这一跳相对故障转移链起点的偏移量，以及它运行了多久。`msg=` 是提供方返回的错误，经过脱敏和截断；它总在每条记录的最后，其中的分号都会被换成逗号，这样 `; ` 始终是没有歧义的记录分隔符。

这个详情头**默认关闭**，因为它会把各跳的耗时和提供方的错误文本放进响应。用 `FALLBACK_DETAIL_HEADER=1` 或设置项 `expose_fallback_detail_header` 打开，后者优先。两个头最多列出十跳，之后用 `; +N more` 标记。

只有已经**失败**的跳转才会出现。真正为请求提供服务的那一跳要等它的响应结束后才记录（JSON 发送之后，或流关闭之后），所以在响应头还能写入的时候，它的耗时还不存在。要看是哪家提供方处理的，请用 `X-Routed-Via`。

HTTP 头只能携带可打印的 ASCII 字符，所以模型 id 里超出这个范围的字符（比如中转目录里的中文名称）在响应头中会被百分号编码。把这个值丢给 `decodeURIComponent`（或 `urllib.parse.unquote`）就能还原。

可选开启的响应缓存能按请求用 `X-FreeLLM-Cache: on|off` 开关。它是一个针对完全相同的请求（包括流式）做精确匹配的内存 LRU（流式命中会原样重放存储的 SSE）（以整个请求的规范化 SHA-256 为键，带 TTL 和温度门槛，节省量统计显示在仪表盘上）。默认关闭；缓存命中不消耗任何提供方额度。

启用[提示词压缩](../compression/01-compression-pipeline.md)后，`X-FreeLLM-Compress: off|on|lossless|standard|aggressive` 可以对单次请求关闭或调低已配置的模式，但不能高于运维方配置的模式。响应会报告实际生效的模式和预估节省量，例如 `X-FreeLLM-Compress: standard; saved~=1840`。

`X-FreeLLM-Task-Type: code|chat|auto` 告诉路由器这一轮是什么类型，让它据此调整路由权重：`code` 把一部分速度权重让给智能（答错的代价比答得慢更高），`chat` 则相反。它只是一个软偏好：能力门槛、故障转移链和模型目录都不受影响，默认偏移量是单个维度的 30%。默认值是 `auto`：带工具的请求，以及含有明确代码特征（围栏代码块、声明、堆栈帧、`file.ts:214` 这样的引用）的消息按 `code` 处理，其余请求完全保持配置好的预设权重。`fastest`、`reliable` 和 `custom` 这几种路由策略会忽略这个头，因为它们本身就是运维方对权重取舍的明确选择。

偏移幅度可以由运维方调整：`GET /api/settings/task-weight-share` 读取当前比例，`PUT /api/settings/task-weight-share` 配合 `{"share": 0..1}` 设置它（默认 `0.3`）。`0` 关闭这种偏向，但请求头本身仍然被接受；`null` 把设置清回默认值。改动对下一个请求生效，无需重启。

## 嵌入

`/v1/embeddings` 兼容 OpenAI，但和聊天路由有一处刻意的区别：**故障转移绝不跨模型。** 不同模型产出的向量位于互不兼容的空间里，悄悄换个模型会污染建立在这个代理之上的任何向量库。所以嵌入是按 **系列**（一个模型身份加一个维度）路由的，故障转移只在服务于同一系列的提供方之间进行。

```python
resp = client.embeddings.create(
    model="auto",          # 默认系列；也可以写系列名，比如 "bge-m3"
    input=["the quick brown fox", "pack my box with five dozen liquor jugs"],
)
print(len(resp.data), "vectors of", len(resp.data[0].embedding), "dims")
```

```bash
curl http://localhost:3001/v1/embeddings \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "auto", "input": "hello world"}'
```

`model` 接受 `auto`（配置好的默认系列）、某个系列名，或者某家提供方专属的模型 id（会解析到它所属的系列）。可用的系列：

| 系列（`model`） | 维度 | 提供方（故障转移顺序） |
| --- | --- | --- |
| `gemini-embedding-001` *（默认）* | 3072 | Google |
| `embed-v4.0` | 1536 | Cohere |
| `bge-m3` | 1024 | Cloudflare → Hugging Face |
| `qwen3-embedding-0.6b` | 1024 | Cloudflare |
| `nv-embedqa-e5-v5` | 1024 | NVIDIA |
| `llama-nemotron-embed-1b-v2` | 2048 | NVIDIA |
| `llama-nemotron-embed-vl-1b-v2` | 2048 | NVIDIA → OpenRouter |
| `embeddinggemma-300m` | 768 | Cloudflare |

同步的目录会为这份列表增加更多模型和提供方，其中两家可以直接使用你已有的聊天密钥：

- **Mistral**：`mistral-embed`（1024）和 `codestral-embed`（1536）。`codestral-embed` 还接受 `dimensions`，例如 `"dimensions": 512`；`mistral-embed` 只有一种尺寸。
- **OVH AI Endpoints**：`bge-m3`（1024）、`Qwen3-Embedding-8B`（4096）和 `bge-multilingual-gemma2`（3584），都只提供原生尺寸。经常使用请添加 OVH 密钥：没有密钥时，OVH 对同一 IP 地址每个模型每个自然年只响应一次嵌入调用，之后返回 `429`（2026 年 12 月 28 日核实）。

`input_type` 是可选字段。非对称模型（NVIDIA NeMo Retriever，以及注册时设置了 input type 的自定义端点）把查询和文档嵌入到不同的空间：索引文档时发送 `"input_type": "passage"`，搜索时发送 `"query"`。`search_query` 会映射为 `query`，`document` 和 `search_document` 会映射为 `passage`。其他值会被忽略，对称模型永远收不到这个字段。不发送时，NVIDIA 使用 `query`，自定义端点使用注册时保存的值。

默认系列、各提供方的开关和优先级都在仪表盘的 **模型 → 嵌入** 页。为某个向量库选定一个系列之后就别再换了，这正是「系列」这个设计存在的意义。

## Anthropic 与 Claude 客户端

FreeLLMAPI 同样会讲 Anthropic 的 Messages API，所以任何为 Claude 写的东西，包括 **Claude Code** 和官方 Anthropic SDK，都能跑在你的免费池上。把客户端指向你服务器的 **根地址**（Anthropic 客户端会自己拼上 `/v1/messages`），用统一密钥认证即可。`x-api-key` 和 `Authorization: Bearer` 两种方式都接受。

```bash
curl http://localhost:3001/v1/messages \
  -H "x-api-key: freellmapi-your-unified-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

**客户端档案密钥**（`sk-cp-…`，见仪表盘的档案页）同样可以通过 `/v1/messages` 鉴权：档案的服务端强制系统提示词会注入在调用方 `system` 轮之前，与 `/v1/chat/completions` 上的行为完全一致。

Claude 的模型名在 **密钥 → Anthropic** 标签页里映射到你的免费池：每个系列（`default`、`opus`、`sonnet`、`haiku`）可以路由到 `auto`（由路由器挑一个免费模型），也可以固定到你指定的模型。`POST /v1/messages/count_tokens` 和一个按内容协商的 `GET /v1/models`（发送了 `anthropic-version` 时返回 Anthropic 的结构）也都实现了。流式、系统提示词、工具使用和图像输入，都经由和 OpenAI 端点相同的那套路由翻译。

> **Claude 的模型名只是标签。** Claude Code 会显示 “Opus”、“Sonnet” 这样的名字，响应里也会带上客户端请求的 `claude-*` 名称。在默认设置下，回答来自你免费池里的模型，而不是 Anthropic 的 Claude 模型。只有当你添加了提供真实 Claude 模型的提供方，并在 **密钥 → Anthropic** 标签页把某个系列固定到它时，才会用到真实的 Claude 模型。想知道是哪个模型回答的，可以查看 `X-Routed-Via` 响应头，或者查看仪表盘 **分析** 页面里的 **最近调用**。

**Claude Code 自动模式（#1589、#2011）。** 在自动模式下，Claude Code 会请服务器审查工具调用：它发送一个 `safeguards` 请求字段（类型为 `dangerous_tool_use`）和一个 `anthropic-beta` 值，并从回复中读取 `safeguard_results`。这项审查由 Anthropic 的服务器执行。FreeLLMAPI 路由到的是非 Anthropic 模型，所以这里无法执行审查，FreeLLMAPI 也不会编造审查结论。

网关的做法：

- 接受 `safeguards` 和 `anthropic-beta`，但不把它们转发给兼容 OpenAI 的上游（上游会拒绝未知字段）。
- 提供方返回了自己的 `safeguard_results` 时，原样传回：JSON 回复中放在顶层，流式回复中放在 `message_delta.delta` 里。
- Claude Code 请求了审查而没有提供方作答时，回复会带上协议中明确表示「此处不支持」的状态 `[{"type":"dangerous_tool_use","status":{"type":"unsupported"}}]`。这不是审查结论。之后 Claude Code 会用它自己的分类器请求来检查操作，这些请求同样经过 FreeLLMAPI 发往你的免费池。

这种情况下 Claude Code 仍会显示 "isn't eligible" 提示，并说明以后的版本会移除这个回退。要让自动模式在无人值守时继续工作，请在启动 Claude Code 时使用 Anthropic 为无法执行服务端审查的网关提供的文档化设置：

```bash
export CLAUDE_CODE_AUTO_MODE_SERVER=0
```

在 Windows PowerShell 上：

```powershell
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
```

`freellmapi setup-claude` 会把它写进生成的 `settings.json`；`freellmapi launch` 也会设置它，除非你的 shell 已经设置过。设置之后，Claude Code 不再询问服务器，不再显示该提示，而是用自己的分类器请求检查每一个操作。自动模式的安全检查和权限依然开启。这些分类器请求发往 FreeLLMAPI，消耗的是你免费提供方的额度，不会发给 Anthropic。Anthropic 在文档中说明这个变量是临时的（[auto mode classifier billing](https://code.claude.com/docs/en/auto-mode-classifier-billing#make-the-session-eligible)）。

**Claude Code** —— 把它指向你的服务器再启动：

*在 macOS / Linux 上（Bash）：*
```bash
export ANTHROPIC_BASE_URL=http://localhost:3001
export ANTHROPIC_AUTH_TOKEN=freellmapi-your-unified-key   # 不是 ANTHROPIC_API_KEY
export CLAUDE_CODE_AUTO_MODE_SERVER=0   # 自动模式：见上文说明
claude
```

*在 Windows 上（PowerShell）：*
```powershell
$env:ANTHROPIC_BASE_URL="http://localhost:3001"
$env:ANTHROPIC_AUTH_TOKEN="freellmapi-your-unified-key"
$env:CLAUDE_CODE_AUTO_MODE_SERVER="0"
claude
```

> 请用 `ANTHROPIC_AUTH_TOKEN`（作为 Bearer 令牌发送），**不要**用 `ANTHROPIC_API_KEY`。Claude Code 会把已设置的 `ANTHROPIC_API_KEY` 当成互相冲突的第一方凭据，从而拒绝启动。

## 用量 API `GET /v1/usage`

`GET /v1/usage` 回答「这个网关这个月到底用掉了多少」，数据来自持久化的 `key_monthly_usage` 账本，和每月密钥上限执行时用的是同一组数字，所以它永远不会和计算 `429 quota_exceeded` 的依据产生偏差。用统一代理密钥认证（和每个 `/v1` 路由一样的 `Authorization: Bearer`）。

```bash
curl http://localhost:3001/v1/usage -H "Authorization: Bearer $FREELLMAPI_KEY"
```

```json
{
  "object": "usage",
  "month": "2026-10",
  "resetsAt": "2026-11-01T00:00:00.000Z",
  "requests": 152,
  "tokens": 104000000,
  "byPlatform": [{ "platform": "opencode", "requests": 90, "tokens": 80000000 }],
  "byKey": [
    { "keyId": 3, "platform": "opencode", "label": "work laptop", "enabled": true,
      "requests": 90, "tokens": 80000000, "requestCap": null, "tokenCap": 50000000 }
  ]
}
```

`byKey` 是按提供方密钥的明细：当某台机器上的智能体配置吃掉了整月额度、而池里其他密钥毫发无损时，要看的就是这一行。`requestCap` / `tokenCap` 是[每月提供方密钥预算](#每月提供方密钥预算)里的上限（`null` 表示不限）；用量**不会**被截在上限处，所以一把密钥报告的数字可能超过上限，正是这一点让下一个请求得到 `429`。本月开始之后被删除的密钥归到平台 `removed` 下报告，不带上限。只有**统一**代理密钥能调用这个路由；客户端档案密钥和 URL 令牌会得到 `403`。

## 免费档预算 API

`GET /api/free-tier` 以**按额度池去重**的月度概览形式返回运维方的免费档预算。同一平台上的许多模型共享同一个免费池，把每个模型标注的额度相加会重复计算；这个端点把模型合并成额度池（`inferQuotaPoolKey`），**每个池只报告一个公开的预算**（池中见到的最大 `parseBudget` 值），再乘以该平台可用（已启用，且健康或状态未知）密钥的数量。在链中被禁用的行仍然计入所属的池，因为它们共享同一份提供方额度；它们只会被标记，从不被剔除，所以总数和仪表盘上按模型堆叠的柱状图一致。

```json
{
  "generatedAt": "2026-08-25T12:00:00.000Z",
  "summary": {
    "poolCount": 18,
    "documentedMonthlyTokens": 7400000000,
    "creditsBasedPools": 2,
    "unpublishedPools": 3
  },
  "pools": [
    {
      "poolKey": "google::project",
      "platform": "google",
      "memberModelIds": ["gemini-3.0-flash", "gemini-2.5-flash"],
      "modelCount": 2,
      "disabledModelCount": 0,
      "keyCount": 1,
      "documentedBudget": 120000000,
      "bestLabel": "~120M",
      "kind": "documented",
      "quota": { "limit": 150000000, "remaining": 98000000, "resetAt": "2026-08-26T00:00:00.000Z", "metric": "tokens", "keyCount": 1 }
    }
  ]
}
```

- `kind` ∈ `documented`（有可解析的月度预算）、`credits`（按点数计费）或 `unpublished`（没有公开的数字）。
- 提供方报告实时观测值时，`quota` 会带上它们（limit / remaining / reset / metric）；`metric` 的优先顺序是 `tokens` → `credits` → `neurons` → `requests`。
- 挂在仪表盘会话（`requireAuth`）之后；不使用统一的 `/v1` 密钥。

## 备份 API

`GET /api/backups` 列出网关生成的数据库快照（定时生成，或通过 `POST /api/backups` 手动生成）。每个备份都是一份普通的 SQL 转储；其中保存的提供方密钥仍以 `ENCRYPTION_KEY` 加密。转储头部带有一个 **sha256 密钥指纹**：`restore` 会拒绝在另一个 `ENCRYPTION_KEY` 下写出的转储（报告 `backup: <fingerprint>; server: <fingerprint>`）。磁盘上的布局以 `DUMP_FORMAT = 1` 标记版本；格式不同或密钥不同的转储会以 `409` 拒绝。来自较早版本的转储会先升级再恢复：先载入转储旁边的一个临时数据库，运行此后发布的迁移，再用结果替换当前数据。来自更新版本的转储会以 `409` 拒绝。

```json
{
  "items": [
    {
      "id": 14,
      "filename": "auto-backup-20260825-040000-a1b2c3.sql",
      "filesize": 2418688,
      "isFull": true,
      "source": "scheduled",
      "createdAt": "2026-08-25T04:00:00.000Z",
      "tables": ["api_keys", "models", "fallback_config", "settings", "..."]
    }
  ],
  "total": 14
}
```

端点（全部在 `requireAuth` 之后）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/backups` | 分页列表（`?page=&pageSize=`，最大 200） |
| `POST` | `/api/backups` | 立即创建；可选的 `tables` 白名单（≤ 500 个表名） |
| `GET` | `/api/backups/:id/download` | 下载 SQL 转储 |
| `POST` | `/api/backups/:id/restore` | 恢复到正在使用的数据库（密钥或格式不匹配，或转储来自更新版本时拒绝） |
| `DELETE` | `/api/backups/:id` | 删除一个备份 |
| `GET` | `/api/backups/tables` | 转储可以包含的表 |
| `GET` / `PUT` | `/api/backups/schedule` | 读取 / 写入备份计划（HH:mm、间隔天数、路径） |

## 每月提供方密钥预算

已认证的仪表盘客户端可以通过 `PATCH /api/keys/:id` 设置 `monthlyRequestCap` 和 `monthlyTokenCap`。两者都是非负整数；`0` 表示不限。这些限制作用于一把上游提供方密钥，覆盖聊天、嵌入和带密钥的媒体请求，并在每月 1 日 00:00 UTC 重置。它们不会单独作用于下游的客户端档案。

成功的请求数和上报的词元数保存在一个持久化的月度账本里。清理请求日志不会清空这个账本。升级时会回填现有保留的请求历史；升级之前已被清理掉的用量无法重建。进行中的请求在完成之前会预占额度，长时间运行的流也一样。失败的尝试会释放预占。

词元预占使用路由时的估算值。提供方实际的词元用量可能不同，所以最终响应可能让记录的用量超过配置的词元上限；之后的请求就会被拒绝。这是一道用量防护，而不是精确的计费限额。媒体请求计入请求数上限；当前的媒体适配器不报告词元用量。预占只在单个网关进程内协调请求，不跨多个网关副本。

当所有原本符合条件的密钥都用完了当月预算时，标准的聊天、嵌入和媒体路由会返回 HTTP `429`，并带有一个指向下一个 UTC 月份的 `Retry-After` 头。兼容 OpenAI 的端点还会返回 `error.code: "quota_exceeded"`；其他协议适配器保留各自原生的错误格式。Fusion 的子调用遵守这些上限，但保留 Fusion 的汇总错误格式。如果另一把密钥还有余量，正常的回退可以使用它。

任一上限的用量越过 80%、以及再越过 100% 时，会记录一条软性预算提醒：仪表盘的日志页（和提供方日志是同一个查看器）里出现一条结构化的 `key_budget_threshold` 事件，写明密钥、上限类型、用量和重置时间。每个阈值对每把密钥每个 UTC 月只触发一次，所以一把密钥不会刷屏。这与 LiteLLM 的预算提醒和 OpenRouter 按密钥的消费上限提醒一致：警告在请求仍然通畅时就到达，早于硬性的 `429`。设置 `BUDGET_ALERT_WEBHOOK_URL` 后，每条提醒还会以 JSON（`type: freellmapi.key_budget_threshold`）POST 到一个 webhook，例如 Slack 或 Discord 的工作流。

嵌入还会转达上游提供方自己的退避要求。返回 `429` 的提供方只是被跳过，换成同一系列中的下一家；只有当系列中的每一家都被限流、且每一家都给出了 `Retry-After` 时，网关的 `429` 才会带上一个：取其中最早的那个，以整秒计（上限 24 小时）。如果链中还遇到过非限流的失败，就不带 `Retry-After`，因为等待并不能保证成功。此时状态码为 `502`；如果最后一次失败是限流，则为 `429`。
