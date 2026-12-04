[English](../../en/logs/01-server-logs-viewer.md) · **简体中文**

# 服务器日志查看器

仪表盘内置实时 **服务器日志** 查看器（从分析导航菜单进入），它把服务器打印到 stdout 的同那些诊断行——路由决策、提供方健康检查、密钥冷却、额度耗尽、压缩保真度闸门、以及任何 `warn`/`error` 级别事件——呈现在面前，无需 SSH 或容器日志访问。

> **实现内部细节：** 采集路径、结构化 `providerLog` 元数据、启动预加载、`server_logs` / `requests` / `request_attempts` 的 schema，以及桌面端文件日志（`freeapi.log`），见[可观测性深度剖析](../architecture/06-observability.md)。本指南讲的是面向运维的仪表盘、轮询 API 和客户端实现。

---

## 双层存储

日志存储在两个层级使用**同一 id 空间**：

| 层级 | 容量 | 级别 | 持久化 | 用途 |
| --- | --- | --- | --- | --- |
| **环形缓冲区** | 1,000 条（最新） | `trace`、`debug`、`info`、`warn`、`error` | 仅内存 | 轮询仪表盘的实时尾部；经得起过滤器变更，经不住重启。 |
| **`server_logs` 表** | 可配置（`SERVER_LOGS_MAX_ROWS`，默认 50,000） | 仅 `warn`、`error` | SQLite（重启保留） | 对最重要的警告/错误的持久历史。 |

- **Id 由存储分配**，不是 SQLite。启动时计数器从 `MAX(id)` 种子，所以 id 跨重启单调递增。拿着 `sinceId` 游标的仪表盘标签页永远不会见到它倒退。
- 启动时存储**预加载至多 200 条最近持久化行**（最新优先）进环形缓冲，这样仪表盘显示的是重启前的警告，而不是空面板。
- 采集发生在**脱敏包装器内部**（`lib/log-redaction.ts`）。进程里只有一个 console 补丁；它先脱敏，然后存储只看到已脱敏的形式。机密永不进入环形缓冲或数据库。
- 匹配 `GET|HEAD /api/(logs|ping)` 的行在入口处被过滤掉，防止自喂缓冲（轮询端点原本会成为日志里最吵的东西）。

---

## API 契约

所有端点挂在 `/api/logs` 下，受仪表盘会话门控保护（统一 `/v1` 密钥打开推理面，**绝不**打开这个——这些行会泄露提供方、模型、密钥 id、失败原因）。

### `GET /api/logs` —— 轮询端点

面向每隔几秒轮询一次的仪表盘的基于游标分页。

| 查询参数 | 类型 | 说明 |
| --- | --- | --- |
| `sinceId` | `integer`（可选） | 返回比这个 id **更新**的条目。省略则取最新 `limit` 条（默认 200）。返回的 `nextId` 游标是存储的最高 id，**不是**返回的最高 id——所以匹配全被过滤掉的一次轮询仍能推进游标，而不是永远重扫同一段尾部。 |
| `levels` | `csv`（可选） | 逗号分隔的级别过滤：`trace,debug,info,warn,error`。未知级别返回 `400`。 |
| `q` | `string`（可选） | 跨 `message`、`provider`、`source`、`event` 的大小写不敏感文本搜索。 |
| `provider` | `string`（可选） | 精确提供方名过滤（如 `openai`、`anthropic`）。 |
| `event` | `string`（可选） | 精确结构化事件名过滤（如 `key_invalid`、`key_budget_threshold`），可与 `provider` 组合。 |
| `limit` | `integer`（可选） | 钳制在 `[1, 500]`，默认 `200`。 |

**响应：**

```json
{
  "entries": [
    {
      "id": 12345,
      "ts": "2026-08-23T14:32:11.123Z",
      "level": "warn",
      "source": "CooldownProbe",
      "provider": "openai",
      "model": "gpt-4o",
      "event": "cooldown_triggered",
      "requestId": "req_abc123",
      "message": "[CooldownProbe] openai:gpt-4o key #3 entered 45s cooldown (rate limit)"
    }
  ],
  "nextId": 12345,
  "counts": { "debug": 12, "info": 145, "warn": 8, "error": 2 }
}
```

