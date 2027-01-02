[English](../../en/clients/OVERVIEW.md) · **Bahasa Indonesia**

# Domain Klien

## Cakupan

Domain ini mencakup semua panduan integrasi untuk menghubungkan agen koding, alat CLI, dan klien OpenAI-compatible ke FreeLLMAPI. Dokumen ini menjelaskan generator setup otomatis, resep konfigurasi manual, token URL untuk klien tanpa header, permukaan emulasi Ollama, antarmuka server MCP, dan fitur Context Handoff untuk penggantian model di tengah percakapan.

## Indeks File

| File | Description |
| --- | --- |
| [02-supported-agents.md](02-supported-agents.md) | Setiap agen yang didukung pada satu pandangan: grid logo, perintah setup satu baris, dan base URL untuk masing-masing. |
| [03-setup-mcp.md](03-setup-mcp.md) | Server MCP setup (`npx -y freellmapi mcp`): agen menginstal FreeLLMAPI, menghubungkan ke sana, membantu menambah kunci provider, mengujinya, dan memakainya. |
| [01-agent-clients.md](01-agent-clients.md) | Referensi lengkap untuk generator klien agen koding (`setup-claude`, `setup-codex`, `setup-dsh`, dll.), base URL manual, klien Ollama, token URL tanpa header, server MCP, autocomplete VS Code, dan Context Handoff. |

## Terkait

- [../api/](../api/) — Referensi `/v1` OpenAI-compatible dan API Messages Anthropic.
- [../compression/](../compression/) — Kompresi prompt yang otomatis diuntungkan agen.
- [../../zh-cn/clients/](../../zh-cn/clients/) — Cermin Bahasa Mandarin Sederhana (jika sudah diterjemahkan).