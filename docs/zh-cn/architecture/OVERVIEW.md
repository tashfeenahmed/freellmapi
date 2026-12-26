[English](../../en/architecture/OVERVIEW.md) · **简体中文**

# 架构域 —— 概览与文件索引

## 范围

本域收录 FreeLLMAPI 服务端架构的实现深度文档。每个文件展开一个子系统，给出源码指针、评分公式、状态机以及标注提交的历史。高层概述（系统是什么、请求如何流转、坦诚的局限以及提供方 ToS 审查）见高层索引 [00-high-level-index.md](00-high-level-index.md)。

## 文件索引

| 文件 | 范围 |
|------|-------|
| [`01-routing-and-bandit-scoring.md`](01-routing-and-bandit-scoring.md) | Thompson 采样老虎机路由器、可靠性后验、因子权重（可靠性/速度/智能/余量/限流）、可调余量阈值 (#989)、限流窗口余量因子 (#899)、高峰时段调整 (#909)、最少剩余密钥选择 (#930)、10% 探索底线、带模型级耗尽诊断的回退循环、缓存键 v4 |
| [`02-quota-and-cooldown-engine.md`](02-quota-and-cooldown-engine.md) | RPM/RPD/TPM/TPD 核算、并发租约、冷却阶梯（90s → 2m → 10m → 1h → 1d）、基于探测的提前恢复、从错误正文/头部退避 (#798)、提供方额度池化（openrouter::free、google::project）、5 秒窗口利用率快照 (#899) |
| [`03-streaming-pipeline.md`](03-streaming-pipeline.md) | 纯 SSE 流式（零 WebSocket）、OpenAI chat/completions、Anthropic Messages tool_use 块渲染、Gemini `/v1beta`、Responses API 适配、流中错误处理 |
| [`04-degraded-mode-and-failover.md`](04-degraded-mode-and-failover.md) | 降级模式状态机 (f412e97)、重试预算耗尽时的对冲/中止 (1d2226a)、X-Fallback-Detail 头 (8cb75ac)、裸 safe/unsafe 分类输出回退 (a961d93)、Idempotency-Key 重放交叉引用（`36b877d`/`95bc46f`，`X-Routed-Via: idempotency`） |
| [`05-catalog-sync.md`](05-catalog-sync.md) | 从 freellmapi.co 的实时签名目录同步、模型年龄闸（30 天）、付费/免费层、迁移播种 vs 托管目录 |
| [`06-observability.md`](06-observability.md) | 可观测性内部实现：服务器日志写入路径、结构化提供方日志、启动预加载、请求分析、日志脱敏、尝试追踪、健康/路由追踪头、桌面端 `freeapi.log` 文件日志器。面向运维的日志查看器与轮询 API 见 [logs/](../logs/01-server-logs-viewer.md)。 |
| [`CHANGELOG.md`](CHANGELOG.md) | 本域文档修订历史，从触及架构相关代码的提交播种而来 |

## 深度文档如何衔接

根目录的 [00-high-level-index.md](00-high-level-index.md) 仍是高层索引（两段式系统概述、请求流程图、局限与 ToS）。上面的文件是深度文档：路由核心先读 `01`（老虎机评分与路由）和 `02`（额度与冷却），然后是 `03`/`04`（流式与降级模式故障转移）、`05`（目录同步）和 `06`（可观测性内部实现）。面向运维的日志查看器与轮询 API 单独记录在 [`logs/`](../logs/01-server-logs-viewer.md)，并从 `06` 交叉链接。

## 导航

- ← [文档根目录](../README.md)
- ↑ [高层架构索引](00-high-level-index.md)