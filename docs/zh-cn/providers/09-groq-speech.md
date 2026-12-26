[English](../../en/providers/09-groq-speech.md) · **简体中文**

# Groq Orpheus 语音

在密钥页使用现有的 Groq API 密钥即可。经过签名的目录把 `canopylabs/orpheus-v1-english` 和 `canopylabs/orpheus-arabic-saudi` 作为音频模型下发，而不是聊天模型。不存在随应用附带的预置模型，也不会因添加密钥而触发模型发现，从而绕过现有的「Premium 立即获得 / Free 30 天后获得」目录规则。

调用 `POST /v1/audio/speech`，指定上述任一模型，或使用常规的音频路由。适配器返回经过校验的 PCM16 WAV 字节（`response_format: "wav"`）。Groq 目前每次请求最多接受 200 个字符。其他格式会被明确拒绝，而不是返回一个标错格式的文件。

省略 `voice`，或使用 `alloy` 这样的标准 OpenAI 音色名时，英语选用 `troy`，沙特阿拉伯语选用 `fahad`。各模型也支持对应的原生音色；见 [Groq 当前的音色列表](https://console.groq.com/docs/text-to-speech/orpheus)。

Groq 可续期的免费额度是共享的、由提供方设定且按天计算，并不是按模型每月发放的额度。您的组织管理员必须先在 Groq 控制台中接受每个模型的条款。要求接受条款的响应仍作为上游错误返回；适配器绝不会代您接受条款。HTTP 失败保留其状态码和 Retry-After 退避，格式异常的成功响应会经由现有的媒体路由器故障转移。

参见 [Groq 语音文档](https://console.groq.com/docs/text-to-speech) 和 [免费计划限流](https://console.groq.com/docs/rate-limits)。
