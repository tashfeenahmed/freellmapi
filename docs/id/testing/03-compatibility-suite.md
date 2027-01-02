[English](../en/testing/03-compatibility-suite.md) · **Bahasa Indonesia**

# Suite kompatibilitas

## Apa itu ini

Suite kompatibilitas agen coding (commit `19168ac`, #629, 2026-07-27) membuktikan bahwa agen AI coding sungguhan bekerja di permukaan FreeLLMAPI — bukan sekadar bahwa endpointnya ada. Ia mencakup tiga lapisan integrasi yang disentuh agen: kawat API yang ia panggil, file konfigurasi yang ditujuinya, dan klasifikasi klien yang diterapkan gateway pada trafiknya.

## Apa yang dicakup dan di mana

### Permukaan native Gemini `/v1beta`

[`server/src/__tests__/routes/gemini.test.ts`](../../../server/src/__tests__/routes/gemini.test.ts) mengendarai app Express yang digabung melalui HTTP:

- penemuan model, `generateContent` (streaming JSON dan SSE), `countTokens`;
- terjemahan tool / thinking / structured-output antara dialek skema Gemini dan provider upstream;
- pemetaan famili dan default yang benar untuk Gemini CLI (kapasitas output, thinking dinamis, penghilangan `tool_choice`).

### Emulasi Ollama (opsional)

[`server/src/__tests__/routes/ollama.test.ts`](../../../server/src/__tests__/routes/ollama.test.ts) mencakup NDJSON `chat`/`generate`, `tags`/`show`/`version`, embeddings, dan matriks mode (matikan / loopback terbuka / wajib key dengan rate limiting per-IP), plus detail fidelitas protokol: frame generate, body embeddings legacy, probe pemuatan, kosakata `done_reason`.

### Setup CLI

Workspace `cli/` (ditambahkan di commit yang sama, diuji oleh rantai root) menghasilkan konfigurasi per-agent untuk Claude Code, Codex CLI, Cline, Continue, OpenCode, Goose, Qwen Code, Roo/Kilo/Crush, dan Cursor — 13 generator berbasis data dengan penggabungan struktural yang mempertahankan komentar (TOML yang bertahan pada tabel MCP yang ada), backup, dry run, launcher yang aman kredensial, dan alias penemuan Claude Code. Tes: `cli/src/tools.test.ts` (dengan snapshot), `cli/src/config-files.test.ts`, `cli/src/index.test.ts`.

### Klasifikasi klien dan url-tokens

Tes classifier klien (`server/src/__tests__/lib/client-context.test.ts` dan lainnya) mengunci identifikasi agen yang memengaruhi dasbor Agents dan analitik per-agent; [`routes/url-tokens.test.ts`](../../../server/src/__tests__/routes/url-tokens.test.ts) mencakup url-tokens yang dapat dicabut terpisah dan dipakai klien tanpa header, divalidasi dengan aman waktu.

## Apa yang dibuktikannya

1. **Fidelitas protokol**: agen yang berbicara dalam format kawat Gemini atau Ollama native mendapat jawaban yang benar secara semantik — frame streaming, terjemahan tool-call, penghitungan token — bukan sekadar 200.
2. **Onboarding tanpa konfigurasi**: setup CLI menulis file konfigurasi agen dengan benar meskipun file itu sudah berisi kontribus yang tidak berhubungan (penggabungan struktural, bukan overwrite), dan tidak pernah bocor kredensial ke launcher yang dihasilkan.
3. **Keamanan regresi untuk pengetatan**: perbaikan pengetatan dari #629 (default Gemini CLI, kasus tepi protokol Ollama, pelestarian merge TOML, cek token aman waktu) dikunci sebagai tes.

Pesan commit mencatat bahwa suite telah diverifikasi secara live terhadap deployment terisolasi dengan kredensial provider sungguhan di semua permukaan baru — tes ini mengkodekan pengamatan tersebut sehingga jaminannya bertahan merefaktor.
