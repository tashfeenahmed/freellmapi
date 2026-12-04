[English](../../en/providers/voice-gateways.md) · **简体中文**

# Typecast、Cartesia 和 SilvR AI

这些提供方使用您自己的凭据，与其他 API 密钥一样保存在本地。它们经过测试的模型条目来自经过签名的托管目录，而不是随应用附带的预置或模型列表发现。现有的「Premium 立即获得 / Free 30 天后获得」目录政策保持不变。

| 提供方 | 共享的可续期 Free 额度 | 适配器 |
| --- | --- | --- |
| Typecast | 每月 15,000 点；输出仅限非商业用途，需要署名 | 原生 SSFM 3.1/3.0/2.1 语音 |
| Cartesia | TTS/STT 合计每月 20,000 点；商用许可需要付费套餐 | 原生 Sonic 3.6/3.5/3 语音和 Ink Whisper 批量转录 |
| SilvR AI | 整个账户每天 $3.50，无需信用卡 | OpenAI 兼容聊天，带响应身份检查 |

额度按账户计算，不按模型或 API 密钥计算。添加多个音色不会带来额外额度。提供方条款对本地使用同样适用。

语音请使用 `POST /v1/audio/speech`，并设 `response_format: "wav"`。标准 OpenAI 音色名会映射到一个经过测试的原生音色；也可以直接传入 Typecast 原生音色 ID 或 Cartesia 音色 UUID。WAV 音频按 WAV 返回，绝不会被重新标成 MP3。Cartesia 语音默认使用英语。

Ink Whisper 使用 `POST /v1/audio/transcriptions`，传入文件并指定模型 `ink-whisper`。支持 JSON、text 和 verbose JSON；原生字幕格式、prompt、非零 temperature 以及仅限实时的 Ink-2 尚未实现。

新添加的密钥不会通过运行推理来校验。第一次真实请求确定密钥的健康状态。原生请求使用固定的 HTTPS 端点，拒绝重定向，限制响应大小，并为现有路由器保留额度和鉴权错误。语音提供方不能进入聊天路由池。

2026 年 11 月 14 日核实：

- [Typecast API 价格](https://typecast.ai/pricing/api/)
- [Typecast 原生 API](https://typecast.ai/docs/api-reference/text-to-speech/text-to-speech)
- [Cartesia 价格](https://www.cartesia.ai/pricing)
- [Cartesia TTS](https://docs.cartesia.ai/api-reference/tts/bytes)
- [Cartesia 批量 STT](https://docs.cartesia.ai/api-reference/stt/transcribe)
- [SilvR 免费计划](https://silvrai.net/free)
