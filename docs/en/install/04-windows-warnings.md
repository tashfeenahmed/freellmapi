**English** · [简体中文](../../zh-cn/install/04-windows-warnings.md)

# Windows security warnings and download verification

[← Install & deploy](01-install.md) · [Documentation index](../README.md)

Windows may warn you or block FreeLLMAPI when you download, install, or open it. This page explains why that happens and how to verify your download before you run it.

## What the warnings mean

You may see one of three Windows messages:

1. **Microsoft Defender SmartScreen ("Windows protected your PC")**: appears when you open `FreeLLMAPI-Setup-<version>.exe` or `FreeLLMAPI.exe` from GitHub.
2. **Smart App Control ("blocked an app that may be unsafe")**: blocks the unsigned GitHub `.exe` on Windows 11 with no "Run anyway" button.
3. **Microsoft Defender Antivirus (`Trojan:Win32/Wacatac.B!ml`)**: quarantines or removes the installer or `FreeLLMAPI.exe`.

The `!ml` ending means the alert came from Defender's machine-learning model, not from a match to known malware. That model often flags new, unsigned Electron apps.

### Why this happens

- The GitHub Windows builds (`FreeLLMAPI-Setup-<version>.exe` and `FreeLLMAPI-<version>-win.zip`) are not code-signed yet.
- Each release creates a new file hash, so Windows treats every new version as unknown.
- **Why the Microsoft Store copy can also trigger Defender**: the Microsoft Store signs the outer `.msix` package, which lets it pass Smart App Control. It does not add a separate Authenticode signature to the inner `FreeLLMAPI.exe` binary. When Defender scans `FreeLLMAPI.exe` on disk, its machine-learning model can still flag it.

We are working on Windows code signing for GitHub releases. We cannot promise a date. Until signed builds are live and build reputation with Microsoft, these warnings can appear on new releases.

## Step 1: Verify the SHA-256 hash

Always check the file hash before you bypass a warning or restore a quarantined file.

1. Open **PowerShell** in the folder where you downloaded the file.
2. Compute its SHA-256 hash:

```powershell
Get-FileHash .\FreeLLMAPI-Setup-<version>.exe -Algorithm SHA256
```

3. Compare the output with the official hash for that release (case does not matter). You can check any of these sources:
   - The **SHA-256 checksums** section on the [GitHub Release page](https://github.com/tashfeenahmed/freellmapi/releases).
   - The `SHA256SUMS.txt` file attached to the release.
   - The `digest` field from the GitHub API: `https://api.github.com/repos/tashfeenahmed/freellmapi/releases/tags/v<version>`.

Every official release file is built directly from the tagged source by the public [`desktop-release.yml`](../../../.github/workflows/desktop-release.yml) GitHub Actions workflow.

**If the hash does not match, do not run the file.** Delete it and download it again only from the official [GitHub Releases](https://github.com/tashfeenahmed/freellmapi/releases) page or the [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F).

## Step 2: Run or restore the app (only after the hash matches)

- **SmartScreen prompt**: click **More info**, then click **Run anyway**.
- **Smart App Control block**: install from the [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F), or run FreeLLMAPI with [Docker Compose](01-install.md#docker-compose).
- **Defender quarantined the file (`Wacatac.B!ml`)**:
  1. Open **Windows Security**, then **Virus & threat protection**, then **Protection history**.
  2. Select the quarantined FreeLLMAPI item, open **Actions**, and select **Restore**.
  3. If a new **Threat found** entry appears for the same file, select it and choose **Allow on device**.

## Other ways to run FreeLLMAPI on Windows

If you prefer not to bypass any Windows security prompt, you have two alternatives:

- **Run with Docker**: follow the [Docker Compose](01-install.md#docker-compose) guide (no desktop `.exe` needed).
- **Build from source**: compile the desktop app locally following [`desktop/README.md`](../../../desktop/README.md). Locally built binaries do not carry Windows Mark-of-the-Web.

## Related

- [Install & deploy](01-install.md#desktop-app): desktop app installation and updates.
- [Common issues](../troubleshooting/01-common-issues.md#windows-microsoft-defender-reports-trojanwin32wacatacbml): detailed Defender and Smart App Control troubleshooting.
