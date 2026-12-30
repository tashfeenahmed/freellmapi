[English](../../en/clients/01-agent-clients.md) · **Bahasa Indonesia**

# Klien & agen koding

[← Back to README](../README.md) · [Documentation index](../README.md) · [Semua agen yang didukung](02-supported-agents.md)

- [Klien kompatibel OpenAI](#openai-compatible-clients)
- [Dyad](#dyad)
- [Claude Desktop (gateway pihak ketiga)](#claude-desktop-third-party-gateway)
- [Agen coding](#coding-agents)
- [QwenPaw](#qwenpaw)
- [Klien Gemini native](#native-gemini-clients)
- [Klien Ollama](#ollama-clients)
- [Klien tanpa header](#headerless-clients)
- [Server MCP](#mcp-server)
- [VS Code ghost-text autocomplete (Continue)](#vs-code-ghost-text-autocomplete-continue)
- [Context Handoff](#context-handoff)

## Klien kompatibel OpenAI

Setiap klien yang bisa menunjuk base URL kompatibel OpenAI dapat memakai FreeLLMAPI:

- **LangChain, LlamaIndex, SDK OpenAI resmi**: set `base_url` ke
  `http://localhost:3001/v1` dan pakai kunci seragam dari dashboard.
- **Mesin GPU lokal**: tambahkan endpoint OpenAI-compatible kustom untuk Ollama,
  llama.cpp, LM Studio, vLLM, atau gateway internal.

## Tencent WorkBuddy

Form model kustom WorkBuddy mengirim permintaan ke URL persis sebagaimana diketik; ia
tidak menambahkan `/chat/completions`. Di tampilan chat, buka pemilih model,
pilih **+ Configure Custom Model**, pilih **Custom**, dan isi:

- **URL**: `http://127.0.0.1:31415/v1/chat/completions` untuk aplikasi desktop,
  atau `http://localhost:3001/v1/chat/completions` untuk server self-hosted.
  Sejak v0.16.53, `…/v1` tanpa jalur juga berfungsi.
- **API Key**: kunci seragam dari dashboard (atau popover tray).
- **Model**: `auto` agar FreeLLMAPI memilih, atau id model dari halaman Models dashboard.

WorkBuddy hanya berbicara OpenAI Chat Completions untuk model kustom, dan itu memang
yang disajikan FreeLLMAPI di URL tersebut. Anda tetap perlu minimal satu kunci provider di
**Keys**; periksa dulu bahwa permintaan berjalan di **Playground**. Bila WorkBuddy
berjalan di mesin lain, nyalakan **Allow LAN access** di menu tray aplikasi desktop
dan pakai alamat LAN mesin itu alih-alih `127.0.0.1`.

## Dyad

[dyad](https://www.dyad.sh) adalah aplikasi desktop open-source. Ia berkomunikasi
dengan FreeLLMAPI sebagai provider OpenAI-compatible kustom lewat Chat Completions, dengan
streaming dan tool call. Dyad menyimpan provider kustom di database miliknya dan
menyimpan kunci di keychain sistem, jadi tidak ada file konfigurasi yang perlu ditulis;
`npx freellmapi setup-dyad --url http://localhost:3001` mencetak nilainya beserta kunci Anda.

1. Di Dyad buka **Settings**, gulir ke **AI Providers**, lalu pilih **Add
   custom provider**.
2. Isi formulir:
    - **Provider ID**: `freellmapi` (tanpa spasi)
    - **Display Name**: `FreeLLMAPI`
    - **API Base URL**: `http://localhost:3001/v1` untuk server self-hosted, atau
      `http://127.0.0.1:31415/v1` untuk aplikasi desktop. Pertahankan `/v1`: Dyad menambahkan
      `/models` dan `/chat/completions` ke URL ini sebagaimana diketik.
    - **Environment Variable**: kosongkan.
3. Buka provider **FreeLLMAPI** yang baru, pilih **Setup API Key** dan tempelkan
   kunci seragam dari dashboard.
4. Di **Models**, pilih **Import Models** untuk memilih dari daftar model hidup,
   atau **Add Custom Model** dengan **Model ID** `auto` (FreeLLMAPI memilih
   model) atau id dari halaman Models. **Max Output Tokens** dan **Context
   Window** bisa dibiarkan kosong.
5. Pilih model di pemilih model chat Dyad.

Bila Dyad melaporkan "The provider endpoint did not return valid JSON" saat
mengimpor model, atau `404 Not Found` dengan body HTML saat chat, base
URL-nya kurang `/v1`. Build FreeLLMAPI yang lebih baru juga menerima origin saja, tapi
`/v1` berfungsi di setiap versi.

## Claude Desktop (gateway pihak ketiga)

Claude Desktop dapat memakai FreeLLMAPI sebagai gateway inferensi pihak ketiga. Ia berbicara
Messages API Anthropic, jadi base URL-nya adalah **origin telanjang, tanpa
`/v1`**. Claude Desktop sendiri menambahkan `/v1/models` dan `/v1/messages`.

FreeLLMAPI bukan skill, plugin, atau ekstensi Claude. Anda tidak mengunggah file apa pun ke
Claude. FreeLLMAPI berjalan di komputer Anda, dan Claude Desktop mengirim
permintaan ke sana. Anda hanya memberi Claude Desktop dua nilai: URL dan kunci.

1. Di Claude Desktop, buka **Setup** dan pilih **Gateway**.
2. Set **Gateway base URL** ke `http://127.0.0.1:31415` untuk aplikasi desktop,
   atau `http://localhost:3001` untuk instalasi server.
    - Di aplikasi desktop, tombol **Copy Claude URL** di panel menyalin ini.
    - Di dashboard, ini adalah **Claude base URL** pada tab **Anthropic** halaman Keys.
3. Pakai kunci seragam dari dashboard sebagai API key (`x-api-key`).
4. Klik **Check again**. Pencarian model menampilkan id `claude-opus-*`, `claude-sonnet-*`
   dan `claude-haiku-*`, yang merute ke model gratis Anda sesuai pemetaan model Claude
   di halaman Keys.

Bila Anda keliru menempelkan URL bergaya OpenAI (`.../v1`), Claude Desktop memanggil
`/v1/v1/models`. FreeLLMAPI sekarang menjumlahkan `/v1` ganda, jadi ini tetap
berjalan, tapi build yang lebih lama menjawab 404 dengan "Gateway /v1/models returned HTTP 404".

**Pemeriksaan inferensi timeout** ("Gateway was unreachable: The operation was
aborted due to timeout"): tes koneksi mengirim satu permintaan kecil,
`max_tokens: 1`, ke model terdeteksi, biasanya `claude-haiku-4-5`. Claude
Desktop menyerah setelah menunggu singkat, sementara FreeLLMAPI hanya menjawab setelah
model gratis menjawab.

- Perbarui FreeLLMAPI. Build yang lebih lama mencoba model demi model saat model reasoning
  menghabiskan anggaran 1 token itu sebelum menulis teks apa pun, sehingga tes bisa
  melewati batas waktu.
- Buka halaman **Logs** dashboard dan cari permintaan ke `claude-haiku-4-5`.
  Ia menampilkan model mana yang menjawab dan berapa lama.
- Bila model pertama lambat, petakan **Haiku** ke model cepat di pemetaan model Claude
  di halaman Keys, lalu jalankan tes lagi.
- Membuka `http://127.0.0.1:31415/v1/messages` di browser tidak menguji
  apa pun: endpoint hanya menerima permintaan POST, sehingga browser selalu mendapat
  error di sana.

**"Zip file contains path with invalid characters"**: Claude menampilkan pesan ini
saat menolak sebuah zip di layar unggah skill atau plugin-nya (**Upload skill** di
claude.ai, atau **Upload plugin** di Claude Desktop). FreeLLMAPI tidak membuat
pesan ini, dan tidak ada file FreeLLMAPI yang dimaksudkan untuk diunggah di sana.

- Untuk memakai FreeLLMAPI dengan Claude Desktop, jangan mengunggah apa pun. Ikuti
  langkah di atas: URL dan kunci saja yang dibutuhkan Claude Desktop.
- Unggahan FreeLLMAPI (ZIP kode sumber GitHub, atau file rilis seperti
  `FreeLLMAPI-<version>-win.zip`) bukan skill. Buang zip rilis itu dan jalankan
  aplikasinya di komputer Anda, seperti di [Install](../install/01-install.md).
- Bila Anda mengunggah skill sendiri: Anthropic tidak mendokumentasikan aturan yang persis.
  Laporan dari proyek lain menghubungkan pesan ini dengan dua penyebab: nama file atau folder
  dengan huruf non-Inggris, dan zip yang dibuat di Windows dengan PowerShell
  `Compress-Archive`, yang bisa menulis `\` di jalur. Ganti nama file dengan huruf,
  angka, dan tanda minus biasa. Lalu buat zip lagi dengan 7-Zip, atau dengan
  `zip -r my-skill.zip my-skill/` di macOS atau Linux. Bantuan Anthropic mengatakan bahwa
  zip harus berisi satu folder skill dengan file `SKILL.md`:
  [Use skills in Claude](https://support.claude.com/en/articles/12512180-use-skills-in-claude).

## Agen coding

Pasang agen itu sendiri dulu: FreeLLMAPI tidak memakainya. Untuk Claude Code, lihat
[panduan penyiapan Claude Code](https://docs.claude.com/en/docs/claude-code/setup), lalu periksa
bahwa `claude --version` berfungsi di terminal baru. Aplikasi desktop mendengarkan di
`http://127.0.0.1:31415`, jadi pakai itu sebagai pengganti `http://localhost:3001` di bawah.

Di Windows (PowerShell), dengan kunci seragam dari dashboard:

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:31415"
$env:ANTHROPIC_AUTH_TOKEN = "<unified-key>"
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
claude
```

`CLAUDE_CODE_AUTO_MODE_SERVER=0` menjaga mode auto Claude Code tetap berjalan di balik
FreeLLMAPI: ulasan tindakan sisi server Anthropic tidak bisa dijalankan pada model non-Anthropic,
sehingga Claude Code memeriksa aksinya lewat permintaan klasifikatornya sendiri melewati
gateway dan tidak menampilkan pemberitahuan "isn't eligible". `setup-claude` dan
`launch` menyetelnya untuk Anda. Lihat [catatan REST API](../api/01-rest-api.md).

### Gambar di Claude Code

Claude Code mengirim gambar dua cara, dan keduanya sampai ke model melalui
FreeLLMAPI:

- **Tempel:** `Alt+V` di Windows dan WSL, `Ctrl+V` di macOS dan Linux. Kchip `[Image #1]`
  menunjukkan gambar terpasang. Lihat
  [Claude Code: work with images](https://code.claude.com/docs/en/common-workflows#work-with-images).
- **Jalur file:** seret filenya ke jendela, atau ketik jalurnya (mis.
  `look at C:\Users\me\Pictures\shot.png`). Claude Code membaca file dengan tool Read-nya,
  dan FreeLLMAPI meneruskan gambarnya ke model.

Permintaan dengan gambar hanya pergi ke model berlencana **Vision**. Aktifkan
minimal satu di **Models > Chat** (filter **Vision** menampilkan mereka) dan tambahkan
kunci untuk provider-nya di halaman **Keys**. Tanpa model vision yang bisa dipakai,
permintaan gagal segera dengan `422 no_vision_model` dan pesan yang menyatakan apa yang
harus diaktifkan; model teks saja tidak pernah menjawab sebagai pengganti. PDF tidak dapat
dilewatkan ke model; kirim teksnya saja.

Pakai generator alih-alih mengedit konfigurasi klien secara manual:

```bash
export FREELLMAPI_API_KEY=<unified-key>   # or pass --api-key on each command
npx freellmapi setup-claude --url http://localhost:3001 --dry-run
npx freellmapi setup-claude --url http://localhost:3001
npx freellmapi setup-dsh --url http://localhost:3001 --api-key <unified-key>
```

`--dry-run` mencetak diff. Penulisan nyata bergabung dengan konfigurasi yang ada
dan membuat cadangan ber-timestamp terlebih dulu. `--profile <name>` membuat profil
Claude/Codex bernama. Katalog `/v1/models` langsung menyediakan id model dan
jendela konteks.

| Agent | Perintah otomatis | Base URL manual | Wire |
| --- | --- | --- | --- |
| **Claude Code** | `setup-claude` atau `launch` tanpa kunci di disk | `http://localhost:3001` | Anthropic Messages |
| **Codex CLI** | `setup-codex` atau `launch-codex` | `http://localhost:3001/v1` | Responses (`wire_api = "responses"`) |
| **Cline** | `setup-cline` | `http://localhost:3001/v1` | OpenAI Chat |
| **Continue** | `setup-continue` | `http://localhost:3001/v1` | OpenAI Chat / Completions lama |
| **Aider** | `setup-aider` | `http://localhost:3001/v1` | OpenAI Chat |
| **OpenCode** | `setup-opencode` | `http://localhost:3001/v1` | OpenAI Chat |
| **Goose** | `setup-goose` | `http://localhost:3001/v1` | OpenAI Chat |
| **Qwen Code** | `setup-qwen` | `http://localhost:3001/v1` | OpenAI Chat (Gemini native juga berfungsi) |
| **Roo Code** | `setup-roo` | `http://localhost:3001/v1` | OpenAI Chat |
| **Kilo Code** | `setup-kilo` | `http://localhost:3001/v1` | OpenAI Chat |
| **Crush** | `setup-crush` | `http://localhost:3001/v1` | OpenAI Chat |
| **DeepSeek Harness** | `setup-dsh` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **MiMo Code** | `setup-mimo` | `http://localhost:3001/v1` | OpenAI Chat |
| **AtomCode** | `setup-atomcode` | `http://localhost:3001/v1` | OpenAI Chat (`type = "openai"`) |
| **OpenClaw** | `setup-openclaw` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **Hermes Agent** | `setup-hermes` | `http://localhost:3001/v1` | OpenAI Chat (`provider: custom`) |
| **Pi** | `setup-pi` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **Reasonix** | `setup-reasonix` | `http://localhost:3001/v1` | OpenAI Chat (`kind = "openai"`) |
| **ZCode** | `setup-zcode` | `http://localhost:3001/v1` | OpenAI Chat (`openai-chat-completions`) |
| **Zero** | `setup-zero` | `http://localhost:3001/v1` | OpenAI Chat (`openai-compatible`) |
| **QwenPaw** | Penyetelan manual | `http://localhost:3001/v1` | OpenAI Chat (`chat.completions`) |
| **Cursor** | `setup-cursor` mencetak panduannya | `https://…/v1` publik | OpenAI Chat |
| **Lainnya** | `setup-generic` mencetak blok siap pakai | `http://localhost:3001/v1` | OpenAI Chat |

Beda root-versi-`/v1` itu penting: Claude Code mengharapkan root server
karena ia menambahkan path Messages Anthropic. Klien OpenAI-compatible di tabel
ini — termasuk Cline, Aider, Goose, Codex, Continue, OpenCode, Qwen,
Roo, Kilo, Crush, MiMo Code, AtomCode, OpenClaw, Hermes Agent, Pi, Reasonix, ZCode, Zero, QwenPaw, dan DeepSeek Harness — mengharapkan base URL
yang dikonfigurasi memuat `/v1`.

`setup-codex` menulis provider ke `~/.codex/config.toml` (`$CODEX_HOME` bila
diset). Kunci masuk ke `~/.codex/.env` (mode 0600) sebagai `FREELLMAPI_API_KEY`,
yang Codex baca saat startup, jadi tidak perlu diekspor; `config.toml` hanya
menunjukkannya lewat `env_key`.

Aplikasi desktop ChatGPT membaca file yang sama, jadi ia juga berpindah ke FreeLLMAPI.
Untuk kembali, tekan **Undo** pada kartu Codex di aplikasi desktop, atau jalankan
`npx freellmapi setup-codex --undo`. Keduanya memulihkan setelan model lama Anda dan
menjaga sisanya di file. Uninstal FreeLLMAPI tidak mengubah Codex,
sejoelahnya undo dulu, atau jalankan perintah itu sesudahnya.

Codex mencetak "Model metadata for `auto` not found" pada setiap run karena ia
tidak mengetahui id model gateway. Untuk memberi metadata nyata (jendela konteks,
dukungan gambar), arahkan `model_catalog_url` provider ke
`/v1/codex/models` di `~/.codex/config.toml`:

```toml
[model_providers.freellmapi]
# ...existing base_url, env_key and wire_api...
model_catalog_url = "http://localhost:3001/v1/codex/models"
```

Katalog mempertahankan prompt sistem default dan setelan tool milik Codex, jadi
hanya peringatan dan jendela konteks yang berubah.

### DeepSeek Harness (`dsh`)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) menyimpan
setiap provider sebagai rute di bawah `llm-pi-ai.providers` dalam
`$DSH_HOME/settings.yaml` (`~/.dsh` secara default). `setup-dsh` menambah
rute `freellmapi` di sana — `api: openai-completions`, base URL `/v1` gateway, dan
katalog hidup sebagai daftar `models` rute itu, yang DSH butuhkan untuk provider yang tidak ada di katalog terinstalnya — dan menjadikan
`freellmapi/auto` model default. Rilis DSH yang berlaku kini menerapkan
`$DSH_HOME/cordis.patch.yml` ke setiap profil, jadi setelan yang sama juga masuk di sana; `settings.yaml` dilewati begitu DSH telah mengimpornya
(`settings.yaml.imported` ada dan `settings.yaml` tidak ada). Kunci masuk
ke `$DSH_HOME/.env` (mode 0600) sebagai `FREELLMAPI_API_KEY`, lapisan lingkungan
yang dibaca DSH sendiri, jadi tidak perlu diekspor. Semua penulisan adalah
merge struktural: rute lain, komentar, dan setelan dalam file dibiarkan apa adanya.

```bash
npx freellmapi setup-dsh --url http://localhost:3001 --api-key <unified-key>
npx @deepseek-ai/dsh web
```

Setelan dimuat ulang, jadi `dsh` yang berjalan memakai rute itu pada permintaan berikutnya.
`--profile <name>` menambah rute kedua (`freellmapi-<name>`) tanpa
mengubah model default; `--model <id>` mengunci default. Rute dideklarasikan
teks saja — tambahkan `input: [text, image]` pada entri model di bawah
`freellmapi.models` untuk mengirim gambarnya. `DSH_HOME` dihormati bila diset.

### MiMo Code (`mimo`)

[MiMo Code](https://mimo.xiaomi.com/mimocode) adalah turunan OpenCode, jadi ia
menerima endpoint OpenAI-compatible apa pun sebagai entri kustom di bawah `provider` — sebuah
paket `npm` untuk berkomunikasi (`@ai-sdk/openai-compatible`), kredensial di
`options`, dan peta `models`. `setup-mimo` menulis entri itu sebagai `freellmapi`
dan menamai `freellmapi/<model>` sebagai `model` default.

File-nya adalah `config.json` di direktori konfigurasi global MiMo sendiri:
`$XDG_CONFIG_HOME/mimocode` (`~/.config/mimocode` di macOS dan Linux), atau
`$MIMOCODE_HOME/config` bila `MIMOCODE_HOME` diset. Direktori itu menggabungkan
`config.json`, `mimocode.json`, dan `mimocode.jsonc` dalam urutan itu, jadi file
yang dihasilkan adalah lapisan terlemah dan apa pun yang Anda tulis tangan di
`mimocode.json` tetap menang. Penulisan itu sendiri merge struktural, jadi provider dan setelan lain yang sudah ada di `config.json` dibiarkan apa adanya.

```bash
npx freellmapi setup-mimo --url http://localhost:3001
export FREELLMAPI_API_KEY=<unified-key>
mimo
```

Kunci dirujuk sebagai `{env:FREELLMAPI_API_KEY}`, sintaks penggantian milik MiMo,
jadi tidak masuk ke file konfigurasi. Tidak ada `MIMOCODE_API_KEY` atau
`MIMOCODE_BASE_URL`: variabel lingkungan MiMo menemukan sumber daya dan mengubah
fitur, bukan penyangga umum untuk field konfigurasi. Setiap model dideklarasikan dengan
pasangan `limit.context` dan `limit.output` yang diharapkan skema MiMo, keduanya diambil
dari katalog hidup.

### AtomCode (`atomcode`)

[AtomCode](https://atomcode.atomgit.com/docs/en/) adalah agen koding terminal AtomGit,
ditulis dalam Rust. Ia membaca `~/.atomcode/config.toml`.
`setup-atomcode` menulis `[provider_accounts.freellmapi]` dengan `provider = "openai"`,
base URL `/v1` gateway sebagai `base_url`, dan kunci seragam sebagai `api_key`.
`[models.freellmapi]` merujuk akun itu dan menyimpan model yang dipilih beserta
`context_window`-nya dari katalog hidup. `default_model` root memilih
entri model ini, mengalahkan `default_provider` lama bila ada.
Penulisan itu merge struktural: kunci root diletakkan di atas tabel yang ada,
dua tabel yang dihasilkan diganti, dan akun, model, provider lama, serta setelan lain dipertahankan.

```bash
npx freellmapi setup-atomcode --url http://localhost:3001 --api-key <unified-key>
atomcode
```

Generator menulis kunci seragam ke file konfigurasi; file dibuat dengan mode 0600 dan
cadangan ber-timestamp diambil sebelum yang ada diubah. `--model <id>` mengunci model default. Restart AtomCode untuk
memuat konfigurasi yang baru.

### OpenClaw

[OpenClaw](https://docs.openclaw.ai/) adalah asisten pribadi yang selalu aktif
yang menjawab di WhatsApp, Telegram, Discord, dan kanal lain yang disambung gatewaysnya.
Ia membaca satu dokumen JSON5, `~/.openclaw/openclaw.json`,
dan setiap endpoint model adalah entri di bawah `models.providers`; provider yang tidak
ada di katalog terbundled-nya harus menyebutkan `baseUrl`, `api`, dan daftar `models` yang
tidak kosong. `setup-openclaw` menulis provider `freellmapi` di sana —
`api: openai-completions`, base URL `/v1` gateway, katalog hidup sebagai
daftar `models` — dan menjadikan `freellmapi/auto` model default di bawah
`agents.defaults.model.primary`. Kunci dirujuk sebagai
`${FREELLMAPI_API_KEY}`, substitusi milik OpenClaw, dan nilainya masuk ke
`~/.openclaw/.env` (mode 0600), file lingkungan global yang dimuat OpenClaw sendiri,
jadi tidak perlu diekspor. Kedua penulisan adalah merge struktural: provider lain,
`fallbacks` pada model default, dan setiap setelan lain di file dibiarkan apa adanya.

```bash
npx freellmapi setup-openclaw --url http://localhost:3001 --api-key <unified-key>
npm install -g openclaw@latest --allow-scripts=openclaw
openclaw agent exec --model freellmapi/auto "Say hello"   # no gateway daemon needed
```

`openclaw gateway` yang berjalan perlu restart untuk memuat perubahan itu.
`--profile <name>` menambah provider kedua (`freellmapi-<name>`) tanpa
mengubah model default; `--model <id>` mengunci default. OpenClaw mengirim
user agent SDK telanjang ke endpoint kustom, sehingga provider membawa
header statis `User-Agent: openclaw` — inilah yang menyalakan lencana "seen recently"
di halaman Agents. Model dideklarasikan teks saja; tambahkan `input: ["text",
"image"]` pada entri model di bawah `models.providers.freellmapi.models` untuk
mengirim gambarnya. `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR` dan `OPENCLAW_HOME` dihormati bila diset.

### Hermes Agent (`hermes`)

[Hermes Agent](https://hermes-agent.nousresearch.com/docs/) adalah agen yang terus
memperbaiki diri milik Nous Research, di terminal atau di balik Telegram, Discord
dan pesan lain yang dilayani gatewaysnya. `~/.hermes/config.yaml` adalah
sumber kebenaran tunggal untuk endpoint: `OPENAI_BASE_URL` diabaikan kecuali untuk api.openai.com dan `OPENAI_API_KEY` hanya dikirim ke host OpenAI,
sehingga endpoint kustom harus dideklarasikan di blok `model`. `setup-hermes`
menulis blok itu — `provider: custom`, `api_mode: chat_completions`, base URL `/v1`
gateway sebagai `base_url`, model yang dipilih sebagai `default` beserta
`context_length`-nya dari katalog hidup — dan merujuk kunci sebagai
`api_key: "${FREELLMAPI_API_KEY}"`, substitusi milik Hermes, dengan nilainya di
`~/.hermes/.env` (mode 0600), yang Hermes dimuat sendiri. Instalasi baru mengirim
`model: ""`, penanda "belum dikonfigurasi"; menggantinya persis yang akan dilakukan
`hermes setup`, dan itulah yang membuat run pertama headless bisa melewati wizard. Setelan lain di file dibiarkan apa adanya.

```bash
npx freellmapi setup-hermes --url http://localhost:3001 --api-key <unified-key>
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --skip-setup
hermes -z "Say hello"
```

`hermes gateway` yang berjalan perlu restart untuk memuat perubahan itu.
`--profile <name>` menambah entri `providers.freellmapi-<name>` sendiri —
dipilih dalam percakapan dengan `/model custom:freellmapi-<name>:auto` — dan
meninggalkan model default saja; `--model <id>` mengunci default. Hermes mengirim
user agent SDK telanjang ke endpoint kustom, sehingga blok itu membawa
`default_headers: { User-Agent: hermes-agent }`, inilah yang menjadi kunci lencana "seen recently"
di halaman Agents. `HERMES_HOME` dihormati bila diset.

### Pi (`pi`)

[Pi](https://pi.dev) adalah harness agen terminal minimal yang Anda kembangkan dengan
extension, skill, dan prompt template sendiri. Endpoint yang tidak disertainya
berupa entri provider di `~/.pi/agent/models.json`. `setup-pi` menambah provider `freellmapi`
di sana — `api: openai-completions`, baseUrl `/v1` gateway, dan setiap model di katalog
hidup beserta jendela konteksnya, model yang dipilih lebih dulu — lalu menetapkan
`defaultProvider` dan `defaultModel` di
`~/.pi/agent/settings.json` agar `pi` baru memulainya di situ. Pi tidak memuat
file `.env` sendiri, jadi kunci ditulis ke `models.json`, yang dibuat dengan mode 0600. Provider dan setelan lain di kedua file dibiarkan apa adanya.

```bash
npx freellmapi setup-pi --url http://localhost:3001 --api-key <unified-key>
npm install -g @earendil-works/pi-coding-agent
pi -p "Say hello"
```

Sesi yang berjalan memuat ulang `models.json` saat `/model` dibuka.
`--profile <name>` menambah provider `freellmapi-<name>` sendiri, dipilih dengan
`pi --model freellmapi-<name>/<model>` atau dari `/model`, dan meninggalkan
model default saja; `--model <id>` mengunci default. Model dideklarasikan
teks saja dengan `reasoning: false`. Untuk mengirim gambar ke model vision, tambahkan
`"image"` ke `input`-nya. Pi mengirim user agent SDK telanjang ke endpoint kustom,
sehingga provider membawa `headers: { "User-Agent": "pi-coding-agent" }`, inilah yang menjadi kunci lencana "seen recently"
di halaman Agents.
`PI_CODING_AGENT_DIR` dihormati bila diset.

### Reasonix (`reasonix`)

[Reasonix](https://github.com/esengine/DeepSeek-Reasonix) adalah agen koding terminal yang
asli DeepSeek, dibangun di sekitar stabilitas prefix-cache. Setiap endpoint adalah
entri `[[providers]]` di `~/.reasonix/config.toml` (`%APPDATA%\reasonix` di
Windows, `$REASONIX_HOME` bila diset). `setup-reasonix` menambahkan satu bernama
`freellmapi` — `kind = "openai"`, base URL `/v1` gateway, dan setiap model di katalog
hidup, model yang dipilih lebih dulu — dan menunjuk `default_model`
ke `freellmapi/<model>`. Entri itu menamai kuncinya dengan
`api_key_env = "FREELLMAPI_API_KEY"`; nilainya masuk ke `~/.reasonix/.env`
(0600), yang Reasonix baca sendiri, jadi tidak perlu diekspor. Entri `[[providers]]`
lain dan setelan Anda dibiarkan apa adanya, dan menjalankan ulang hanya menggantikan
entri `freellmapi`.

```bash
npx freellmapi setup-reasonix --url http://localhost:3001 --api-key <unified-key>
npm install -g reasonix
reasonix -p "Say hello"
```

Setiap model katalog ada di `/model` sebagai `freellmapi/<id>`. `--profile <name>`
menambah entri `freellmapi-<name>` sendiri, dipilih dengan
`reasonix --model freellmapi-<name>/<model>`, dan meninggalkan model default
saja; `--model <id>` mengunci default. `price` nol menjaga bacaan biaya Reasonix tetap
$0. Reasonix Studio hanya menampilkan provider di
`[desktop].provider_access` bila daftar itu diset, jadi tambahkan `"freellmapi"` di sana
(atau di Settings → Model → Access). Reasonix mengirim `Reasonix/<version>` sebagai
user agent, inilah yang menjadi kunci lencana "seen recently" di halaman Agents.

### ZCode (`zcode`)

[ZCode](https://zcode.z.ai) adalah agen koding Z.ai, dibangun untuk model GLM-nya.
Aplikasi Desktop dan CLI-nya berbagi satu pustaka provider,
`~/.zcode/v2/provider_config.json` (`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
memindahkannya). `setup-zcode` menambah provider `freellmapi` di sana: blok akses
`api-key`, endpoint `openai-chat-completions` pada `/v1` gateway, dan satu aturan model
per model katalog beserta batas konteks dan output-nya. Ia juga menjadikan
`freellmapi/auto` model default. Provider lain, aturan model mereka, dan urutan provider Anda dipertahankan, dan menjalankan ulang hanya menggantikan
entri `freellmapi`. ZCode tidak punya pencarian variabel lingkungan untuk provider kustom,
jadi kunci tinggal di file itu; penulis membuat cadangan file lebih dulu
dan menahannya pada `0600`.

```bash
npx freellmapi setup-zcode --url http://localhost:3001 --api-key <unified-key>
```

Keluar dari ZCode Desktop sebelum menjalankannya agar aplikasi tidak menyimpan
registrasi di-memori ke atas file. Pilih `freellmapi/<model>` lain di pemilih model
(atau `/model` di CLI). `--profile <name>` menambah provider `freellmapi-<name>` kedua
sebaliknya. ZCode menandai setiap permintaan dengan header `x-zcode-app-version` dan
`x-title: Z Code@…` miliknya, inilah yang menjadi kunci lencana "seen recently"
di halaman Agents. File `~/.zcode/v2/config.json`
dan `~/.zcode/cli/config.json` yang lebih lama hanya dibaca sekali, untuk migrasi, jadi
mengeditnya tidak berpengaruh.

### Zero (`zero`)

[Zero](https://github.com/Twigpine/zero) adalah agen koding terminal lokal
yang ditulis dalam Go dengan sesi bertahan dan kendali izin. Ia membaca
`~/.config/zero/config.json` (`$XDG_CONFIG_HOME/zero/config.json` di
macOS/Linux, `%APPDATA%\zero\config.json` di Windows). `setup-zero` menambah
entri `freellmapi` di bawah `providers` (`provider: "openai-compatible"`, base
URL `/v1` gateway sebagai `baseURL`, dan model yang dipilih) dan menetapkan `activeProvider`
pada `"freellmapi"`. Provider lain dipertahankan, dan menjalankan ulang hanya menggantikan
entri `freellmapi`. Kunci ditulis dengan izin `0600` dan Zero memindahkan
kunci inline ke penyimpan kredensialnya saat start.

```bash
npx freellmapi setup-zero --url http://localhost:3001 --api-key <unified-key>
npm install -g @twigpine/zero
zero exec "Say hello"
```

`--profile <name>` menambah provider `freellmapi-<name>` kedua tanpa mengubah
`activeProvider`; beralih ke sana dengan `/provider` di Zero. Zero mengirim
`User-Agent: zero/<version>` pada setiap permintaan model, inilah yang menjadi kunci lencana "seen recently"
di halaman Agents.

### QwenPaw

[QwenPaw](https://github.com/agentscope-ai/QwenPaw) mendukung provider kustom
yang memakai API OpenAI `chat.completions`. Mulai FreeLLMAPI, buat atau salin
kunci seragam dari dashboard-nya, lalu buka **Settings → Models** di Konsol QwenPaw:

1. Di bawah **Providers**, pilih **Add Provider**.
2. Beri **Provider ID** seperti `freellmapi` dan **Provider Name** seperti
   `FreeLLMAPI`, dan set mode kompatibilitas API ke OpenAI
   `chat.completions`.
3. Buka pengaturan provider baru dan set **Base URL** ke
   `http://localhost:3001/v1` dan **API Key** ke kunci seragam FreeLLMAPI Anda.
4. Di halaman model provider, tambahkan model. Pakai `auto` sebagai **Model ID**
   agar FreeLLMAPI merutekan permintaan, atau salin id terkini dari
   `GET http://localhost:3001/v1/models`.
5. Simpan, lalu pilih model sebagai default (atau per chat) dan kirim pesan uji.

Bila QwenPaw berjalan di container, `localhost` merujuk ke container itu, bukan
mesin host yang menjalankan FreeLLMAPI. Gunakan nama host atau alamat host-gateway
yang bisa dicapai container QwenPaw, sambil mempertahankan akhiran `/v1`. Jangan taruh
kunci seragam di URL, tangkapan layar, atau laporan masalah. Lihat
[panduan konfigurasi model resmi QwenPaw](https://qwenpaw.agentscope.io/docs/models)
untuk nama field Konsol yang berlaku.

## Native Gemini clients

Gemini CLI dan klien garis keturunan Gemini bisa berbicara format wire Google langsung:

```bash
export GOOGLE_GEMINI_BASE_URL=http://localhost:3001
export GEMINI_API_KEY=freellmapi-your-unified-key
gemini
```

Permukaan native mengimplementasikan `GET /v1beta/models`, metadata model,
`generateContent`, `streamGenerateContent` (termasuk `?alt=sse`), dan
`countTokens`. Autentikasi menerima `x-goog-api-key`, Bearer, atau fallback `?key=` Gemini. Lebih baik pakai header: kredensial query bocor ke riwayat dan
log proxy.

Tab **Keys → Agents** memetakan nama keluarga Gemini Pro, Flash, dan Flash-Lite ke
Auto atau model katalog yang ditetapkan.

## Klien Ollama

Emulasi Ollama nonaktif secara default. Aktifkan salah satu mode di
**Keys → Agents**:

- `open-loopback`: tanpa kunci, hanya di mesin ini. Peer socket harus
  `127.0.0.1`/`::1`; mengaktifkan akses LAN desktop tidak memperlebar itu.
  **Catatan Docker:** di dalam container, peer socket adalah IP bridge Docker,
  bukan loopback, jadi mode ini menolak bahkan lalu lintas lokal host lewat port yang
  dipublikasikan — pakai `key-required` untuk penyebaran Docker.
- `key-required`: klien wajib mengirim `Authorization: Bearer <unified-key>`

Tujuan persisnya `/api/tags`, `/api/ps`, `/api/chat`, `/api/generate`,
`/api/show`, `/api/version`, `/api/embed`, dan `/api/embeddings` yang legacy. Streaming memakai
JSON baris baru, bukan SSE. Arahkan Zed, JetBrains AI Assistant, atau klien lain
yang mendukung Ollama ke `http://localhost:3001`.

## Klien tanpa header

Bila klien tidak dapat menyetel header, buat token tersendiri yang bisa dicabut di
**Keys → Agents** dan gunakan:

```text
http://localhost:3001/v1/t/<token>/chat/completions
http://localhost:3001/v1/t/<token>/responses
http://localhost:3001/v1/t/<token>/models
```

Prefix yang sama juga membuka `/api/chat` dan `/api/tags`. Jangan pernah menaruh
kunci API seragam di URL. Token URL punya hash independen dan pencabutan langsung
karena URL rutin bocor ke riwayat shell, log reverse-proxy, dan telemetry.

## Server MCP

> Untuk membuat agen menginstal dan menyiapkan FreeLLMAPI untuk Anda, gunakan
> [setup MCP server](03-setup-mcp.md). Bagian ini tentang endpoint `/mcp` sendiri router.

Di atas API kompatibel OpenAI, router juga adalah **server MCP**: agen bisa meminta model
FreeLLMAPI menjalankan tugas teks dan menginroskop gateway di tengah sesi (model yang
bisa dipakai dan parameter yang masing-masing hormati, kesehatan provider, pemakaian dan
statistik cache, strategi routing).

Permukaan MCP adalah pengaturan, bukan endpoint yang selalu aktif (#925). **Instalasi baru
diawali dengan mati**; instalasi yang sudah punya kunci provider saat dinaikkan mempertahannya
nyala, sehingga sesi Claude Code atau Cline yang ada tidak rusak saat upgrade. Nyalakannya
di halaman Keys di bawah **Agent compatibility**, atau lewat API:

```bash
curl -X PUT http://localhost:3001/api/settings/enable-mcp \
  -H "Authorization: Bearer <dashboard-token>" -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

Saat mati, setiap verba di `/mcp` menjawab `403` dengan error JSON-RPC yang menyatakan itu.

Untuk Claude Code:

```bash
claude mcp add --transport http freellmapi http://localhost:3001/mcp \
  --header "Authorization: Bearer freellmapi-your-unified-key"
```

Setiap klien MCP yang berbicara Streamable HTTP sama sekali: arahkan ke `/mcp` dengan
kunci seragam sebagai Bearer.

### ChatGPT (Secure MCP Tunnel pribadi)

`ask_freellmapi` membuat FreeLLMAPI langsung dapat dipanggil dari percakapan ChatGPT. Ia memakai
implementasi `/v1/chat/completions` yang sama seperti klien kompatibel OpenAI lain, jadi
routing model, fallback, cache respons, kompresi prompt, akuntansi token, id eksekusi,
dan error provider yang teredaksi tetap konsisten. Hasilnya mencakup jawaban, model yang diminta dan yang dilayani, pemakaian, rute, trail fallback, status cache/kompresi, dan id eksekusi.

Tiga pengaturan yang relevan sengaja terpisah:

| Setting | Where it lives | Example |
| --- | --- | --- |
| Base URL | `mcp.server_urls[].url` di tunnel-client | `http://127.0.0.1:3001/mcp` |
| API key | `FREELLMAPI_MCP_AUTHORIZATION` environment variable | `Bearer freellmapi-...` |
| Default model | FreeLLMAPI `MCP_INFERENCE_DEFAULT_MODEL` | `auto`, id model, atau `auto:<profile>` |

1. Nyalakan permukaan MCP seperti di atas. Bila perlu, tetapkan model default sebelum memulai
   FreeLLMAPI:

    ```bash
   MCP_INFERENCE_DEFAULT_MODEL=auto
   MCP_INFERENCE_TIMEOUT_MS=120000
   ```

2. Salin [`examples/chatgpt/tunnel-client.yaml.example`](../../../examples/chatgpt/tunnel-client.yaml.example)
   di luar repositori atau ke file lokal yang diabaikan, ganti `tunnel_id` non-rahasia,
   dan berikan kedua rahasia hanya lewat lingkungan proses. Variabel FreeLLMAPI berisi
   nilai header HTTP lengkap, termasuk `Bearer `:

    ```powershell
   $env:CONTROL_PLANE_API_KEY = '<OpenAI tunnel runtime key>'
   $env:FREELLMAPI_MCP_AUTHORIZATION = 'Bearer <FreeLLMAPI unified key>'
   tunnel-client doctor --profile-file .\tunnel-client.yaml --explain
   tunnel-client run --profile-file .\tunnel-client.yaml
   ```

    ```bash
   export CONTROL_PLANE_API_KEY='<OpenAI tunnel runtime key>'
   export FREELLMAPI_MCP_AUTHORIZATION='Bearer <FreeLLMAPI unified key>'
   tunnel-client doctor --profile-file ./tunnel-client.yaml --explain
   tunnel-client run --profile-file ./tunnel-client.yaml
   ```

3. Di ChatGPT, nyalakan **Settings → Security and login → Developer mode**. Buka direktori Plugins,
   buat plugin mode developer, pilih **Tunnel**, dan pilih tunnel id. Tinjau tool yang terdeteksi sebelum menyimpan. Mulai dari `healthcheck`; pakai
   `ask_freellmapi` untuk inferensi dan `list_models` saat memilih model eksplisit.

Header MCP statis tunnel hanya dikirim ke origin FreeLLMAPI yang dikonfigurasi. Jangan
taruh salah satu kunci API di file YAML, URL MCP, tangkapan layar, log, atau commit.
Deploy plugin publik adalah model keamanan yang berbeda dan butuh endpoint HTTPS publik yang stabil plus autentikasi yang dibutuhkan ChatGPT; tunnel pribadi di atas adalah jalur local-first.

FreeLLMAPI local-first dan single-user secara desain. Kunci provider Anda tetap di
basis data SQLite Anda, terenkripsi di disk, dan permintaan pergi dari mesin Anda ke
provider upstream yang Anda aktifkan.

## Autocomplete ghost-text VS Code (Continue)

FreeLLMAPI mengekspos `/v1/completions` untuk klien autocomplete editor yang mengirim permintaan prompt/suffix OpenAI legacy. Contoh konfigurasi Continue:

```yaml
models:
  - name: FreeLLMAPI Autocomplete
    provider: openai
    model: auto
    apiBase: http://localhost:3001/v1
    apiKey: freellmapi-your-unified-key
    useLegacyCompletionsEndpoint: true
    roles:
      - autocomplete
```

## Context Handoff

Bila FreeLLMAPI berpindah model di tengah percakapan (kuota, rate limit, cooldown), model baru tidak tahu ia mengambil alih tugas milik model lain. **Context handoff** menambahkan satu pesan `system` ringkas ke permintaan keluar yang memberi tahu model baru persis itu:

```
FreeLLMAPI context handoff:
You are taking over an ongoing conversation from another model (groq:llama-3 → google:gemini-flash).
Continue the user's task using the conversation context already provided in this request.
Do not restart the task, re-ask already answered setup questions, or discard prior tool results.
Respect the user's latest message as the highest-priority instruction.

Recent session summary:
User: …
Assistant: …
```

**Aktifkan di `.env`:**

```env
FREELLMAPI_CONTEXT_HANDOFF=on_model_switch
```

**Cara kerjanya:**

- Pesan per sesi disimpan di memori (TTL: 3 jam).
- Hanya disuntikkan bila model terpilih berubah untuk kunci sesi tertentu.
- Tidak disuntikkan pada permintaan pertama, kelanjutan model yang sama, atau bila pesan handoff sudah ada.
- Kunci sesi: header `X-Session-Id` bila ada, selain itu SHA-1 dari pesan user pertama (sama seperti sesi lengket).
- Penyimpanan hanya di memori. Tidak ditulis ke disk atau log.

> **Penting:** Context Handoff meningkatkan kebersamaan untuk percakapan yang merute lewat FreeLLMAPI. Ia tidak dapat memulihkan keadaan tersembunyi internal provider atau pesan yang tidak pernah dikirim ke proxy.
