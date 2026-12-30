[English](../../en/clients/03-setup-mcp.md) · **Bahasa Indonesia**

# Server MCP setup

[← Back to README](../../../README.md) · [Clients & coding agents](01-agent-clients.md)

Tambahkan server MCP ini ke agen Anda, dan agen itu menginstal FreeLLMAPI, membantu Anda menambah kunci provider gratis, mengujinya, lalu mengirim pekerjaan ke model gratis. Ini berfungsi sebelum router terpasang.

```bash
npx -y freellmapi mcp
```

Server ini bagian dari paket npm `freellmapi` dan berjalan di komputer Anda. Sumbernya ada di
[`cli/src/mcp/`](../../../cli/src/mcp).

## Tambahkan ke agen Anda

Anda perlu Node.js 20.18 atau lebih baru.

**Claude Code**

```bash
claude mcp add --scope user freellmapi -- npx -y freellmapi mcp
```

**Codex CLI**

```bash
codex mcp add freellmapi -- npx -y freellmapi mcp
```

**VS Code**

```bash
code --add-mcp '{"name":"freellmapi","command":"npx","args":["-y","freellmapi","mcp"]}'
```

**Cursor** (`~/.cursor/mcp.json`), **Claude Desktop, Cline, Gemini CLI** dan klien lain yang memakai format `mcpServers`:

```json
{
  "mcpServers": {
    "freellmapi": {
      "command": "npx",
      "args": ["-y", "freellmapi", "mcp"]
    }
  }
}
```

Di Windows, bila klien tidak bisa memulai `npx`, gunakan `"command": "cmd"` dan
`"args": ["/c", "npx", "-y", "freellmapi", "mcp"]`.

Lalu mulai sesi baru dan katakan:

> Set up FreeLLMAPI for me.

## Apa yang terjadi

1. **Periksa.** Agen mencari router di port 3001 dan 31415.
2. **Instal.** Bila tidak ada, agen menawarkan aplikasi desktop atau Docker. Untuk Docker agen bisa menjalankan
   [instalator normal](../install/01-install.md); ia dulu menjelaskan apa yang akan dilakukan dan menanyakannya.
3. **Hubungkan.** Halaman dashboard terbuka dan menampilkan kode. Pastikan agen menampilkan kode yang sama,
   lalu klik **Approve**. Pada instalasi baru Anda harus membuat akun dashboard dulu.
4. **Tambah kunci.** Agen menyarankan provider gratis dan membuka form Tambah kunci. Anda mendaftar dengan provider dan menempelkan kunci ke dashboard.
5. **Uji.** Agen mengirim satu permintaan singkat dan memberi tahu provider mana yang menjawab.

Setelah itu Anda bisa berkata, misalnya, "tanyakan ke model gratis untuk meninjau fungsi ini".

## Tools

| Tool | What it does |
| --- | --- |
| `setup_status` | Menampilkan apa yang sudah selesai dan langkah berikutnya. |
| `install_router` | Menginstal dengan Docker, memperbarui instalasi Docker, atau membuka unduhan desktop. |
| `link_router` | Menghubungkan agen ke router setelah Anda menyetujuinya di browser. |
| `suggest_providers` | Mendaftar provider gratis yang baik dan apa yang dibutuhkan masing-masing saat mendaftar. |
| `add_provider_key` | Membuka form Tambah kunci untuk satu provider. |
| `test_router` | Mengirim satu permintaan singkat, untuk satu provider bila Anda menyebutkannya. |
| `connect_agent` | Menjadikan FreeLLMAPI model utama agen koding. Sama dengan [`setup-*`](02-supported-agents.md). |
| `ask_freellmapi` | Mengirim tugas ke model gratis dan mengembalikan jawabannya. |
| `list_models` | Mendaftar model yang bisa Anda pakai sekarang. |
| `quota_outlook` | Menampilkan berapa banyak batas gratis yang tersisa. |
| `usage_summary` | Menampilkan permintaan, token, dan tingkat keberhasilan. |
| `premium_info` | Menjelaskan [Premium](https://freellmapi.co/pricing). |

`ask_freellmapi` tidak mengubah model tempat agen Anda berjalan. `connect_agent` mengubahnya.

## Kunci Anda

- **Kunci provider** hanya masuk ke dashboard. Tidak ada tool yang punya field untuknya, dan server tidak bisa membacanya.
- **Kunci seragam** langsung pindah dari router ke server MCP saat Anda menyetujui. Disimpan di `~/.freellmapi/mcp.json`, yang hanya bisa dibaca pengguna Anda, dan dikirim hanya ke router asal mana pun ia berasal. Tidak muncul dalam percakapan.
- **Persetujuan Anda diperlukan** untuk menghubungkan, menginstal, dan mengubah pengaturan agen. File pengaturan yang berubah di-backup.
- Untuk mengunlink, hasilkan ulang kunci API seragam di dashboard, atau hapus `~/.freellmapi/mcp.json`.

Yang agen kirim dengan `ask_freellmapi` pergi ke provider gratis. Beberapa tier gratis memakai prompt untuk memperbaiki produknya, jadi jangan kirim data pribadi ke mereka.

Setelah uji pertama berhasil, server memberi agen satu catatan singkat soal Premium. Agen Anda yang menentukan apakah menampilkannya. Router dengan Premium tidak mendapat catatan itu.

## Router di komputer lain, atau router yang lebih lama

Persetujuan browser hanya berfungsi di komputer tempat router berjalan. Untuk router remote, atau versi tanpa fitur itu, simpan kunci sendiri. Perintah meminta kunci API seragam dan tidak menampilkannya:

```bash
npx freellmapi mcp-login --url https://my-router.example
```

Untuk router remote, juga nyalakan server MCP di dashboard (**Keys**, **Agent compatibility**).

| Setting | Use |
| --- | --- |
| `FREELLMAPI_URL` or `--url` | Pakai router ini alih-alih mencari router. |
| `FREELLMAPI_API_KEY` | Pakai kunci seragam ini alih-alih yang tersimpan. |
| `FREELLMAPI_NO_BROWSER=1` | Jangan buka browser. Agen menampilkan alamatnya. |

## Server MCP milik router itu sendiri

Router juga punya server MCP HTTP di `/mcp`, dengan lebih banyak tool untuk routing, cache, dan pencarian web. Butuh router yang berjalan dan kunci seragam. Lihat
[MCP server](01-agent-clients.md#mcp-server). Sebagian besar orang hanya butuh server setup.

## Pemecahan masalah

| Masalah | Yang dilakukan |
| --- | --- |
| Agen tidak menampilkan tool | Mulai sesi baru. Pastikan `npx -y freellmapi list` berjalan. |
| "No running FreeLLMAPI router found" | Jalankan aplikasi desktop atau container. Bila memakai port lain, set `FREELLMAPI_URL`. |
| Halaman persetujuan menyatakan permintaan kedaluwarsa | Permintaan valid 10 menit. Minta agen menghubungkan lagi. |
| "The router no longer accepts the saved key" | Kunci seragam hasilkan ulang. Minta agen menghubungkan lagi. |
| Uji kunci gagal | Buka **Keys** di dashboard dan periksa kunci itu. |
