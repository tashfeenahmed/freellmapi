[English](../../en/api/02-idempotency.md) · **Bahasa Indonesia**

# Idempotency-Key — Retri yang Aman untuk Chat Completions Non-Streaming

> **Sumber:** `server/src/services/idempotency.ts`, `server/src/routes/proxy.ts:2488-2533` (entry) + `3461-3477` (persist), `server/src/db/migrations/20260901_000001_idempotency_claims.ts`, commit `36b877d` (fitur), `95bc46f` (klarifikasi in-flight), env `IDEMPOTENCY_TTL_MS` terdokumentasi di [`docs/en/env/01-variables.md#idempotency`](../env/01-variables.md#idempotency).

`POST /v1/chat/completions` non-streaming mendukung header `Idempotency-Key` opsional, sehingga klien yang timeout lalu mengulang tidak menghabiskan slot tier-free kedua untuk jawaban yang sudah diterimanya. Bila kunci yang sama + isi permintaan yang sama terpantau lagi dalam jendela replay, gateway memutuhkan respons tersimpan dengan **biaya provider nol**; kunci yang sama dengan isi berbeda adalah `409`, bukan jawaban salah yang diam-diam.

---

## 1. Header

Kirim `Idempotency-Key` (tidak peka huruf besar-kecil — Express mengubahnya ke `idempotency-key`) pada permintaan **non-streaming**:

```
Idempotency-Key: <opaque client token>
```

Normalisasi (`normalizeIdempotencyKey` di `server/src/services/idempotency.ts:177-184`):

- Buang spasi di tepi; kosong setelah trim → diabaikan (tanpa idempotensi).
- Harus `≤ 255` byte UTF-8 (`Buffer.byteLength(..., 'utf8')`); lebih panjang → diabaikan.
- Bila header diulang, nilai **pertama** yang menang (`Array.isArray(raw) ? raw[0] : raw`), sesuai penanganan nilai ganda Express.

Hanya `SHA-256 hex` dari kunci yang disimpan (`hashIdempotencyKey`) — kunci asli tidak pernah menyentuh SQLite, sejalan dengan penanganan token admin/runtime.

Permintaan streaming (`stream: true`) **selalu melewati** idempotensi (`const idemKey = !stream ? normalize... : null` di `proxy.ts:2497`). Stream tidak dapat diputar ulang sebagai satu unit untuk *retry*, dan koneksi yang terbuka itu sendiri adalah sinyal retry. (Cache respons tidak lagi mengikuti kebijakan ini: ia memutar ulang stream, dikunci pada isi permintaan alih-alih kunci yang disediakan pemanggil.)

---

## 2. States — `miss` / `replay` / `409 conflict`

`lookupIdempotencyReplay(keyHash, fingerprint)` di `server/src/services/idempotency.ts:93-121` menanyakan tabel `idempotency_claims` untuk baris **belum kedaluwarsa** dengan `key_hash` yang sama dan membandingkan `request_fingerprint` tersimpannya:

| Result | Condition | Gateway behavior |
|--------|-----------|-----------------|
| `miss` | Tidak ada baris `WHERE key_hash = ? AND expires_at_ms > now`, atau body tersimpan rusak, atau DB tidak tersedia | Lanjutkan normal; bila upstream kemudian berhasil dengan `finish_reason !== 'length'`, simpan hasil untuk replay masa depan. |
| `replay` | Baris ada **dan** `request_fingerprint` cocok | `X-Routed-Via: idempotency`, ulangi `response_status` + `response_body` tersimpan apa adanya. **Kuota provider tidak dikonsumsi** — alasan biaya nol yang sama seperti `HIT` dari cache respons, sehingga pembukuan permintaan/usage dilewati. |
| `conflict` | Baris ada tetapi fingerprint berbeda | `409` dengan `idempotency_key_conflict` (lihat §7) — pemanggil memakai kunci dengan isi berbeda. |

Baris kedaluwarsa diperlakukan sebagai `miss`; keberhasilan baru dengan kunci yang sama **menggantikan** klaim sebelumnya (`INSERT ... ON CONFLICT(key_hash) DO UPDATE` di `storeIdempotencyResult`).

Kegagalan DB menurun ke `miss` — idempotensi best-effort dan tidak pernah gagal di jalur panas (sejalan dengan `services/cache.ts`).

---

## 3. Non-streaming only

- Berlaku **hanya** pada `POST /v1/chat/completions` dengan `stream` salah. Streaming, `/v1/responses`, `/v1/messages` (Anthropic), `/v1/completions`, `/v1/embeddings`, dan endpoint media tidak tercakup.
- Turn terpotong (`finish_reason === 'length'`) **tidak disimpan** dan tidak diputar ulang — memutar ulang jawaban terpotong lebih buruk daripada membuat ulang. Ini kebijakan cache respons (`proxy.ts:3466-3469` melindungi `result.choices?.[0]?.finish_reason !== 'length'`).

---

## 4. Fingerprint composition

`computeIdempotencyFingerprint` (`server/src/services/idempotency.ts:51-72`) membangun `SHA-256` kanonik atas serialisasi JSON dari tepat field-field ini:

```typescript
{
  model:       input.model ?? null,
  messages:    input.messages,
  temperature: input.temperature ?? null,
  top_p:       input.top_p ?? null,
  max_tokens:  input.max_tokens ?? null,
  tools:       input.tools ?? null,
  tool_choice: input.tool_choice ?? null,
  generationOptions: input.generationOptions,  // { stop, parallel_tool_calls, ...other sampling params }
}
```

`model` diambil dari field `model` klien apa adanya (mis. `auto`, `auto:fast`, `gemini-2.5-flash`), kecuali alias Claude seperti `claude-sonnet-4-5` dihitung sebagai model atau `auto` yang dipetakanya; `messages` adalah array berbentuk OpenAI penuh setelah normalisasi `developer`→`system`. `tools`/`tool_choice` memuat skemanya, sehingga retry yang mengubah binding tool benar-benar konflik.

Field yang tidak ada menjadi `null`. Nilai default tidak dikanonikan, sehingga `top_p: 1` dan `top_p` yang dihilangkan memberi dua fingerprint berbeda. Kirim body yang sama saat retry.

---

## 5. In-flight requests are NOT deduplicated (95bc46f)

Duplikat yang tiba saat permintaan asli masih berjalan **tidak digabung**:

> Hanya respons **selesai** yang layak diklaim. Bila dua permintaan berebut kunci + fingerprint yang sama, keduanya dijalankan sampai selesai; `storeIdempotencyResult` kedua menggantikan yang pertama. Permintaan ketiga yang kemudian mengulang kunci akan memutar ulang yang menang.

Melindungi jendela in-flight butuh state klaim `pending` dengan TTL singkat sendiri agar koreksi tidak bisa mengunci sebuah kunci selama 24 jam. Ini **secara sengaja di luar lingkup** (commit `95bc46f`, `server/src/services/idempotency.ts:17-20`). Pemanggil yang membutuhkan dedup lebih kuat sebaiknya menunda retry hingga permintaan pertama selesai atau timeout klien sendiri terpicu.

---

## 6. TTL — `IDEMPOTENCY_TTL_MS`

| Variable | Default | Meaning |
|----------|---------|---------|
| `IDEMPOTENCY_TTL_MS` | `86400000` (24 jam) | Jendela replay untuk klaim selesai |

- Dibaca **per pemanggilan** via `idempotencyTtlMs()` → `envNum('IDEMPOTENCY_TTL_MS', 24*60*60*1000)` agar tes bisa mengubahnya saat berjalan; non-akhir/bilangan negatif → fallback.
- `expires_at_ms = now + ttl`; baris basi diambil langkau **per `key_hash`** pada `storeIdempotencyResult` berikutnya (`DELETE ... WHERE key_hash = ? AND expires_at_ms <= ?`) dan melalui indeks `idx_idempotency_claims_expires` untuk scan rentang.
- Sumber kebenaran: `server/src/services/idempotency.ts:40-42`, [`docs/en/env/01-variables.md#idempotency`](../env/01-variables.md#idempotency).

---

## 7. 409 handling — `idempotency_key_conflict`

Memakai kunci dengan `model`/`messages`/sampling/`tools` yang **berbeda** adalah `409 Conflict` (sebelum provider dipanggil sama sekali):

```json
HTTP/1.1 409 Conflict
Content-Type: application/json

{
  "error": {
    "message": "idempotency_key_conflict",
    "type": "invalid_request_error"
  },
  "execution_id": "<id of this request>"
}
```

Pemulihan klien:

1. Buat **`Idempotency-Key` baru** untuk isi yang memang baru, atau
2. Kirim ulang **body asli** byte-per-byte untuk mendapat replay.

Kuota provider tidak dikonsumsi oleh `409` — hasilnya langsung dari lookup (`proxy.ts:2520-2530`). Anggap ini error programmer, bukan status yang bisa di-retry.

---

## 8. Curl example — timeout, retry, replay

```bash
# 1. First attempt — times out on the client side, but the gateway
#    finishes and stores the response under the key hash.
curl -X POST http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 7f3a-2026-09-02-retry-1" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Summarise the fall of Rome in one sentence."}]
  }' --max-time 10 || echo "client timed out"

# 2. Retry with the SAME key + SAME body → replay, zero provider cost
curl -i http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 7f3a-2026-09-02-retry-1" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Summarise the fall of Rome in one sentence."}]
  }'
# Response headers include: X-Routed-Via: idempotency
# Body is the exact JSON from the first success, including usage/model fields.
# Only execution_id changes: it names this request.

# 3. Same key with DIFFERENT content → 409
curl -i http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 7f3a-2026-09-02-retry-1" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Different question"}]
  }'
# → 409 {"error":{"message":"idempotency_key_conflict","type":"invalid_request_error"}}
```

Tips:

- Gunakan **UUID v4** atau KSUID per operasi logis; jangan pakai kunci lagi antar pemanggilan yang tidak berhubungan.
- Timeout adalah kasus penggunaan yang diharapkan — buat timeout klien lebih pendek dari anggaran provider gateway agar retry benar-benar terpicu.
- Replay dapat dibedakan dengan `X-Routed-Via: idempotency` (konteks normal memakai `X-Routed-Via: <platform>/<model>`); hit cache memakai `X-FreeLLM-Cache: HIT`.

---

## 9. Storage & cost model

| Aspect | Detail |
|--------|--------|
| Tabel | `idempotency_claims` (`id`, `key_hash UNIQUE`, `request_fingerprint`, `response_status`, `response_body TEXT`, `execution_id`, `created_at_ms`, `expires_at_ms`) — migrasi `20260901_000001_idempotency_claims.ts` |
| Indeks | `idx_idempotency_claims_expires ON expires_at_ms` |
| Biaya | Replay = **nol kunci/kuota provider**, tidak ada baris `requests`/`request_attempts`, sama seperti cache `HIT` |
| Cakupan | Kunci per pemanggil (pemanggil yang mengendalikan kunci), berlawanan dengan cache respons yang global dan exact-match pada isi permintaan |
| Semantik | Satu baris per `key_hash`; keberhasilan baru **menggantikan** yang lama (fingerprint + body ditimpa) |

---

## 10. Relationship to response cache & degraded mode

- **Cache respons** (`services/cache.ts`, `X-FreeLLM-Cache`) ortogonal: global, berbasis gating suhu, LRU in-memori yang mencakup streaming dan non-streaming; idempotensi tahan lama (SQLite), per pemanggil, terikat fingerprint, dan hanya non-streaming. Keduanya memotong pemanggilan provider.
- **Mode degraded** ([`docs/en/architecture/04-degraded-mode-and-failover.md`](../architecture/04-degraded-mode-and-failover.md)) menonaktifkan eksplorasi bandit tetapi tidak memengaruhi idempotensi — replay tetap melewati penjadwalan sepenuhnya.
- **Failover**: hanya body berhasil akhir yang disimpan. Bila permintaan habis mengulang rantai fallback, tidak ada yang disimpan untuk kunci itu.

---

## Terkait

- [`docs/en/env/01-variables.md#idempotency`](../env/01-variables.md#idempotency) — default dan batas `IDEMPOTENCY_TTL_MS`.
- [`docs/en/architecture/04-degraded-mode-and-failover.md`](../architecture/04-degraded-mode-and-failover.md) — anggaran retry, hedging, dan header fallback yang berlaku bila `miss` masuk loop.
- `01-rest-api.md` — permukaan OpenAI-compatible (`/v1/chat/completions`) dan header respons (`X-Routed-Via`, `X-Fallback-Detail`).
