[English](../../en/api/01-rest-api.md) · **Bahasa Indonesia**

# Referensi API

[← Back to README](../README.md) · [Documentation index](../README.md)

Klien apa pun yang kompatibel OpenAI bekerja (termasuk klien Anthropic / Claude — lihat [Anthropic / Claude clients](#anthropic--claude-clients)). Base URL `http://localhost:3001/v1`, kunci seragam dari halaman Keys dashboard. Viewer OpenAPI interaktif yang mencakup semua endpoint proxy dilayani pada `GET /v1/docs`; spesifiksinya ada di `GET /v1/openapi.json`.

- [Chat completions](#chat-completions)
- [Routing strategies (`auto:*`)](#routing-strategies-auto)
- [Model listing](#model-listing)
- [Streaming](#streaming)
- [Tool calling](#tool-calling)
- [Gemini Google Search grounding](#gemini-google-search-grounding)
- [Native Gemini API](#native-gemini-api)
- [Ollama emulation](#ollama-emulation)
- [Revocable URL tokens](#revocable-url-tokens)
- [Vision / image input](#vision--image-input)
- [Document attachments](#document-attachments)
- [Images, video & text-to-speech](#images-video--text-to-speech)
- [Fusion (multi-model synthesis)](#fusion-multi-model-synthesis)
- [Response headers](#response-headers)
- [Embeddings](#embeddings)
- [Anthropic / Claude clients](#anthropic--claude-clients)
- [Usage API (`GET /v1/usage`)](#usage-api-get-v1usage)
- [Free-tier budget API](#free-tier-budget-api)
- [Backups API](#backups-api)

## Chat completions

**Python**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="freellmapi-your-unified-key",
)

resp = client.chat.completions.create(
    model="auto",  # let the router pick; or specify e.g. "gemini-2.5-flash"
    messages=[{"role": "user", "content": "Summarise the fall of Rome in one sentence."}],
)
print(resp.choices[0].message.content)
print("Routed via:", resp.headers.get("x-routed-via"))
```

**curl**

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

## Routing strategies (`auto:*`)

`auto` biasa mengikuti rantai fallback aktif Anda. Tambahkan sufiks untuk menyoroti satu permintaan saja — tanpa perubahan dashboard:

- `auto:smart` — utamakan model dengan keintelaman tertinggi
- `auto:fast` — utamakan kecepatan terukur (throughput dan waktu sampai byte pertama)
- `auto:cheap` — berorientasi anggaran; saat ini sama persis dengan campuran `balanced` (semua dalam pool sudah gratis)
- `auto:reliable` — utamakan tingkat keberhasilan terakhir
- `auto:balanced` — campuran default (keandalan dulu, kecepatan dan keintelaman membagi sisanya)

Strategi ini meranking **semua model yang diaktifkan**, mengabaikan urutan rantai Anda. Sinonim umum juga terselesaikan (`auto:fastest`, `auto:speed`, `auto:smartest`, `auto:cheapest`, `auto:budget`, …), dan seluruh string model tidak peka huruf besar-kecil.

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto:fast",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

`auto:<profile-name>` merute lewat rantai profil bernama alih-alih rantai aktif, sehingga alat berbeda bisa memakai rantai berbeda melalui kunci yang sama:

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto:coding",
    "messages": [{"role": "user", "content": "Write a binary search in Rust."}]
  }'
```

Nama profil yang tidak dikenal mengembalikan `400` yang jelas alih-alih diam-diam jatuh kembali. Profil yang dinamai seperti strategi di atas menang atasnya: dengan profil bernama `reliable`, `auto:reliable` memakai profil itu. Profil adalah rantai fallback bernama (lihat [Features](../../../README.md#features)) — buat dan pindahkan dari dashboard; yang aktif dipakai `auto` biasa.

## Model listing

`GET /v1/models` mendaftar seluruh katalog, termasuk model yang belum bisa Anda panggil, sehingga klien bisa menampilkan apa yang ada sekaligus apa yang terhubung. `?available=true` (alias `?connected=true`, `?ready=true`) mempersempit ke model yang bisa melayani permintaan sekarang.

Setiap entri katalog juga membawa `execution_status`, jawaban langsung untuk "apakah permintaan akan bekerja sekarang":

- `ready` — minimal satu kunci bisa benar-benar melayani: diaktifkan, sehat atau belum diprobekikan, tidak dibatasi dari model ini, bukan dalam cooldown rate limit, dan berada di dalam jendela rate dan token-nya. Kunci dengan `status` masih `unknown` dihitung siap, karena pemakaian prototipe bersifat lambat dan kunci segar bisa dipakai selama belum ada yang menyatakan lain.
- `needsKey` — model dinonaktifkan, atau tidak ada kunci aktif yang cocok sama sekali.
- `exhausted` — kunci cocok dengan model tapi semuanya diblokir saat ini, sehingga permintaan akan gagal langsung. Ini keadaan yang dihasilkan ledakan 429, dan hilang sendiri begitu cooldown habis.

`?execution_status=ready` (juga `needsKey`, `exhausted`; dicocokkan tanpa peka huruf) mempersempit baris katalog ke satu status, sehingga agen bisa meminta model yang bisa dipanggil tanpa membaca seluruh daftar. Nilai yang tidak dikenali menyaring tidak ada. Seperti `?available=`, filter hanya berlaku untuk baris katalog: `auto`, `fusion`, dan rantai `auto:<profile>` adalah entri router, bukan model dengan kunci sendiri, dan selalu dicantumkan.

```bash
curl "http://localhost:3001/v1/models?execution_status=ready" \
  -H "Authorization: Bearer freellmapi-your-unified-key"
```

### Menyaring berdasarkan kemampuan

Filter-filter ini menggabungkan satu sama lain dan dengan yang di atas:

| Parameter | Menyimpan baris katalog |
|---|---|
| `min_context=<tokens>` | yang `context_window`-nya minimal sebesar ini; baris dengan jendela yang tak diketahui dikeluarkan |
| `supports_tools=true\|false` | yang mendukung atau tidak mendukung pemanggilan tool |
| `supports_vision=true\|false` | yang menerima atau tidak menerima gambar |
| `platform=<slug>` | yang disediakan provider ini, mis. `groq` |

Setiap entri katalog membawa nilai-nilai yang dicocokkan pada: `context_window`, `supports_tools`, `supports_vision` dan `platforms`. Nilai yang salah format, seperti `min_context=200k`, mengembalikan `400` yang menyebut parameter. Entri router dicantumkan seperti di atas.

```bash
curl "http://localhost:3001/v1/models?execution_status=ready&supports_tools=true&min_context=200000" \
  -H "Authorization: Bearer freellmapi-your-unified-key"
```

### Mencantumkan hanya model siap secara default

Beberapa klien, seperti Open WebUI, mengambil `/v1/models` tanpa parameter kueri, sehingga mereka tidak bisa meminta `ready` sendiri. Nyalakan **Settings > General > Only list models that can run now** agar itu default untuk setiap permintaan daftar yang tidak menyebut filter (`execution_status`, `available`, `connected` atau `ready`). Nonaktif pada instalasi baru. Bila diaktifkan:

- Baris katalog adalah yang `ready`, dikurangi model yang dihentikan di upstream bila sakelarnya masih mati. Model kembali di refresh berikutnya setelah cooldown berakhir; tidak ada cache.
- `auto` dan `fusion` dicantumkan hanya bila rantai aktif punya model siap, dan masing-masing `auto:<profile>` hanya bila rantai itu punya.
- Alias keluarga Claude (`claude-sonnet-4-5`, `claude-haiku-4-5`, ...) aturannya biasa dan tetap dicantumkan selama ada model dengan kunci, karena Claude Desktop dan Claude Code menemukan gateway lewat mereka. Mereka merute seperti `auto`.
- Bila tidak ada model dengan kunci sama sekali, daftar kosong.
- Daftar berbentuk Anthropic (permintaan dengan header `anthropic-version`) mengikuti aturan yang sama. `GET /v1/models/{id}`, `/v1/codex/models`, daftar Ollama dan Gemini serta dashboard tidak terpengaruh.

Sebuah permintaan tetap bisa memilih filternya sendiri. `?execution_status=all` (atau nilai yang bukan status) mengembalikan katalog penuh dengan setting itu on. Filter kemampuan tidak dihitung sebagai filter semacam itu: dengan setting on, `?supports_tools=true` menampilkan model siap yang mendukung tool.

### Mencantumkan tiap provider terpisah

Satu nama seperti `llama-3.3-70b` mencakup setiap provider yang melayani model itu. Klien yang menampilkan daftar datar, seperti Open WebUI atau Hermes, lalu tidak bisa memilih provider. Nyalakan **Settings > General > List models per provider** untuk menambah satu baris lagi per provider, mis. `groq:llama-3.3-70b` dan `openrouter:llama-3.3-70b`. Endpoint kustom juga dapat handle-nya: `custom:llama-3.3-70b#relay-a.example.com-v1`. Nonaktif pada instalasi baru.

Permintaan untuk salah satu nama itu hanya pergi ke provider tersebut dan tidak fail over ke yang lain. Baris biasa tetap di daftar, dan setiap filter di atas juga berlaku untuk baris baru. `?provider_qualified=true` atau `?provider_qualified=false` memilih untuk satu permintaan, apa pun settingnya. Daftar Anthropic, Gemini, Ollama dan Codex tidak terpengaruh.

## Streaming

```python
stream = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Stream me a haiku about SQLite."}],
    stream=True,
)
for chunk in stream:
    if not chunk.choices:  # the last chunk carries only `usage`
        continue
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

Setiap stream berakhir dengan satu chunk usage yang punya `choices: []`, juga bila permintaan tidak menyetel `stream_options.include_usage`. Lewati chunk dengan daftar `choices` kosong, seperti di atas, atau baca `chunk.usage` darinya.

## Tool calling

Kirim `tools` dan `tool_choice` bergaya OpenAI; respons asisten berputar kembali lewat proxy persis seperti API OpenAI. Alur multi-langkah (asisten `tool_calls` → lanjutan peran `tool` → jawaban akhir) berjalan di setiap provider yang bisa dicapai router.

```python
tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Get current weather for a city.",
        "parameters": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"],
        },
    },
}]

# 1. Model asks for a tool call
first = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "What's the weather in Karachi?"}],
    tools=tools,
    tool_choice="required",
)
call = first.choices[0].message.tool_calls[0]

# 2. You execute the tool, feed the result back
final = client.chat.completions.create(
    model="auto",
    messages=[
        {"role": "user", "content": "What's the weather in Karachi?"},
        first.choices[0].message,
        {"role": "tool", "tool_call_id": call.id, "content": '{"temp_c": 32, "cond": "sunny"}'},
    ],
    tools=tools,
)
print(final.choices[0].message.content)
```

Bekerja juga dengan `stream=True` — Anda akan mendapat chunk `delta.tool_calls` diikuti penutup `finish_reason: "tool_calls"`. Di dalamnya, provider kompatibel OpenAI (Groq, Cerebras, Mistral, OpenRouter, HuggingFace, Cloudflare, Cohere compat) menerima permintaan yang dilewatkan; permintaan Gemini diterjemahkan ke bentuk `functionDeclarations` / `functionResponse` Google dan respons diterjemahkan kembali.

## Gemini Google Search grounding

Model Google bisa menjadikan hasil pencarian Google Live dasar jawabannya. Karena format wire OpenAI tidak bisa menyatakan itu, minta tool bernama `google_search` dan provider Google menerjemahkannya ke tool grounding native Gemini. Bisa dikirim sendirian atau bersama tool fungsi biasa Anda.

```python
resp = client.chat.completions.create(
    model="gemini-2.5-flash",  # pin a Google model so the request routes there
    messages=[{"role": "user", "content": "Who won the F1 race this weekend?"}],
    tools=[{"type": "function", "function": {"name": "google_search", "parameters": {}}}],
)
print(resp.choices[0].message.content)
```

## Web search (`POST /v1/search`)

`POST /v1/search` menjalankan kueri melalui mesin pencari yang diaktifkan (mis. Tavily, Exa, Brave Search, Outcrawl atau TinyFish) dan mengembalikan `{ query, results, provider, engine }`. `GET /v1/search/engines` mendaftarkan mereka dan apakah masing-masing bisa dipakai.

**Custom search relays (#1777).** Anda bisa mengarahkan pencarian ke relay sendiri alih-alih mesin katalog: di dashboard, buka **Keys → Add key → Custom provider** dan pilih **Web search**, atau daftarkan dengan `POST /api/media/custom` dan `modality: "search"`, memberi `baseUrl` relay, id `model`, dan `apiKey` opsional (lewati untuk relay lokal tanpa kunci). Relay berbentuk wire Tavily — `POST {base_url}/search` dengan `{ query, max_results }` — dan mengembalikan `{ results: [{ title, url, content, score? }] }`. Relay terdaftar dicoba sebelum semua mesin katalog, jadi relay yang berjalan selalu menjawab lebih dulu; relay mati fail over ke mesin katalog sama seperti kegagalan mesin apa pun.

## Decisions (`POST /v1/decisions`, `POST /v1/systemone`)

Model keputusan menjawab pertanyaan bertyped tentang `state` alih-alih menghasilkan teks. Kirim `{ model?, state, questions: { <id>: { type, instructions, criteria? } } }`, dengan `type` adalah `choice`, `noul` (ya/tidak) atau `score`. Jawabannya `{ object: "decision", model, provider, answers: { <id>: … }, usage }`. `/v1/systemone` adalah endpoint yang sama dengan nama System One. `GET /v1/decisions/models` mendaftar model-modelnya.

**Custom decision endpoints (#1777, #2148).** Anda bisa mengarahkan keputusan ke server sendiri: di dashboard, buka **Keys → Add key → Custom provider**, pilih **Decision**, dan set **Format**; atau daftarkan dengan `POST /api/media/custom`, `modality: "decision"`, `baseUrl` server, id `model`, `apiKey` opsional, dan `decisionFormat`:

- `"decide"` (default, dan yang dipakai setiap endpoint ditambahkan sebelum #2148): `POST {base_url}/decide` dengan `{ model, prompt, choices, context }`, satu panggilan per pertanyaan, dijawab dengan `{ decision, confidence?, reasoning? }`.
- `"systemone"`: `POST {base_url}/systemone` dengan `{ model, state, questions }`, semua pertanyaan dalam satu panggilan, dijawab dengan `{ model?, answers, usage? }` dalam bentuk yang sama seperti endpoint ini mengembalikan. Gunakan untuk server llama.cpp, Ollama (0.35.0 dan kemudian) dan model keputusan LM Studio, atau untuk merantai ke FreeLLMAPI lain. Untuk LM Studio, base URL-nya `http://localhost:1234/v1`.

Jawaban dihitung hanya bila berhasil diparse sebagai keputusan dalam format terpilih. HTTP 200 dengan hal lain (LM Studio menjawab route yang tidak dilayannya dengan 200 dan body error) fail over ke model keputusan berikutnya, dan error menyatakan untuk memeriksa base URL atau beralih format. Pemeriksaan kunci mengirim keputusan satu pertanyaan yang sama: endpoint yang hanya melayani keputusan tampak gagal dengan pesan itu; endpoint yang juga melayani model chat mempertahankan statusnya dan menampilkan pesan di bawah kunci. Formulir yang disubmit tanpa `decisionFormat` mempertahankan format tersimpan model yang sudah tercatat. Lihat [Keyless decisions and typed extraction](../../decision-extraction.md) untuk detail `/decide`.

## Native Gemini API

SDK Gemini dan Gemini CLI dapat memakai permukaan `/v1beta` native:

- `GET /v1beta/models`
- `GET /v1beta/models/{model}`
- `POST /v1beta/models/{model}:generateContent`
- `POST /v1beta/models/{model}:streamGenerateContent` (`?alt=sse` untuk Gemini CLI)
- `POST /v1beta/models/{model}:countTokens`

```bash
curl "http://localhost:3001/v1beta/models/gemini-2.5-flash:generateContent" \
  -H "x-goog-api-key: freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"hello"}]}]}'
```

Nama model Gemini seperti `gemini-2.5-flash` dipecahkan lewat peta keluarga Gemini (Keys → Gemini model mapping) alih-alih katalog langsung, sehingga mereka merute ke Auto atau model katalog yang dipetakakan per keluarga. Id katalog pun bisa dipakai apa adanya.

Kunci profil klien (`sk-cp-…`) juga mengautentikasi rute generate/stream `/v1beta`, dengan prompt yang dipaksakan disuntikkan di depan `systemInstruction`.

`contents` teks, data inline, pemanggilan/pembalikan fungsi, instruksi sistem, deklarasi fungsi, output JSON terstruktur, kontrol generasi, dan anggaran berpikir diterjemahkan ke pipeline chat/failover internal yang sama. Autentikasi Bearer juga berfungsi. Parameter query `?key=` Gemini hanya diterima di bawah `/v1beta`; lebih baik memakai header karena kredensial URL bocor ke riwayat dan log.

## Ollama emulation

Permuasaan Ollama opsional mengimplementasikan tags, chat, generate, show, version, embed,
dan embedding legacy di bawah `/api/*`. Streaming NDJSON kompatibel Ollama.
Defaultnya `off`; pilih `open-loopback` atau `key-required` di
**Keys → Agents**. open-loopback memeriksa peer socket langsung, sehingga akses LAN desktop
tidak bisa diam-diam mengubahnya menjadi endpoint LAN tanpa autentikasi.

Dashboard juga menguasai `/api/embeddings`. Permintaan dengan sesi dashboard
valid berlanjut ke handler dashboard; permintaan lain di path yang persis
sama diperlakukan sebagai embedding legacy Ollama dan mengikuti kebijakan emulasi.

## Revocable URL tokens

Klien tanpa header bisa memirsa model, chat completions, Responses, dan
chat/tags gaya Ollama di bawah `/v1/t/{token}/…`. Token ini acak,
disimpan hanya sebagai hash, dapat dicabut terpisah, dan bukan kunci seragam.
Buat/cabutnya di **Keys → Agents**.

Anggap ini sensitif tetap: URL sering tersimpan oleh riwayat shell,
reverse proxy, riwayat browser, dan telemetry. Pencabutan segera.

## Vision / image input

Kirim gambar dengan blok konten `image_url` OpenAI standar (URL `data:` base64 atau URL `http(s)`). Bila permintaan memuat gambar, router membatasi diri pada **model yang mampu vision** dan mengabaikan model teks. Model vision diberi lencana **Vision** di halaman Fallback Chain; daftar saat ini mencakup Gemini (2.5 / 3.x), Llama 4 Scout/Maverick (Groq, NVIDIA), GLM-4.6V Flash (Z.ai), Nemotron Nano 12B VL (OpenRouter), dan GPT-4o / GPT-4.1 GitHub.

```python
resp = client.chat.completions.create(
    model="auto",  # auto-routes to a vision model
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "What's in this image?"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,<...>"}},
        ],
    }],
)
print(resp.choices[0].message.content)
```

Bila tidak ada model mampu vision yang diaktifkan di Fallback Chain Anda, permintaan gambar mengembalikan `422` yang jelas (`code: "no_vision_model"`) alih-alih diam-diam membuang gambarnya. `/v1/responses` juga menerima gambar, sebagai bagian `input_image` dengan `image_url` (URL https atau data URL base64). Referensi `file_id` Files API mengembalikan `422` (`code: "unsupported_image_input"`).

## Document attachments

Blok konten `document` Anthropic diterima di `/v1/messages` bila sumbernya sudah berupa teks:

```json
{"type": "document", "title": "contract.txt",
 "source": {"type": "text", "media_type": "text/plain", "data": "PAYMENT TERMS: net 30."}}
```

Sumber `text` dan `content` disisipkan ke prompt, dibungkus fence bertag dengan hash isi dokumen sehingga model bisa membedakan materi kutip dari instruksi Anda. Tag diturunkan dari konten, bukan diacak, sehingga lampiran yang diulang menjaga prefix prompt tetap stabil dan tetap bisa di-cache.

**Sumber biner — `base64` (PDF, DOCX, XLSX…) dan `url` — mengembalikan `400`.** Tidak ada provider di pool yang menerimanya, dan tidak ada konverter lokal, jadi jawaban jujur adalah menolak: meneruskan permintaan akan membuang lampiran dan menghasilkan jawaban percaya diri tentang dokumen yang tidak pernah dilihat model. Penolakan terjadi sebelum routing, jadi tidak memborong kuota provider. Kirim teks yang diekstraksi saja.

Sumber `url` ditolak, bukan diambil atas nama Anda; membuat proxy mengunduh URL sembarangan akan menjadikannya perpindah permintaan untuk apa pun yang disebut klien.

## Images, video & text-to-speech

`POST /v1/images/generations`, `POST /v1/videos/generations`, dan `POST /v1/audio/speech` merute ke provider yang melayani model media. Gambar dan speech juga menerima endpoint media OpenAI-compatible kustom; video tidak. Telusuri dan nyalakan/tongkat di tab **Models → Image / Video / Audio** dashboard.

Generasi gambar juga mengedit gambar. Kirim field `image` bersama prompt: satu string, atau array 1 sampai 4 string. Setiap string adalah gambar base64, URL `data:`, atau URL `https://`. Ini perluasan endpoint generations. Gateway tidak punya multipart `POST /v1/images/edits` OpenAI, jadi `images.edit()` SDK OpenAI tidak bekerja; kirim JSON ke `/v1/images/generations` alih-alih:

```bash
curl http://localhost:3001/v1/images/generations \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"make the sky orange","image":"https://example.com/photo.png","response_format":"b64_json"}'
```

- Hanya provider yang menerima gambar sumber yang mendapat permintaan edit: model Cloudflare FLUX.2 (hingga 4 gambar, masing-masing 512x512 atau lebih kecil, dikirim sebagai `input_image_0` sampai `input_image_3`) dan AI Horde (1 gambar, dikirim sebagai `source_image` dengan `source_processing: "img2img"`). Gateway tidak pernah mengirim edit ke provider text-to-image, karena provider itu akan mengabaikan gambarnya.
- Gambar harus PNG, JPEG, atau WebP. Gateway membaca tipe dari bytes, bukan dari URL `data:` atau header `Content-Type`. Batasnya 8 MB per gambar dan 16 MB untuk semua gambar bersama.
- URL `https://` diunduh gateway. URL diperiksa pada setiap redirect, dan alamat loopback, pribadi, link-local, serta metadata cloud ditolak, juga ketika `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS` tidak diset. URL `http://` ditolak.
- Field `mask` (satu string, bentuk yang diterima sama dengan `image`) melakukan inpaint: hanya area yang di-mask yang diulang pewarnaan. `mask` butuh `image`, dan hanya AI Horde yang menerima mask (dikirim sebagai `source_mask` dengan `source_processing: "inpainting"`); permintaan bermask tidak pernah pergi ke provider text-to-image atau edit tanpa mask. Di mask, area putih diulang pewarnaan dan area hitam dipertahankan. AI Horde adalah antrean sukarela, jadi permintaan bermask bisa memakan sampai 20 menit: naikkan timeout klien Anda, dan tambahkan kunci AI Horde gratis untuk posisi antrean yang lebih baik.
- Error: gambar buruk, unduhan yang ditolak atau gagal, `mask` tanpa `image`, atau `model` yang dipetakan tidak bisa mengedit mengembalikan `400`. Bila tidak ada provider yang bisa mengedit dengan kunci yang bisa dipakai, responsnya `503`.
- `response_format` berperilaku sama untuk edit seperti untuk generasi.

Generasi gambar menerima `response_format`, dan setiap item di `data` selalu punya field yang Anda minta:

- `"b64_json"`: setiap item punya `b64_json`. Bila provider hanya mengembalikan URL, gateway mengunduh gambarnya (pemeriksaan URL pada setiap redirect, batas 16 MB, timeout 60 detik) lalu mengenkodnya. Bila unduhan gagal, provider berikutnya dicoba.
- `"url"`, atau tanpa `response_format` (default OpenAI): setiap item punya `url`. Bila provider hanya mengembalikan base64, `url` adalah URL `data:image/png;base64,...` (tipe MIME diambil dari bytes gambarnya). URL provider dikirim apa adanya. URL provider bisa kedaluwarsa, jadi minta `b64_json` bila Anda perlu menyimpan gambarnya.

Gateway tidak menghapus field yang provider kembalikan. Sebuah item bisa punya baik `url` maupun `b64_json`; gambar base64 yang dikirim sebagai `url` membuat respons sekitar dua kali lebih besar.

Generasi video dilayani platform di `VIDEO_PLATFORMS`: **`pollinations`**, **`huggingface`**, **`novai`**, **`varosity`** dan **`apify`**. Itu menerima body JSON dengan `prompt`, `model` opsional (`auto` default), dan opsi `duration`, `aspect_ratio`, `image`, `seed`, dan `audio` yang bergantung provider. Pekerjaan video berjalan menit, jadi seluruh permukaan **dibatasi timeout 5 menit** (`VIDEO_FETCH_TIMEOUT_MS`); bila provider belum selesai saat itu, permintaan mengembalikan `504`. Klien yang terputus mid-generation dideteksi lewat event `close` socket, yang membatalkan pekerjaan sehingga gateway tidak terus mem-poll (dan fail over ke provider kedua) untuk respons yang tidak ada yang menunggu.

Model HuggingFace merute lewat **antrean fal** (`router.huggingface.co/fal-ai/…`): permintaan dikirim sebagai pekerjaan berantre, dipoll setiap 500 ms sampai `COMPLETED`, lalu URL video hasilnya diunduh dan dialirkan kembali. Model Pollinations diminta langsung. Responsnya video yang dihasilkan sebagai data biner (MP4 default) dengan header respons `X-Provider` dan `X-Model`:

```bash
curl http://localhost:3001/v1/videos/generations \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","prompt":"a sunrise over a quiet lake","duration":6}' \
  --output video.mp4
```

## Fusion (multi-model synthesis)

Minta model virtual `fusion` dan router menyebarkan prompt Anda ke panel banyak model gratis secara paralel, lalu model judge menyintesiskan satu jawaban dari draft-draftnya. Panel, judge, dan strategi dapat dikonfigurasi di halaman **Fusion** dashboard atau per permintaan lewat field `fusion`; setiap sub-panggilan melewati routing, kuota, dan analitik normal.

`fusion.quorum` menghentikan tunggu untuk model lambat. Dengan `{"model": "fusion", "fusion": {"k": 3, "quorum": 2}}` router meminta tiga model, memakai dua jawaban baik yang pertama, dan membatalkan yang ketiga, yang dilaporkan dengan status `aborted`. Tanpa itu, Fusion menunggu semuanya. Permintaan dengan tool mengabaikannya.

Judge tidak pernah menggagalkan permintaan. Judge yang dipetakkan dicoba dulu; bila gagal atau lambat, judge lanjut di rantai fallback normal. Setiap percobaan judge punya batas waktu singkat, sehingga model lambat segera dilewati. Bila tidak ada judge yang menjawab dalam waktu, Anda mendapat jawaban panel tunggal terbaik. Batasnya adalah kunci pengaturan, dalam milidetik:

| Key | Default | Meaning |
|---|---|---|
| `fusion_judge_first_token_ms` | `30000` | Percobaan judge yang di-stream dan tidak mengirim apa pun selama ini dilewati. Setelah jawaban mulai, stream yang berhenti selama ini berakhir dengan teks yang sudah dikirim. |
| `fusion_judge_attempt_ms` | `60000` | Percobaan judge tanpa stream harus selesai dalam waktu ini. |
| `fusion_judge_budget_ms` | `90000` | Total waktu semua percobaan judge sebelum teks pertama. Setelah itu, jawaban panel terbaik dikembalikan. |

## Header respons

Setiap respons membawa header `X-Routed-Via: <platform>/<model>` sehingga Anda bisa melihat provider yang benar-benar melayani panggilan masing-masing. Bila permintaan berpindah antar-provider, Anda juga akan melihat `X-Fallback-Attempts: N` dan `X-Fallback-Trail`, yang menyebut setiap hop yang gagal dan alasannya:

```
X-Fallback-Attempts: 2
X-Fallback-Trail: groq/llama-3.3-70b key1=rate_limited; google/gemini-2.5-flash key2=timeout
```

`X-Fallback-Detail` menambahkan apa yang **dikurangi** masing-masing hop itu, yaitu bagian yang tidak bisa direkonstruksi dari trail — permintaan yang selesai dalam 40 dtk terbaca sama, entah satu provider macet 39 dtk atau empat gagal cepat:

```
X-Fallback-Detail: groq/llama-3.3-70b key1=rate_limited t=0+39000ms msg=Groq API error 429: rate limit; google/gemini-2.5-flash key2=timeout t=39000+12ms
```

`t=<start>+<duration>ms` adalah offset dari awal rantai fallback dan berapa lama hop itu berjalan. `msg=` adalah error provider, teredaksi dan dipotong; ia selalu terakhir dalam setiap catatan, dan titik semikolon di dalamnya diubah jadi koma sehingga `; ` tetap penanda pemisah yang tidak ambigu.

Header detail **nonaktif secara default** — ia menaruh waktu tiap hop dan teks error provider pada respons. Nyalakannya dengan `FALLBACK_DETAIL_HEADER=1` atau kunci pengaturan `expose_fallback_detail_header`, yang lebih mendahului. Keduanya menampilkan maksimal sepuluh hop, lalu penanda `; +N more`.

Hanya hop yang sudah **gagal** yang muncul. Hop yang benar-benar melayani permintaan Anda dicatat setelah responsnya selesai — setelah JSON dikirim, atau setelah stream ditutup — sehingga durasinya belum ada saat header masih terbuka. Pakai `X-Routed-Via` untuk melihat provider mana yang itu.

Header HTTP hanya membawa ASCII yang bisa dicetak, jadi id model dengan karakter di luar rentang itu (nama Tionghoa dari katalog relay, misalnya) dientiks di header — jalankan nilainya lewat `decodeURIComponent` (atau `urllib.parse.unquote`) untuk membacanya kembali.

Cache respons opsional dapat dikatur per permintaan dengan `X-FreeLLM-Cache: on|off` — LRU in-memory kecocokan persis untuk permintaan identik, termasuk stream (cache stream memutar ulang SSE yang tersimpan apa adanya) (kunci SHA-256 kanonik atas permintaan penuh, gerbang TTL dan suhu, statistik token tersimpan di dashboard). Nonaktif secara default; cache cache tidak memakai kuota provider apa pun.

Bila [kompresi prompt](../compression/01-compression-pipeline.md) diaktifkan, `X-FreeLLM-Compress: off|on|lossless|standard|aggressive` dapat mematikkan atau menurunkan mode yang dikonfigurasi untuk satu permintaan. Ia tidak dapat menaikkan mode operator. Respons melaporkan mode efektif dan penghematan perkiraan, mis. `X-FreeLLM-Compress: standard; saved~=1840`.

`X-FreeLLM-Task-Type: code|chat|auto` memberi tahu router jenis turn ini, agar dapat memindahkan bobot routing: `code` menukar sebagian bobot kecepatan untuk keintelaman (jawaban salah lebih mahal daripada jawaban lambat), `chat` sebaliknya. Ini preferensi lunak saja — gerbang kemampuan, rantai failover, dan katalog model tidak tersentuh, dan pergeserannya 30% satu sumbu secara default. Default-nya `auto`: permintaan bertuliskan tool dan pesan bertanda marker kode yang tak ambigu (blok fence, deklarasi, kerangka stack, rujukan `file.ts:214`) diperlakukan sebagai `code`, dan sisanya mempertahankan bobot preset persis seperti dikonfigurasi. Strategi routing `fastest`, `reliable`, dan `custom` mengabaikan header itu — itu pilihan operator eksplisit soal posisi pada sumbu itu.

Seberapa jauh pergeserannya bisa diatur operator: `GET /api/settings/task-weight-share` membaca fraksi saat ini dan `PUT /api/settings/task-weight-share` dengan `{"share": 0..1}` menetapkannya (default `0.3`). `0` mematikan bias sambil header tetap diterima, dan `null` mengosongkan pengaturan itu kembali ke default. Berlaku pada permintaan berikutnya, tanpa restart.

## Embeddings

`/v1/embeddings` kompatibel OpenAI, dengan satu perbedaan sengaja dari routing chat: **failover tidak pernah melintasi model.** Vektor dari model berbeda hidup di ruang yang tidak cocok — beralih diam-diam akan merusak semua penyimpan vektor yang dibangun di atas proxy. Jadi embeddings merute berdasarkan **keluarga** (identitas model satu + dimensi), dan failover hanya berjalan melintasi provider yang melayani keluarga yang sama.

```python
resp = client.embeddings.create(
    model="auto",          # default family; or a family name like "bge-m3"
    input=["the quick brown fox", "pack my box with five dozen liquor jugs"],
)
print(len(resp.data), "vectors of", len(resp.data[0].embedding), "dims")
```

```bash
curl http://localhost:3001/v1/embeddings \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "auto", "input": "hello world"}'
```

`model` menerima `auto` (keluarga default yang dikonfigurasi), nama keluarga, atau id model spesifik provider (yang diterjemahkan ke keluarganya). Keluarga yang tersedia:

| Family (`model`) | Dims | Providers (failover order) |
| --- | --- | --- |
| `gemini-embedding-001` *(default)* | 3072 | Google |
| `embed-v4.0` | 1536 | Cohere |
| `bge-m3` | 1024 | Cloudflare → Hugging Face |
| `qwen3-embedding-0.6b` | 1024 | Cloudflare |
| `nv-embedqa-e5-v5` | 1024 | NVIDIA |
| `llama-nemotron-embed-1b-v2` | 2048 | NVIDIA |
| `llama-nemotron-embed-vl-1b-v2` | 2048 | NVIDIA → OpenRouter |
| `embeddinggemma-300m` | 768 | Cloudflare |

Katalog yang disinkronkan menambahkan model dan provider lagi ke daftar ini. Dua di antaranya memakai kunci yang mungkin sudah Anda miliki untuk chat:

- **Mistral**: `mistral-embed` (1024) dan `codestral-embed` (1536). `codestral-embed` juga menerima `dimensions`, mis. `"dimensions": 512`; `mistral-embed` hanya satu ukuran.
- **OVH AI Endpoints**: `bge-m3` (1024), `Qwen3-Embedding-8B` (4096) dan `bge-multilingual-gemma2` (3584), masing-masing hanya pada ukuran aslinya. Tambahkan kunci OVH untuk pemakaian biasa: tanpa kunci itu, OVH menjawab satu pemanggilan embedding per model dan per kalender per alamat IP, lalu `429` (dicek 28 Desember 2026).

`input_type` opsional. Model asimetris (NVIDIA NeMo Retriever, endpoint kustom yang terdaftar dengan jenis input) mengenkode kueri dan dokumen di ruang yang berbeda: kirim `"input_type": "passage"` saat mengindeks dokumen dan `"query"` saat mencari. `search_query` dipetakan ke `query`; `document` dan `search_document` dipetakan ke `passage`. Nilai lain diabaikan, dan model simetris tidak pernah menerima field ini. Tanpa itu, NVIDIA mendapat `query` dan endpoint kustom mendapat nilai tersimpannya.

Keluarga default, tombol per provider, dan prioritas berada di halaman **Models → Embeddings** dashboard. Pilih keluarga Anda sekali dan pertahankannya untuk penyimpan vektor tertentu — itu inti dari model keluarga.

## Anthropic / Claude clients

FreeLLMAPI juga berbicara Messages API Anthropic, sehingga apa pun yang dibangun untuk Claude — termasuk **Claude Code** dan SDK Anthropic resmi — dapat dijalankan terhadap pool gratis Anda. Arahkan klien ke **origin** server Anda (klien Anthropic menambahkan `/v1/messages` sendiri) dan autentikasi dengan kunci seragam Anda. Keduanya `x-api-key` dan `Authorization: Bearer` diterima.

```bash
curl http://localhost:3001/v1/messages \
  -H "x-api-key: freellmapi-your-unified-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

**Kunci profil klien** (`sk-cp-…`, lihat halaman Profiles dashboard) juga mengautentikasi
`/v1/messages`: sistem prompt yang di-enforce server profil disuntikkan di depan
turn `system` pemanggil, persis seperti di `/v1/chat/completions`.

Nama model Claude dipetakan ke pool gratis Anda di tab **Keys → Anthropic**: masing-masing keluarga (`default`, `opus`, `sonnet`, `haiku`) merute ke `auto` (router memilih model gratis) atau model yang Anda tetapkan. `POST /v1/messages/count_tokens` dan `GET /v1/models` yang negosiasi konten (bentuk Anthropic bila `anthropic-version` dikirim) juga diimplementasikan. Stream, prompt sistem, tool use, dan input gambar diterjemahkan melewati router yang sama seperti endpoint OpenAI.

> **Nama model Claude adalah alias routing, bukan jaminan model.** Permintaan boleh memakai nama seperti `claude-fable-5-2` atau `claude-sonnet-4-5`, tetapi nama itu hanya memilih pemetaan keluarga yang dikonfigurasi. Dengan setting default, model gratis dari pool Anda yang menulis jawaban, bukan model Claude dari Anthropic. Anda mendapat model Claude sungguhan hanya bila menambah provider yang menyediakannya dan menetapkan suatu keluarga ke di tab **Keys → Anthropic**. Bidang `model` respons Anthropic melaporkan ID model upstream yang berhasil sebenarnya. Header respons `X-Routed-Via` melaporkan `<provider>/<actual-model-id>` dan tetap berguna untuk mengidentifikasi provider. Pada respons tersimpan dengan `STREAM_KEEPALIVE_MS` aktif, event ping awal bisa mem-flush header sebelum rute terpilih, sehingga header mungkin tidak ada; field `message_start.message.model` tetap mengidentifikasi model sebenarnya. **Recent calls** di halaman **Analytics** juga mencatat provider dan model.

**Mode auto Claude Code (#1589, #2011).** Dalam mode auto, Claude Code meminta server meninjau tool call: ia mengirim field permintaan `safeguards` (tipe `dangerous_tool_use`) dengan nilai `anthropic-beta`, dan membaca `safeguard_results` dari balasan. Server Anthropic menjalankan ulasan itu. FreeLLMAPI merute ke model non-Anthropic, sehingga ulasan tidak bisa dijalankan di sini, dan FreeLLMAPI tidak menciptakan vonis.

What the gateway does:

- Menerima `safeguards` dan `anthropic-beta`, dan tidak meneruskannya ke upstream OpenAI-compatible (mereka menolak field tak dikenal).
- Bila provider mengembalikan `safeguard_results` sendiri, itu diteruskan apa adanya: tingkat teratas di balasan JSON, `message_delta.delta` di stream.
- Bila Claude Code meminta ulasan dan tidak ada provider yang menjawab, balasan memakai status "tidak didukung" eksplisit protokol, `[{"type":"dangerous_tool_use","status":{"type":"unsupported"}}]`. Ini bukan vonis. Claude Code lalu memeriksa aksinya lewat permintaan klasifikator sendiri, yang juga melewati FreeLLMAPI ke pool gratis Anda.

Claude Code tetap menampilkan pemberitahuan "tidak memenuhi syarat" dalam kasus itu, dan mengatakan bahwa rilis berikutnya menghapus fallback. Agar mode auto berjalan tanpa pengawasan, jalankan Claude Code dengan pengaturan dokumentasi Anthropic untuk gateway yang tidak bisa menjalankan ulasan sisi server:

```bash
export CLAUDE_CODE_AUTO_MODE_SERVER=0
```

Di Windows PowerShell:

```powershell
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
```

`freellmapi setup-claude` menulis ini ke `settings.json` yang dihasilkan, dan `freellmapi launch` menetapkannya kecuali shell Anda sudah mengaturnya. Dengan itu, Claude Code tidak bertanya ke server, tidak menampilkan pemberitahuan, dan memeriksa setiap aksinya lewat permintaan klasifikatornya sendiri. Pemeriksaan keamanan mode auto dan izin tetap aktif. Permintaan klasifikator itu pergi ke FreeLLMAPI dan memakai kuota provider gratis Anda; tidak dikirim ke Anthropic. Anthropic mendokumentasikan variabel itu sebagai sementara ([auto mode classifier billing](https://code.claude.com/docs/en/auto-mode-classifier-billing#make-the-session-eligible)).

**Claude Code** — arahkan ke server Anda dan jalankan:

*Di macOS / Linux (Bash):*
```bash
export ANTHROPIC_BASE_URL=http://localhost:3001
export ANTHROPIC_AUTH_TOKEN=freellmapi-your-unified-key   # NOT ANTHROPIC_API_KEY
export CLAUDE_CODE_AUTO_MODE_SERVER=0   # auto mode: see the note above
claude
```

*Di Windows (PowerShell):*
```powershell
$env:ANTHROPIC_BASE_URL="http://localhost:3001"
$env:ANTHROPIC_AUTH_TOKEN="freellmapi-your-unified-key"
$env:CLAUDE_CODE_AUTO_MODE_SERVER="0"
claude
```

> Gunakan `ANTHROPIC_AUTH_TOKEN` (mengirim sebagai Bearer), **bukan** `ANTHROPIC_API_KEY` — Claude Code memperlakukan `ANTHROPIC_API_KEY` yang diset sebagai kredensial first-party yang bertentangan dan menolak untuk start.

## Usage API (`GET /v1/usage`)

`GET /v1/usage` menjawab "apa saja yang benar-benar dikonsumsi gateway bulan ini?" dari
ledger `key_monthly_usage` yang bertahan — angka yang sama yang ditegakkan batas kunci bulanan, sehingga tidak pernah menyimpang dari yang dihitung sebuah `429 quota_exceeded`. Autentikasi dengan kunci proxy seragam Anda (sama seperti `Authorization: Bearer`
setiap rute `/v1`).

```bash
curl http://localhost:3001/v1/usage -H "Authorization: Bearer $FREELLMAPI_KEY"
```

```json
{
  "object": "usage",
  "month": "2026-10",
  "resetsAt": "2026-11-01T00:00:00.000Z",
  "requests": 152,
  "tokens": 104000000,
  "byPlatform": [{ "platform": "opencode", "requests": 90, "tokens": 80000000 }],
  "byKey": [
    { "keyId": 3, "platform": "opencode", "label": "work laptop", "enabled": true,
      "requests": 90, "tokens": 80000000, "requestCap": null, "tokenCap": 50000000 }
  ]
}
```

`byKey` adalah rincian per kunci provider — baris yang Anda butuhkan bila konfigurasi agen satu mesin menghabiskan bulan itu sementara sisanya tidak tersentuh. `requestCap`
/ `tokenCap` adalah batas dari [Batas kunci per bulan](#monthly-provider-key-budgets)
(`null` = tanpa batas); pemakaian **tidak** dibatasi di atas batasnya, sehingga sebuah kunci bisa melaporkan
melewatinya — inilah yang memicu permintaan berikutnya menjadi `429`. Kunci yang dihapus sejak bulan
dimulai dilaporkan di bawah platform `removed` tanpa batas. Hanya **kunci proxy seragam**
yang boleh memanggil rute ini; kunci profil klien dan token URL menerima `403`.

## Free-tier budget API

`GET /api/free-tier` mengembalikan anggaran tier gratis operator sebagai ringkasan bulanan **dideduksi pool**. Banyak model di satu platform berbagi pool gratis yang sama, jadi menjumlahkan label setiap model akan menghitung dua kali; endpoint ini menjumlahkan model ke pool kuota (`inferQuotaPoolKey`) dan melaporkan **satu anggaran terdokumentasi per pool** (nilai `parseBudget` terbesar yang terlihat di dalamnya), diskalakan menurut jumlah kunci yang bisa dipakai (diaktifkan + sehat/tak diprobekikan) untuk platform itu. Baris dinonaktifkan lewat rantai tetap ikut pool — mereka berbagi kuota provider yang sama — dan hanya ditandai, tidak dibuang, sehingga totalnya cocok dengan batang per-model bertumpuk di dashboard.

```json
{
  "generatedAt": "2026-08-25T12:00:00.000Z",
  "summary": {
    "poolCount": 18,
    "documentedMonthlyTokens": 7400000000,
    "creditsBasedPools": 2,
    "unpublishedPools": 3
  },
  "pools": [
    {
      "poolKey": "google::project",
      "platform": "google",
      "memberModelIds": ["gemini-3.0-flash", "gemini-2.5-flash"],
      "modelCount": 2,
      "disabledModelCount": 0,
      "keyCount": 1,
      "documentedBudget": 120000000,
      "bestLabel": "~120M",
      "kind": "documented",
      "quota": { "limit": 150000000, "remaining": 98000000, "resetAt": "2026-08-26T00:00:00.000Z", "metric": "tokens", "keyCount": 1 }
    }
  ]
}
```

- `kind` ∈ `documented` (anggaran bulanan yang bisa diparse), `credits` (berbasis kredit), atau `unpublished` (tanpa angka publik).
- `quota` membawa pengamatan langsung (batas / sisa / reset / metrik) bila provider melaporkannya; `metric` memprioritaskan `tokens` → `credits` → `neurons` → `requests`.
- Dilayani di balik sesi dashboard (`requireAuth`); bukan kunci `/v1` seragam.

## Backups API

`GET /api/backups` menyebut snapshot basis data yang diambil gateway (jadwal atau manual lewat `POST /api/backups`). Setiap backup adalah dump SQL biasa; kunci provider yang tersimpan di dalamnya tetap terenkripsi di bawah `ENCRYPTION_KEY`. Header-nya membawa **sidik fingerprint sha256** — `restore` menolak dump yang ditulis dengan `ENCRYPTION_KEY` berbeda (melaporkan `backup: <fingerprint>; server: <fingerprint>`). Tata letak di disk bertangga dengan `DUMP_FORMAT = 1`; dump format berbeda atau kunci berbeda ditolak dengan `409`. Dump dari rilis yang lebih lama dinaikkan ke mode sebelum dipulihkan: dimuat ke basis data sementara di samping dump, migrasi yang dirilis sejak lalu dijalankan di sana, dan hasilnya menggantikan baris yang hidup. Dump dari rilis yang lebih baru ditolak dengan `409`.

```json
{
  "items": [
    {
      "id": 14,
      "filename": "auto-backup-20260825-040000-a1b2c3.sql",
      "filesize": 2418688,
      "isFull": true,
      "source": "scheduled",
      "createdAt": "2026-08-25T04:00:00.000Z",
      "tables": ["api_keys", "models", "fallback_config", "settings", "..."]
    }
  ],
  "total": 14
}
```

Endpoint (semua di balik `requireAuth`):

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/backups` | Daftar terpaginasi (`?page=&pageSize=`, maksimal 200) |
| `POST` | `/api/backups` | Buat sekarang; whitelist `tables` opsional (≤ 500 nama) |
| `GET` | `/api/backups/:id/download` | Unduh dump SQL |
| `POST` | `/api/backups/:id/restore` | Pulihkan ke DB hidup (menolak kunci atau format yang tidak cocok, atau dump dari rilis yang lebih baru) |
| `DELETE` | `/api/backups/:id` | Hapus satu backup |
| `GET` | `/api/backups/tables` | Tabel yang boleh ada dalam dump |
| `GET` / `PUT` | `/api/backups/schedule` | Baca / tulis jadwal backup (HH:mm, hari interval, path) |

## Batas kunci bulanan per provider

Klien dashboard terautentikasi dapat menyetel `monthlyRequestCap` dan `monthlyTokenCap`
melalui `PATCH /api/keys/:id`. Keduanya bilangan bulat tak negatif; `0` berarti tanpa batas.
Batas ini berlaku untuk kunci provider upstream di lintas chat, embeddings, dan permintaan media
berkunci, dan berulang pada 00:00 UTC tanggal pertama setiap bulan. Mereka tidak berlaku
terpisah untuk profil klien turunan.

Jumlah permintaan sukses dan token yang dilaporkan disimpan dalam ledger bulanan yang bertahan.
Pembersihan log permintaan tidak mengosongkan ledger ini. Riwayat permintaan yang masih
disimpan di-backup selama upgrade; pemakaian yang sudah dihapus sebelum upgrade
tidak bisa direkonstruksi. Permintaan yang berjalan menahan kapasitas sampai selesai,
termasuk stream berlangsung lama. Percobaan yang gagal melepas penahannya.

`dailyRequestCap` dan `dailyTokenCap` menetapkan satu batas harian untuk permintaan chat dan
embeddings kunci itu, di atas semua modelnya. Hitungannya berulang pada 00:00
UTC. Permintaan gambar, audio dan pencarian tidak menghitung. Mereka menggantikan batas bawaan atau
`PROVIDER_DAILY_*_CAP_<PLATFORM>` untuk kunci itu; `0` kembali ke sana.

Penahanan token memakai perkiraan routing. Pemakaian token aktual dari provider bisa berbeda,
sehingga respons akhir bisa membawa pemakaian tercatat di atas batas token yang dikonfigurasi;
permintaan berikutnya lalu ditolak. Ini penjaga pemakaian, bukan batas tagihan yang tepat.
Permintaan media menghitung ke cap permintaan; adaptor media yang ada saat ini
tidak melaporkan pemakaian token. Penahanan mengoordinasikan permintaan dalam satu proses gateway,
bukan lintasi beberapa replika gateway.

Bila semua kunci yang layak lainnya telah menghabiskan anggaran bulanan, routing chat, embeddings,
dan media standar mengembalikan HTTP `429` dengan header `Retry-After`
yang menunjuk bulan UTC berikutnya. Endpoint kompatibel OpenAI juga mengembalikan
`error.code: "quota_exceeded"`; adaptor protokol lain mempertahankan format error aslinya. Sub-panggilan Fusion mengindahkan cap tetapi mempertahankan format error agregat Fusion. Bila kunci lain masih punya kapasitas, failover normal bisa memakainya.

Melewati 80% dan lagi 100% dari salah satu cap mencatat peringatan anggaran lunak — peristiwa
`key_budget_threshold` terstruktur di halaman Logs dashboard (viewer yang sama dengan log provider),
menyebut kunci, jenis cap, pemakaian, dan waktu reset. Setiap ambang hanya muncul sekali per kunci per bulan UTC, sehingga sebuah kunci tidak bisa membanjiri
log. Ini meniru peringatan anggaran LiteLLM dan peringkat batas pemakaian per kunci OpenRouter: peringatannya tiba saat permintaan masih mengalir, sebelum `429` keras.
Set `BUDGET_ALERT_WEBHOOK_URL` juga POST setiap peringatan sebagai JSON
(`type: freellmapi.key_budget_threshold`) ke webhook, mis. alur kerja Slack atau
Discord.

Embeddings juga meneruskan back-off milik provider upstream sendiri. Provider
yang menjawab `429` dilewati sederhana untuk yang berikutnya dalam keluarga; hanya bila
semua provider dalam keluarga kena rate limit dan masing-masing menyatakan `Retry-After`
barulah `429` gateway membawa satu: yang paling cepat, dalam detik utuh
(dibatasi 24 jam). Rantai yang juga kena kegagalan non-rate-limit tidak mendapat
`Retry-After`, karena menunggu bukan janji. Statusnya `502`, atau
`429` bila kegagalan terakhir adalah rate limit.
