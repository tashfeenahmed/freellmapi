[English](../../en/env/03-outbound-proxies.md) · **简体中文**

# 出站代理

FreeLLMAPI 如何把发往提供方的流量经由代理转发、多个变量同时设置时谁说了算，以及随之而来的 Docker 网络坑点。

来源：[`.env.example`](../../../.env.example)（代理配置块）、[`docker-compose.yml`](../../../docker-compose.yml)、[docs/zh-cn/install/01-install.md](../install/01-install.md) 中的容器网络说明，以及 [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md) / [`../proxy/OVERVIEW.md`](../proxy/OVERVIEW.md) 中的代理传输说明（`server/src/lib/proxy.ts`；`TRUST_PROXY` 见 `server/src/lib/config.ts:117-135`）。

- [代理链优先级](#代理链优先级)
- [Fetch Relay 传输](#fetch-relay-传输摘要)
- [协议支持](#协议支持)
- [`NO_PROXY` 直连豁免](#no_proxy-直连豁免)
- [Docker：`127.0.0.1` 指的是容器](#docker127001-指的是容器)
- [相关的入站限流旋钮](#相关的入站限流旋钮)

## 代理链优先级

发往提供方请求的出站代理通常在仪表盘里设置（密钥 → 出站代理）；环境变量是为无界面的安装准备的。解析集中在 `resolveProxySource()`（`server/src/lib/proxy.ts:144-180`）中完成——当多个来源同时存在时，解析顺序为：

```
PROXY_URL → dashboard setting (proxy_url) → ALL_PROXY → HTTPS_PROXY → HTTP_PROXY → detectSystemProxy() → direct
```

`PROXY_MODE`（`server/src/lib/proxy.ts:72` 的 `PROXY_MODES = ['forward','fetch-relay']`，`.env.example:96-101`）决定的是胜出的 URL「怎么用」，而不是它在链中的位置：`forward`（默认）是普通正向代理（HTTP/SOCKS，经由 undici 的 `ProxyAgent` / `SocksProxyAgent`）；`fetch-relay`（需主动开启）把同一个胜出的 URL 当作应用层中继端点，带上 `Fetch-Relay-Target` / `Fetch-Relay-Authorization` 头转发（`server/src/lib/proxy.ts:73-74,1068-1092`）。旧式的 `PROXY_URL` 或环境中的标准变量，只要没有显式的 `PROXY_MODE=fetch-relay`，就始终保持 `forward`，不管仪表盘里保存的是什么模式（`server/src/lib/proxy.ts:361,423-430`）。中继契约见 [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md)（由另一位作者维护；此链接假定该页面存在）。

`PROXY_URL` 始终最高；仪表盘设置胜过通用的环境变量；最后的回退是系统自动检测（提交 `86368ac`，关闭 #353/#1069）——读取操作系统范围的代理，这样应用无需重复一份系统配置即可工作。它不会按请求执行：只在启动时和 `PUT /api/settings/proxy` 时求值一次，`restoreProxySettings()` 时再求值一次。尽力而为且从不抛错——失败时直接落到直连。

在仪表盘中把提供方密钥指向新位置的更改（`PUT /api/settings/proxy` 中新的代理 URL 或新的代理模式，或 `PATCH /api/keys/:id` 中新的单个密钥 `proxyUrl`），需要在 `x-reauth-password` 请求头中再次提供仪表盘密码，与密钥导出和显示相同（`server/src/lib/reauth.ts`）。再次保存相同的值、清空 URL、开关和绕过列表不需要密码。仪表盘中的代理、Relay 和探测 URL 也遵循 `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS` 的地址规则（`server/src/lib/url-guard.ts` 中的 `assessProxyUrl`）；通过环境变量设置的代理不受检查。

标准变量的全小写拼写同样会被读取（`all_proxy`、`https_proxy`、`http_proxy`），经由 `readEnv()`（`server/src/lib/proxy.ts:130-132`）。

| 变量 | 在链中的角色 |
| --- | --- |
| `PROXY_URL` | FreeLLMAPI 显式的代理设置；最高优先级。通过 `readEnv('PROXY_URL')` 检查（大写或小写均可）。 |
| 仪表盘设置 | 密钥 → 出站代理（`getSetting('proxy_url')`）；胜过通用的环境变量——在界面里特意填写的代理，不能被为 curl/git 导出的全机 `ALL_PROXY` 悄悄覆盖。 |
| `ALL_PROXY` | 标准的兜底代理变量。 |
| `HTTPS_PROXY` / `HTTP_PROXY` | 常规的按协议变量，在显式环境变量中优先级最低。 |
| `detectSystemProxy()` 系统回退 | 仅作最后手段（`server/src/lib/proxy.ts`，`detectSystemProxy` / `parseScutilProxy` / `parseRegProxy` / `parseGsettingsProxy`）：macOS 用 `scutil --proxy`（`HTTPEnable`/`HTTPProxy`/`HTTPPort` 或 `SOCKSEnable`/`SOCKSProxy`/`SOCKSPort`），Windows 读注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`（`ProxyEnable` + `ProxyServer`，优先取 `http=` 条目），Linux GNOME 用 `gsettings`（`org.gnome.system.proxy` 的 `mode == 'manual'`，加上 `org.gnome.system.proxy.http` 的 host/port）。`execFileSync` 超时 2 秒，从不抛错，失败 → 直连。来源标签为 `system(macOS)` / `system(Windows)` / `system(GNOME)`。 |

## Fetch Relay 传输（摘要）

完整的应用层 Fetch Relay 传输（`PROXY_MODE=fetch-relay`，`PROXY_URL` 作为中继 URL，`FETCH_RELAY_TOKEN` 作为 bearer 凭据）见 [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md)。正向代理（`PROXY_MODE=forward`，默认）是下文记述的传统 `http`/`https`/`socks` CONNECT/SOCKS 路径；中继需主动开启，使用 `Fetch-Relay-Target`/`Fetch-Relay-Authorization` 逐跳头、令牌静态加密（`encodeFetchRelayToken` → `encrypt()` 生成的 JSON 信封）、`FETCH_RELAY_TOKEN` 环境变量优先于数据库（`readEnv('FETCH_RELAY_TOKEN') || dbValue`）、`isLoopbackRelayHostname` 环回防护，以及 `examples/fetch-relay-worker/` 中的 Cloudflare Worker 参考实现。`PROXY_MODE` 和 `FETCH_RELAY_TOKEN` 在代理域和 [01-variables.md](01-variables.md#出站代理) 中有详细说明——本页只保留正向代理链、协议支持、按密钥的覆盖、`NO_PROXY`、环回防护和 Docker 坑点。

## 按密钥的代理覆盖

`#590`——每个 API 密钥都可以经由自己的出口 IP 转发（规避地域封禁 / 风控）。覆盖随请求作用域的 `AsyncLocalStorage` 生效（`perKeyProxyStore`，`withKeyProxy(proxyUrl, fn)` `server/src/lib/proxy.ts:15-20`，`dispatchFetch` `996-1027`）：

- `resolvePerKeyDispatcher()` 维护一个有界的 LRU 映射（`PER_KEY_CACHE_MAX = 32`，逐出最旧的条目；构建失败会短暂缓存，`PER_KEY_FAILURE_TTL_MS = 30s`），以该密钥的代理 URL 为键——与全局分发器（TTL 30 秒）不同，按密钥的条目不会过期失效，因为 URL 本身就是键。
- 按密钥的覆盖说明的是用「哪个」代理，而不是请求「必须」走代理——同样的绕过规则依然适用：全局 `proxy_enabled == false`、按平台的 `proxy_bypass` 列表、`NO_PROXY`，以及本地/局域网目的地仍然直连。按密钥的分发器构建失败时，回落到全局代理或直连。
- 在仪表盘/API 中按密钥配置（密钥行上的 `proxy_url`）；同样支持 `http`/`https`/`socks*` 协议，同样做脱敏处理。

## 协议支持

接受的协议：`http`、`https`、`socks4`、`socks4a`、`socks5`、`socks5h`。

带 `h`/`a` 的变体（`socks5h`、`socks4a`）在代理端而非本地解析 DNS，这正是 DNS 污染网络下想要的。示例：

```env
PROXY_URL=socks5h://127.0.0.1:1080
```

> **Fetch-Relay 说明：** 当 `PROXY_MODE=fetch-relay`（`server/src/lib/proxy.ts:72` 的 `PROXY_MODES`）时，胜出的 URL 被当作应用层中继端点，必须是 `http`/`https`——若是 SOCKS（或其他非 HTTP）URL，`enforceRelayUrlPolicy()` 会在启动时记录警告并回退为 `forward`（`server/src/lib/proxy.ts:388-399`）；纯 `http` 只允许用于环回中继（`isLoopbackRelayHostname`——`localhost`、`127.0.0.1`、`::1`/`[::1]`、`127.*`，`fetchRelayUrlError()` `server/src/lib/proxy.ts:91-101`）。令牌的静态加密与环境变量优先级（`FETCH_RELAY_TOKEN` → `readEnv('FETCH_RELAY_TOKEN') || dbValue`，`encodeFetchRelayToken`/`decodeFetchRelayToken` `441-466`）详见 [01-variables.md](01-variables.md#出站代理) 和 [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md)。

## `NO_PROXY` 直连豁免

`NO_PROXY` 列出必须直连的主机，绕开上面胜出的那个代理（`parseNoProxy` / `noProxyMatches` `server/src/lib/proxy.ts:273-300`）：

```env
NO_PROXY=localhost,127.0.0.1,.internal.corp
```

- 条目之间用逗号分隔，会去掉首尾空白、转为小写，`*.` 前缀会被简化为 `.`。
- 裸域名同时涵盖其子域名（`example.com` 匹配 `api.example.com`）；以 `.` 开头的条目显式匹配该后缀。
- `host:port` 条目只匹配该端口（比较的是不带端口的 `host`）。
- 匹配时忽略末尾的点（FQDN 形式）和 IPv6 的方括号。
- 特殊值 `*` 彻底禁用代理（匹配任何主机）。

在 `applyProxyUrl()` 中从 `readEnv('NO_PROXY')` 解析一次（`server/src/lib/proxy.ts:362`）。

## 环回与局域网防护

`shouldBypassProxy(url, platform)`（`server/src/lib/proxy.ts:521-534`）在以下任一条件成立时返回直连：

- 代理被全局禁用（`applyProxyEnabled(false)` / `_proxyEnabled`）；
- `platform` 在 `proxy_bypass` 列表中（`applyProxyBypass`）；
- `NO_PROXY` 匹配上游主机名；
- 上游主机名是环回或私有/局域网地址，且未设置 `FREEAPI_PROXY_LOCAL_DESTINATIONS`（`server/src/lib/proxy.ts:363,533`，`server/src/lib/url-guard.ts` 中的 `isLoopbackOrPrivateHostname`）。

默认情况下，**本地和局域网目的地总是绕过代理**——远程代理没有路由能回到 `localhost`/`127.0.0.0/8`/`::1`/`0.0.0.0` 或 RFC1918/ULA/CGNAT 地址；而且 IP 字面量在线路上必须以 SOCKS ATYP `0x01` 发送，不管 `socks5h` 承诺了什么，于是 Tor 会记录「giving Tor only an IP address」并可能拒绝。对本地的 Ollama / llama.cpp / LM Studio 来说，这是正确的默认值。

只有当代理一个本地地址「正是」目的时，才设置 `FREEAPI_PROXY_LOCAL_DESTINATIONS=true`（不区分大小写地检查 `1|true|yes`）——例如 `ssh -D` 动态隧道，经由 SOCKS 的 `http://127.0.0.1:11434` 应当在远端解析。

### Fetch-Relay 环回主机名

Fetch Relay 在转发的请求里同时携带提供方 API 密钥「和」中继令牌，所以到中继的那一跳必须加密。`fetchRelayUrlError()`（`server/src/lib/proxy.ts:91-101`）只对环回的中继主机名允许 `http`：

```ts
isLoopbackRelayHostname(hostname): localhost, 127.0.0.1, ::1, [::1], 127.*  // server/src/lib/proxy.ts:78-86
```

否则仪表盘要求使用 `https`。通过环境变量设置的明文远程中继仍会使用，但启动时会记录 `Fetch Relay URL must use https, or http only for a loopback relay.`。设置校验器也共用同一道防护，因此仪表盘和无界面安装的判定一致。

> **提示——入站代理与出站代理。**
> 上面的出站链（`PROXY_URL`、仪表盘、`ALL_PROXY`、… `detectSystemProxy()`、按密钥代理、`NO_PROXY`、环回防护）管的是 **FreeLLMAPI → 提供方** 的流量。`TRUST_PROXY` 管的是相反方向——**客户端 → FreeLLMAPI**——它告诉 Express 是否信任反向代理（Caddy/nginx/Traefik）传来的 `X-Forwarded-For` / `X-Forwarded-Proto`。两者是相互独立的旋钮，设置其中一个并不意味着另一个。对比 `server/src/lib/config.ts:117-135` 的 `parseTrustProxy()` 与 `server/src/lib/proxy.ts` 中的出站链。

完整的传输范围另见 [`../proxy/OVERVIEW.md`](../proxy/OVERVIEW.md)。

## Docker：`127.0.0.1` 指的是容器

在容器内部，`127.0.0.1` 是容器自己——不是你的机器（#733）。如果你的代理客户端跑在宿主机上（Clash、v2rayN、sing-box 或公司代理），需要两处调整：

1. 让 FreeLLMAPI 指向宿主机的地址而不是环回地址：

   ```env
   PROXY_URL=socks5h://host.docker.internal:7890
   ```

2. 确保代理监听的不只是环回地址（在 Clash 里是 `allow-lan: true`）。

随附的 `docker-compose.yml` 通过一条 `extra_hosts` 条目把 `host.docker.internal` 映射到宿主机网关，所以在原生 Linux Docker 上同样可用，并不限于已经内置这个名字的 Docker Desktop：

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

另一种与此无关、却同样会让容器失联而宿主机安然无恙的情况：在纯 IPv6 的宿主机上，默认桥接网络只有 IPv4，于是容器什么都够不着——DNS 也一样。在 `/etc/docker/daemon.json` 里启用 IPv6（`"ipv6": true`、`"ip6tables": true`，以及一段 `"fixed-cidr-v6"` 网段）并重启 Docker。

想分辨自己撞上的是哪种情况，直接问容器本身：

```bash
docker compose exec freellmapi node -e "fetch('https://generativelanguage.googleapis.com/').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"
```

## `TRUST_PROXY`：入站与出站

> **入站与出站——方向不同。**
> 出站（`PROXY_URL`、仪表盘、`ALL_PROXY`、`HTTPS_PROXY`、`HTTP_PROXY`、`detectSystemProxy()`、按密钥代理、`NO_PROXY`、环回防护）控制 **FreeLLMAPI → 提供方** 的出口流量。`TRUST_PROXY` 控制 **客户端 → FreeLLMAPI** 的入口流量：Express 是否信任反向代理传来的 `X-Forwarded-For` / `X-Forwarded-Proto`，从而让分析和按 IP 的限流器看到真实客户端。其中一个并不意味着另一个。
>
> | 出站 | `PROXY_URL` / `ALL_PROXY` / `detectSystemProxy()` 等 | `server/src/lib/proxy.ts` | 发往提供方的流量 |
> | 入站 | `TRUST_PROXY`（`false\|true\|<hops>\|addr/CIDR`，`.env.example:446-455`） | `server/src/lib/config.ts:117-135` `parseTrustProxy()` → Express `trust proxy` | 供 `REQUEST_ANALYTICS_LOG_CLIENT` + `PROXY_RATE_LIMIT_RPM` / `ADMIN_RATE_LIMIT_RPM` 使用的客户端 IP |

`TRUST_PROXY`（`server/src/lib/config.ts:117-135`，`.env.example:446-455`）在 `server/src/app.ts` 中传给 Express 的 `trust proxy`：

| `TRUST_PROXY` 取值 | `trustProxy` | 效果 |
| --- | --- | --- |
| 未设置 / 空 / `false` / `no` / `0` | `false` | **不信任**转发头——忽略 `X-Forwarded-For`，直连的调用者无法伪造 `clientIp`；分析和限流器按套接字对端计数。**默认值，没有反向代理时是安全的。** |
| `true` / `yes` | `true` | 信任每一跳——只在完全可信的网络上使用。 |
| 非负整数，例如 `1` | `1`（数字） | 从套接字对端起信任这么多跳——前面只有一个代理时的 Express 惯用法 `trust proxy: 1`。`0` → `false`。 |
| 逗号分隔的地址/CIDR，例如 `100.64.0.0/10,192.168.1.10` | `string[]` | 只信任这些代理地址/CIDR。 |

开启信任后，`client-context`（`server/src/lib/client-context.ts`）和限流器读取 `X-Forwarded-For` 中最左边的那个不受信任条目，因此 Caddy/nginx/Traefik 不会被当成客户端。不信任时，无论 `X-Forwarded-For` 是什么，套接字对端就是客户端——这是直连安装的安全默认值。提交 `46ea0de`（#1041，关闭 #1024）。另见 [`../proxy/OVERVIEW.md`](../proxy/OVERVIEW.md) 和 [01-variables.md](01-variables.md#限流)。

## 相关的入站限流旋钮

虽然都带「proxy」这个名字，下面这两个变量限的是「进入」FreeLLMAPI 自身的流量，而不是发往提供方的出站调用。设置了 `TRUST_PROXY` 时，它们按**真实客户端 IP** 计数，否则按套接字对端计数：

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PROXY_RATE_LIMIT_RPM` | `120` | 每个客户端 IP 每分钟可发送的 `/v1` 代理请求上限。`0` 关闭。 |
| `ADMIN_RATE_LIMIT_RPM` | `600` | 每个客户端 IP 每分钟可发送的 `/api` 仪表盘请求上限——一道防洪水闸；登录有自己的按邮箱锁定机制，密钥导出有自己每分钟 10 次的上限，密钥显示有自己每分钟 60 次的上限。`0` 关闭。 |

完整描述见 [01-variables.md](01-variables.md#限流)。
