[English](../../en/install/04-windows-warnings.md) · **简体中文**

# Windows 安全警告与下载校验

[← 安装与部署](01-install.md) · [文档首页](../README.md)

在 Windows 上下载、安装或打开 FreeLLMAPI 时，系统可能会弹出警告或拦截文件。本页说明原因以及运行前校验下载文件的方法。

## 这些警告的含义

你可能会看到以下三种 Windows 提示之一：

1. **Microsoft Defender SmartScreen（"Windows 已保护你的电脑"）**：运行从 GitHub 下载的 `FreeLLMAPI-Setup-<version>.exe` 或 `FreeLLMAPI.exe` 时出现。
2. **智能应用控制（Smart App Control）**：在 Windows 11 上直接拦截未签名的 GitHub `.exe`，且不提供"仍要运行"按钮。
3. **Microsoft Defender 防病毒（`Trojan:Win32/Wacatac.B!ml`）**：隔离或删除安装包或 `FreeLLMAPI.exe`。

后缀 `!ml` 表示这是 Defender 机器学习模型的启发式告警，而不是匹配到已知恶意软件。这类模型经常误报新发布的、未签名的 Electron 应用。

### 为什么会出现

- GitHub 上的 Windows 安装包（`FreeLLMAPI-Setup-<version>.exe` 和 `FreeLLMAPI-<version>-win.zip`）目前尚未进行 Windows 代码签名。
- 每次发布都会生成新的文件哈希，Windows 会将每个新版本视为未知文件。
- **为什么 Microsoft Store 版本也可能触发 Defender**：Microsoft Store 会为外层的 `.msix` 包签名，因此可以通过智能应用控制，但不会为包内的 `FreeLLMAPI.exe` 单独添加 Authenticode 签名。Defender 扫描磁盘上的 `FreeLLMAPI.exe` 时，机器学习模型仍可能将其误报。

我们正在推进 GitHub Windows 版本的正式代码签名，目前无法承诺具体日期。在签名版本上线并在微软侧积累足够信誉之前，新版本仍可能出现这些提示。

## 第一步：校验 SHA-256 哈希

在放行警告或从隔离区恢复文件之前，请务必先校验文件哈希。

1. 在下载文件所在目录打开 **PowerShell**。
2. 计算文件的 SHA-256 哈希：

```powershell
Get-FileHash .\FreeLLMAPI-Setup-<version>.exe -Algorithm SHA256
```

3. 将输出与该版本的官方哈希比对（不区分大小写），可以从以下任一来源获取：
   - [GitHub Release 页面](https://github.com/tashfeenahmed/freellmapi/releases) 中的 **SHA-256 checksums** 小节。
   - Release 附件中的 `SHA256SUMS.txt`。
   - GitHub API 返回的 `digest` 字段：`https://api.github.com/repos/tashfeenahmed/freellmapi/releases/tags/v<version>`。

所有官方发布文件均由公开的 [`desktop-release.yml`](../../../.github/workflows/desktop-release.yml) GitHub Actions 工作流直接从对应标签源码构建。

**如果哈希不一致，请勿运行该文件。** 请删除它，并仅从官方 [GitHub Releases](https://github.com/tashfeenahmed/freellmapi/releases) 或 [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F) 重新下载。

## 第二步：运行或恢复应用（仅在哈希一致后操作）

- **SmartScreen 提示**：点击 **更多信息**，再点击 **仍要运行**。
- **智能应用控制拦截**：请通过 [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F) 安装，或使用 [Docker Compose](01-install.md#docker-compose) 运行。
- **Defender 隔离了文件（`Wacatac.B!ml`）**：
  1. 打开 **Windows 安全中心**，依次进入 **病毒和威胁防护** 和 **保护历史记录**。
  2. 选中被隔离的 FreeLLMAPI 条目，点击 **操作** 并选择 **还原**。
  3. 如果同一文件再次出现 **发现威胁** 条目，选中它并选择 **在设备上允许**。

## 在 Windows 上运行 FreeLLMAPI 的其他方式

如果你不希望放行任何 Windows 安全提示，还有两种选择：

- **使用 Docker 运行**：参考 [Docker Compose](01-install.md#docker-compose) 指南（无需运行桌面 `.exe`）。
- **从源码自行构建**：按照 [`desktop/README.md`](../../../desktop/README.md) 在本地构建桌面端。本地构建的文件不带 Windows Mark-of-the-Web 标记。

## 相关文档

- [安装与部署](01-install.md#桌面应用)：桌面应用安装与更新说明。
- [常见问题](../troubleshooting/01-common-issues.md#windows-microsoft-defender-reports-trojanwin32wacatacbml)：Defender 与智能应用控制排查详情。
