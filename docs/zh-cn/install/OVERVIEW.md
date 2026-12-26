[English](../../en/install/OVERVIEW.md) · **简体中文**

# 安装指南总览

## 范围

本域涵盖 FreeLLMAPI 的全部安装路径：标准路径与特定平台的路径。

先看[安装与部署](01-install.md)了解标准路径：一行命令的 Docker 快速开始、Docker Compose、本地开发、声明式启动配置、Docker 镜像以及桌面应用。下面的指南面向不常见的平台或设备形态。

## 指南

| 文件 | 说明 |
| --- | --- |
| [01-install.md](01-install.md) | 安装与部署：一行命令快速开始、Docker Compose、本地开发、声明式启动配置、Docker 镜像、桌面应用，以及数据存放位置。 |
| [02-android-termux.md](02-android-termux.md) | 实验性的 Android（Termux）安装：在设备本地运行，使用 Node 内置的 SQLite 驱动而非 `better-sqlite3`（无需 NDK 工具链）。涵盖要求（Android 7+、Node 22.13+）、安装与局域网访问、用唤醒锁保持进程运行、故障排查与更新。 |
| [03-oidc-sso.md](03-oidc-sso.md) | 可选的控制台 OpenID Connect (OIDC) 单点登录（Authorization Code + PKCE S256）：环境变量、声明式配置、默认拒绝访问控制、敏感操作重新验证，以及 Authentik、Authelia、Pocket ID 与 Keycloak 配置示例。 |
| [04-windows-warnings.md](04-windows-warnings.md) | Windows 安全警告与下载校验：解释 SmartScreen、智能应用控制与 Defender `Wacatac.B!ml` 告警的含义、如何校验 SHA-256 哈希，以及替代安装方式。 |
