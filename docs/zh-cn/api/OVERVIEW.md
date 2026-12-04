[English](../../en/api/OVERVIEW.md) · **简体中文**

# API 域 —— 概览与文件索引

本域记录 FreeLLMAPI 的 OpenAI 兼容 HTTP 接口，以及 Anthropic/Gemini 兼容适配层。根目录的 [`README.md`](../README.md) 和 [`OVERVIEW.md`](../OVERVIEW.md) 把它索引为网关的对外契约。

## 文件索引

| 文件 | 范围 |
|------|-------|
| [`01-rest-api.md`](01-rest-api.md) | OpenAI 兼容端点（`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`、`/v1/models`、流式、工具调用、视觉、视频、Gemini grounding、响应头）、Anthropic Messages 接口（`/v1/messages`）、按额度池去重的免费档预算 API（`/api/free-tier`），以及备份 API（`/api/backups`）。 |
| [`02-idempotency.md`](02-idempotency.md) | 非流式 `POST /v1/chat/completions` 上的 `Idempotency-Key` —— `replay` / `409 conflict` / `miss` 三种状态、指纹构成（`model`+`messages`+`temperature`/`top_p`/`max_tokens`/`tools`/`tool_choice` 及其他生成参数）、SHA-256 键哈希、仅限非流式、在途请求不去重（95bc46f）、24 小时 `IDEMPOTENCY_TTL_MS` 窗口、`X-Routed-Via: idempotency`、curl 重试示例。来源：`server/src/services/idempotency.ts`、`proxy.ts:2488-2533`。 |
| [`CHANGELOG.md`](CHANGELOG.md) | 本域文档修订历史，最初取自与 API 相关的提交。 |

## 导航

- ← [文档根目录](../README.md)
- API 参考：[`01-rest-api.md`](01-rest-api.md) · [`02-idempotency.md`](02-idempotency.md)

## 相关

- [../clients/](../clients/) —— 使用本 API 的编程智能体接入方案。
- [../compression/](../compression/) —— 请求端压缩（`X-FreeLLM-Compress`），可在 API 响应上看到。
- [../architecture/](../architecture/) —— 这些端点背后的路由器、评分和流式内部实现。
