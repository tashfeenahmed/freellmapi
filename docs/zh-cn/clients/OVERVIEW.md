[English](../../en/clients/OVERVIEW.md) · **简体中文**

# 客户端域 —— 概览与文件索引

## 范围

本域涵盖把编程智能体、CLI 工具和 OpenAI 兼容客户端连接到 FreeLLMAPI 的全部集成指南，内容包括：自动配置生成器、手工配置配方、供无法设置请求头的客户端使用的 URL 令牌、Ollama 模拟接口、MCP 服务接口，以及对话中途切换模型时使用的 Context Handoff（上下文交接）功能。

## 文件索引

| 文件 | 范围 |
|------|-------|
| [`02-supported-agents.md`](02-supported-agents.md) | 所有支持的智能体一览：图标、一行配置命令和各自的 base URL。 |
| [`01-agent-clients.md`](01-agent-clients.md) | 编程智能体生成器（`setup-claude`、`setup-codex`、`setup-dsh` 等）、手工 base URL、Ollama 客户端、无头 URL 令牌、MCP 服务、VS Code 补全与 Context Handoff 的完整参考。 |
| [`CHANGELOG.md`](CHANGELOG.md) | 本域文档修订历史 |

## 相关

- [../api/](../api/) —— OpenAI 兼容的 `/v1` 与 Anthropic Messages API 参考。
- [../compression/](../compression/) —— 智能体自动受益的提示词压缩。
- [../../en/clients/](../../en/clients/) —— 英文原文。

## 导航

- ← [文档根目录](../README.md)
