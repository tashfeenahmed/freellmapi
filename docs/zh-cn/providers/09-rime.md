[English](../../en/providers/09-rime.md) · **简体中文**

# Rime 语音

在密钥页添加来自 [app.rime.ai](https://app.rime.ai) 的 Rime API 密钥，或导入 `RIME_API_KEY=...`。不需要项目 ID。在一次真实请求成功之前，密钥校验状态保持未知：公开的音色列表无法校验密钥，健康检查也不会消耗您的语音额度。

Rime Free 每月包含 **$50 的共享用量**，无需信用卡。这不是每个模型各 $50。见 [当前价格](https://www.rime.ai/pricing)。

模型经由签名目录下发：Premium 获得实时更新；Free 在现有的 30 天观察期之后获得每一条新行。添加密钥不会预置模型，也不会绕过这条规则。Rime 不能用于聊天或嵌入。

## 文本转语音

`POST /v1/audio/speech`：选择 `coda` 或 `mistv3`，或使用常规的音频路由。经过测试的适配器返回 **WAV**（`response_format: "wav"`），采样率 24 kHz，每次请求最多 1,000 个字符。标准 OpenAI 音色名在 Coda 下映射为 `celeste`，在 Mist v3 下映射为 `cove`。原生音色 ID 原样转发；适配器目前选择英语。不支持的格式会明确报错。

## 转录

`POST /v1/audio/transcriptions`：选择 `rime-stt`（我们的目录 slug；原生 API 没有模型选择参数）、`auto`，或用 `whisper-1` 走常规的 STT 故障转移。上传 **16 位 PCM WAV**，单声道或立体声，8–48 kHz。适配器会混缩并重采样为原生的 16 kHz 单声道，不需要 ffmpeg。压缩的 MP3、AAC、浮点 WAV 和裸 PCM 上传会在发送音频之前被拒绝。

语言：`en`（默认）和 `es`。JSON、text 和 verbose JSON 使用现有的路由格式化器。不支持原生字幕时间戳、prompt 和非零 temperature。必须收到最终的 `done`；部分文本绝不会被当作成功的转录结果返回。原生限制为解码后音频 16 MiB、会话 120 秒；本适配器把会话限制在 115 秒以内。

鉴权信息只经 TLS 发往固定的 Rime 主机。支持 HTTP CONNECT 代理；对于 STT，已配置的 SOCKS 代理或 Fetch Relay 会被明确拒绝，而不是被绕过。TTS 使用普通的出站 fetch 传输。Prism 实时语音到语音不属于本适配器。
