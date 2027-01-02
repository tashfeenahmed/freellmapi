[English](../../en/clients/02-supported-agents.md) · **Bahasa Indonesia**

# Agen yang didukung

[← Back to README](../../../README.md) · [Clients & coding agents](01-agent-clients.md)

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="../../../repo-assets/agents/claude-code.png" width="44" alt="Claude Code"><br/><b>Claude Code</b></td>
<td align="center" width="150"><img src="../../../repo-assets/agents/codex.png" width="44" alt="Codex CLI"><br/><b>Codex CLI</b></td>
<td align="center" width="150"><img src="../../../repo-assets/agents/gemini-cli.png" width="44" alt="Gemini CLI"><br/><b>Gemini CLI</b></td>
<td align="center" width="150"><img src="../../../repo-assets/agents/cursor.png" width="44" alt="Cursor"><br/><b>Cursor</b></td>
</tr>
<tr>
<td align="center"><img src="../../../repo-assets/agents/cline.png" width="44" alt="Cline"><br/><b>Cline</b></td>
<td align="center"><img src="../../../repo-assets/agents/roo-code.png" width="44" alt="Roo Code"><br/><b>Roo Code</b></td>
<td align="center"><img src="../../../repo-assets/agents/opencode.png" width="44" alt="OpenCode"><br/><b>OpenCode</b></td>
<td align="center"><img src="../../../repo-assets/agents/aider.png" width="44" alt="Aider"><br/><b>Aider</b></td>
</tr>
<tr>
<td align="center"><img src="../../../repo-assets/agents/continue.png" width="44" alt="Continue"><br/><b>Continue</b></td>
<td align="center"><img src="../../../repo-assets/agents/goose.png" width="44" alt="Goose"><br/><b>Goose</b></td>
<td align="center"><img src="../../../repo-assets/agents/qwen-code.png" width="44" alt="Qwen Code"><br/><b>Qwen Code</b></td>
<td align="center"><img src="../../../repo-assets/agents/kilo-code.png" width="44" alt="Kilo Code"><br/><b>Kilo Code</b></td>
</tr>
<tr>
<td align="center"><img src="../../../repo-assets/agents/crush.png" width="44" alt="Crush"><br/><b>Crush</b></td>
<td align="center"><img src="../../../repo-assets/agents/zed.png" width="44" alt="Zed"><br/><b>Zed</b></td>
<td align="center"><img src="../../../repo-assets/agents/jetbrains.png" width="44" alt="JetBrains AI"><br/><b>JetBrains AI</b></td>
<td align="center"><img src="../../../repo-assets/agents/deepseek-harness.png" width="44" alt="DeepSeek Harness"><br/><b>DeepSeek Harness</b></td>
</tr>
<tr>
<td align="center"><img src="../../../repo-assets/agents/atomcode.png" width="44" alt="AtomCode"><br/><b>AtomCode</b></td>
<td align="center"><img src="../../../repo-assets/agents/openclaw.png" width="44" alt="OpenClaw"><br/><b>OpenClaw</b></td>
<td align="center"><img src="../../../repo-assets/agents/hermes-agent.png" width="44" alt="Hermes Agent"><br/><b>Hermes Agent</b></td>
<td align="center"><img src="../../../repo-assets/agents/pi.png" width="44" alt="Pi"><br/><b>Pi</b></td>
</tr>
<tr>
<td align="center"><img src="../../../repo-assets/agents/reasonix.png" width="44" alt="Reasonix"><br/><b>Reasonix</b></td>
<td align="center"><img src="../../../repo-assets/agents/zcode.png" width="44" alt="ZCode"><br/><b>ZCode</b></td>
</tr>
</table>
</div>

Setiap agen di bawah ini berbicara dengan gateway lokal yang sama. Sebagian besar menginstal sendiri dengan satu perintah; perintah itu membaca katalog `/v1/models` yang Anda hidupkan, membackup konfigurasi yang ada lalu menggabungkannya, sehingga provider lain tetap berada di tempatnya:

```bash
npx freellmapi setup-<agent> --url http://localhost:3001 --api-key <unified-key>
```

Tambahkan `--dry-run` untuk melihat perbedaan dulu, `--profile <name>` untuk menambah entri kedua alih-alih mengambil alih default, atau `--model <id>` untuk memetakan model. Halaman Agents di dashboard menampilkan perintah yang sama dengan kunci Anda terisi.

| Agen | Setup | Base URL |
| --- | --- | --- |
| Claude Code | `setup-claude` atau `launch` | root |
| Codex CLI | `setup-codex` atau `launch-codex` | `/v1` (Responses) |
| Gemini CLI | manual, kabel native | `/v1beta` |
| Cline | `setup-cline` | `/v1` |
| Roo Code | `setup-roo` | `/v1` |
| Continue | `setup-continue` | `/v1` |
| Aider | `setup-aider` | `/v1` |
| OpenCode | `setup-opencode` | `/v1` |
| Goose | `setup-goose` | `/v1` |
| Qwen Code | `setup-qwen` | `/v1` (atau `/v1beta` native) |
| Kilo Code | `setup-kilo` | `/v1` |
| Crush | `setup-crush` | `/v1` |
| DeepSeek Harness | `setup-dsh` | `/v1` |
| MiMo Code | `setup-mimo` | `/v1` |
| AtomCode | `setup-atomcode` | `/v1` |
| OpenClaw | `setup-openclaw` | `/v1` |
| Hermes Agent | `setup-hermes` | `/v1` |
| Pi | `setup-pi` | `/v1` |
| Reasonix | `setup-reasonix` | `/v1` |
| ZCode | `setup-zcode` | `/v1` |
| Zero | `setup-zero` | `/v1` |
| Zed, JetBrains AI | [Emulasi Ollama](01-agent-clients.md#ollama-clients) | Ollama `/api` |
| Dyad | `setup-dyad` mencetak nilai-nilainya | `/v1` |
| Cursor | `setup-cursor` mencetak panduannya | publik `https://…/v1` |
| Lainnya | `setup-generic` mencetak blok siap pakai | `/v1` |

Claude Code memakai root server karena ia menambahkan path Messages Anthropic sendiri; setiap agen OpenAI-compatible memakai URL `/v1`. Detail per alat (file mana yang ditulis, kunci disimpan di mana, perintah uji sekali jalan) ada di [Clients & coding agents](01-agent-clients.md#coding-agents).