- `trace` 在计数里并入 `debug`（仪表盘显示四个徽章）。
- `entries` 数组在返回页内是 **最旧 → 最新**。
- 已追上来的调用者（`sinceId >= lastId`）只需一次整数比较就拿到 `entries: []`。

### `POST /api/logs/clear` —— 清空两层

清空环形缓冲区**并**截断 `server_logs` 表。id 计数器**不重置**——不然拿着游标的仪表盘标签页会收到它已经见过的 id。

```json
{ "ok": true }
```

---

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SERVER_LOGS_RETENTION_DAYS` | `7` | 超过这么多天的行会在下一次清理时删除。`0` 关闭按天数的限制。 |
| `SERVER_LOGS_MAX_ROWS` | `50000` | `server_logs` 表的行数上限。超限时最旧的行在下一次清理时删除，而不是在插入时删除。`0` 关闭行数上限。 |

清理（`server/src/services/request-retention.ts` 中的 `pruneServerLogs`）在一条请求写入请求分析之后运行（`server/src/lib/request-log.ts`），也由一个 5 分钟的定时任务（`startRetentionSweep`）运行，最多每 60 秒一次。收不到请求的服务器也会清理 `server_logs`。作为防止日志风暴的保护，每秒最多写入 50 条 warn/error 行。两个值在每次清理时从环境变量读取；修改 `.env` 后需重启才生效。

---

## 脱敏集成

存储是 `lib/log-redaction.ts` **内部的一个抽头**，不是第二层 console 包装器。流向：

1. 应用代码调用 `console.log` / `providerLog()` / 等。
2. 脱敏包装器拦截，擦除机密（API 密钥、Bearer 令牌、URL 令牌等），把干净行发给**原始** stdout。
3. 包装器**然后**调用 `recordConsoleLine()` / 存储收到已脱敏文本。
4. `providerLog()`（用于结构化运维事件）在记录前自己脱敏消息，再镜像给包装过的 console——二次通过也是幂等的。

结果：**机密永不进入环形缓冲区或数据库**，运维看到的仪表盘行跟终端里看到的完全一样。

---

## 客户端实现注记 (`client/src/pages/LogsPage.tsx`)

- **轮询间隔：** 3 秒（`LOG_POLL_MS`），标签页后台时暂停（`refetchIntervalInBackground: false`）。
- **过滤器变更**（级别复选框、提供方下拉、搜索框）重置流：缓冲清空、游标置空、新查询键 → 全新的最新 200 页。
- **搜索防抖：** 300 ms（`SEARCH_DEBOUNCE_MS`）。
- **跟随尾部：** 只有用户停在底部（40 px 内）时才自动滚动。向上滚动即分离；分离期间有新行到来会出现「跳到最新」药丸。
- **条目缓冲：** 组件状态里封顶 2,000 条（`LOG_BUFFER_LIMIT`）；新页到来时最旧逐出。
- **可展开行：** 超过 400 字符（`LOG_MESSAGE_CLAMP`）的消息被钳制并带「展开/收起」切换。
- **级别徽章：** 按严重度着色（error=红、warn=橙、info=蓝、debug=淡）并带来自 `counts` 载荷的实时计数。
- **提供方下拉：** 从当前流里见过的条目的 `provider` 字段动态填充。
- **事件下拉：** 与提供方下拉相同的「边流边累积」约定，由 `event` 字段构建。这是查看结构化运维事件（预算阈值、密钥失效、冷却恢复）的快捷方式，不用在自由文本框里输入精确的字符串。
- **清空按钮：** 确认动作，调 `POST /api/logs/clear`，然后失效查询缓存并重置本地状态。

---

## 导航

日志页从 **分析** 导航菜单链接过来
（`client/src/App.tsx` 中的 `analyticsItems`）。它和分析图表并列，作为诊断伴侣：图表显示*发生了什么*（请求量、延迟、错误）；日志显示*为什么*。