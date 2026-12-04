[English](../../en/providers/freetts.md) · **简体中文**

# FreeTTS：本地个人文本转语音

在密钥页添加您自己在 [FreeTTS API Keys](https://freetts.org/dashboard?section=api-keys) 创建的密钥，或从本地环境变量文件导入 `FREETTS_API_KEY`。密钥保存在您本地的加密数据库中。FreeLLMAPI 不附带任何共享或托管的 FreeTTS 凭据。

经过签名的目录下发一个音频条目 `neural-tts`；这是 FreeLLMAPI 的逻辑引擎 ID，不是 FreeTTS 原生的模型选择参数。FreeTTS 通过其 `voice` 参数选择神经音色。各个音色并不是单独的目录模型。现有的「Premium 立即获得 / Free 30 天后获得」目录规则保持不变；导入密钥绝不会提前预置条目。

调用本地的 `/v1/audio/speech` 端点，传入 `model: "neural-tts"`、纯文本 `input`、`response_format: "mp3"`，以及可选的原生音色，例如 `en-US-JennyNeural` 或 `en-GB-SoniaNeural`。默认值以及 `alloy` 这样的通用 OpenAI 音色名会选用 Jenny。适配器只请求 MP3，保留 FreeTTS 的语音水印，并拒绝被替换或格式异常的音频。当前保守的提供方单次请求上限为 1,000 个字符；文档中更高且互相矛盾的数字不会被默认采用。

FreeTTS 宣称每月可续期的免费字符额度，无需信用卡。2026 年 11 月 11 日两次经过鉴权的生成响应都报告了 15,000 字符的账户上限；API FAQ 又写着每月 5,000，因此请查看您自己的账户，不要把它们当作两份独立的额度。所有音色以及网页/API 用量共享这份额度。添加更多密钥或换用其他音色不会让它翻倍。

**Free 仅限个人/非商业用途，且带水印。** 请用您自己的密钥处理您自己获准的本地工作负载。在本地运行并不能豁免提供方的条款：不要把这个账户转售或代理给不相关的用户，不要去除水印，也不要把它当作不受限制的商用 TTS。请审阅 [价格](https://freetts.org/pricing)、[API 文档](https://freetts.org/developers) 和 [条款](https://freetts.org/terms)。

没有文档记载的、不产生生成的鉴权密钥检查。新密钥在第一次语音请求成功之前状态未知；公开的音色列表不能证明密钥可用。适配器通过原生 TTS API 创建文件，并只从 FreeTTS 固定的 HTTPS 下载路径获取它。它绝不会带着您的凭据去访问响应中给出的 URL 或跟随重定向。不声称支持聊天、转录、图像或视频。
