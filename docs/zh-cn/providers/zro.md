[English](../../en/providers/zro.md) · **简体中文**

# Zro（MoonMath.ai 出品）

在 **密钥 → Zro / MoonMath.ai** 下添加您自己的 API 密钥。密钥在 [Zro API keys](https://zro.moonmath.ai/api-keys) 创建。文件导入识别 `ZRO_API_KEY` 和 `MOONMATH_API_KEY`；不需要项目 ID 或第二个凭据。

OpenAI 兼容的 base URL 是 `https://zro.moonmath.ai/v1`。2026 年 11 月 12 日用 `deepseek-v4.1-flash` 线上测试了普通和流式聊天、函数/工具调用以及 JSON 输出。账户显示 Free 每日额度、无预付余额，以及全部四次测试请求。

[免费用量每天重置](https://zro.moonmath.ai/pricing)，而不是每月。具体的免费词元/请求数量没有公开说明；不要从账户级余额推断出按模型的额度。其他模型和用量包可能是付费的。即使在 Free 上，`usage.cost` 字段也可能表示名义上的计量用量，因此它并不能证明发生了现金扣款或存在单独的月度额度。

密钥校验使用需鉴权的 `GET /v1/models`（缺失和无效密钥都返回 401），不会生成词元。模型列表不会自动导入。只发布经过批准的托管目录行，保持 Premium 立即可用、Free 在现有 30 天门槛之后可用。没有任何模型由应用迁移预置。

适配器接受文档记载的 `zro/` 命名空间别名，拒绝不同或缺失的响应模型身份，并保留上游错误以便路由器正常故障转移。免费路由失败时，它不会切换到付费模型。

参考：[API 文档](https://zro.moonmath.ai/docs/api)。
