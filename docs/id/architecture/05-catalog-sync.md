[English](../en/architecture/05-catalog-sync.md) · **Bahasa Indonesia**

# Sinkronisasi Katalog — Deep Dive

> **Sumber:** `server/src/services/catalog-sync.ts`, `server/src/services/model-state.ts`, `server/src/db/migrations/`

## 1. Ringkasan

Sinkronisasi katalog menjaga katalog model lokal selaras dengan katalog publik di `freellmapi.co`. Ia berjalan **dua kali sehari** (dan sesuai permintaan), mengambil **katalog bertanda tangan**, memverifikasinya terhadap **kunci publik Ed25519 yang di-pin**, lalu menerapkannya **transaksional** ke database SQLite lokal.

### Dua Lapis

| Lapis | Audiens | Frekuensi refresh | Auth |
|------|----------|-----------------|------|
| **Live** | Pemegang lisensi Premium | Setiap 2–3 hari | Bearer `premium_license_key` |
| **Monthly** | Instalasi gratis | ±30 hari | Tanpa (publik) |

Instalasi gratis tetap menyembuhkan diri, hanya pada frekuensi yang lebih lambat. Migrasi yang terlampir tetap menjadi **baseline** — katalog yang diambil hanya diterapkan bila **lebih baru dari `MIN_CATALOG_VERSION`** (naik setiap kali ada migrasi model), sehingga snapshot bulanan yang usang tidak pernah bisa membatalkan model yang ditambahkan oleh versi aplikasi yang lebih baru.

---

## 2. Struktur Katalog

```typescript
interface Catalog {
  version: string;           // e.g. "2026.06.07"
  generatedAt: string;       // ISO timestamp
  tier: 'live' | 'monthly';
  models: CatalogModel[];    // chat models
  embeddings?: CatalogEmbedding[];       // optional, joined freshness feed
  transcriptionModels?: CatalogTranscriptionModel[]; // STT, own top-level key
  quirks: CatalogQuirk[];    // operational advisories
}
```

### CatalogModel (chat)

| Field | Purpose |
|-------|---------|
| `platform`, `modelId` | Primary key (dengan `endpoint_scope` untuk relay) |
| `displayName` | Nama UI |
| `intelligenceRank` | 1..1000 (1 = terbaik), dalam provider |
| `speedRank` | 1..11 (ditetapkan tangan katalog, 1 = tercepat) |
| `sizeLabel` | `Frontier` \| `Large` \| `Medium` \| `Small` (lapis lintas-provider) |
| `limits` | `{rpm, rpd, tpm, tpd}` — batas per-model |
| `monthlyTokenBudget` | Label string (mis. `"1M"`, `"2x"`) untuk guardrail headroom |
| `contextWindow` | Konteks maksimum (token) |
| `enabled` | Aktif pada level katalog (memaksa nonaktifkan bila false) |
| `supportsVision` / `supportsTools` | Flag kapabilitas untuk platform dan model ini. `true` atau `false` bersifat final. Hilang atau `null` berarti belum diperiksa: aplikasi mengaktifkan flag hanya bila pemasok mendokumentasikannya untuk model itu (`server/src/lib/model-capabilities.ts`), kalau tidak nonaktif |
| `modality` | `'text'` (default) → tabel `models`; `'image'`/`'audio'` → `media_models` |
| `mediaNote` | Tampilan singkat untuk model media |
| `requestStyle` | Rasa adapter (mis. gambar Cloudflare: `'json'` \| `'multipart'`) |

### Media Generatif & Transkripsi

- **Model media** (`modality: 'image' | 'audio'`) → tabel `media_models`, dikendalikan oleh set `MEDIA_PLATFORMS`.
- **Model transkripsi** → `media_models` dengan `modality = 'transcription'`, dikendalikan oleh `TRANSCRIPTION_PLATFORMS`.
- Kunci top-level terpisah (`transcriptionModels`, `embeddings`) agar biner yang lebih tua mengabaikan moda yang tidak dikenali daripada salah rutekannya sebagai model chat.

---

## 3. Verifikasi Tanda Tangan

```typescript
const PINNED_CATALOG_PUBKEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAq9yv4+3EeyMHKsfVYBhkcz1lYgIXSUeHNnN6tNgYX3k=
-----END PUBLIC KEY-----`;

// Fetch
const res = await fetch(`${catalogBaseUrl()}/v1/latest`, { headers: { Authorization: `Bearer ${key}` } });
const signature = res.headers.get('x-catalog-signature');
const bytes = Buffer.from(await res.arrayBuffer());
const verified = crypto.verify(null, bytes, catalogPublicKey(), Buffer.from(signature, 'base64'));
```

- **Kunci ter-pin**: separuh privat tidak pernah meninggalkan host katalog.
- **Override katalog self-hosted**: variabel env `CATALOG_BASE_URL`, `CATALOG_PUBKEY`.
- **Anti kecurian**: apa pun yang tidak bertanda tangan atau dimodifikasi dibuang. CDN/MITM yang dibajak tidak dapat menyuntikkan model atau quirks.

---

## 4. Aturan Penerapan (Perlindungan Data Pengguna)

Diterapkan di dalam **satu transaksi** (`applyCatalog`):

| Aturan | Perilaku |
|------|----------|
| Metadana (nama, peringkat, batas, konteks, kapabilitas) | Melacak katalog **kecuali** ada override lokal eksplisit dari pengguna |
| `enabled: false` | **Menonaktifkan** model bila ini baru: katalog yang sebelumnya diterapkan menyebutnya aktif, atau tidak menyebutnya sama sekali. Bila katalog sebelumnya sudah menyebutnya nonaktif, pilihan on/off milik pengguna tetap, bahkan setelah restart (#2518) |
| `enabled: true` | **Tidak pernah** mengaktifkan kembali model yang dimatikan pengguna |
| Baris buatan pengguna (`source = 'user'`) | **Tidak pernah diperbarui, tidak pernah dihapus, tidak pernah diadopsi** — pada tabrakan `platform:model_id`, baris pengguna menang, entri katalog dilewati |
| Model katalog yang dihapus pengguna | Tetap terhapus lewat **tombstone** (tabel `catalog_model_tombstones`) |
| Auto-retired (410/end-of-life) | **Dinonaktifkan, bukan dihapus** (#634). Katalog baru yang masih mencantumkan model aktif **tidak** membatalkan penskorsian, karena katalog bisa tertinggal dari pemasok. Penskorsian hanya dilepas ketika katalog diterapkan setelahnya menghapus model atau mencantumkannya nonaktif, dan katalog kemudian mencantumkannya aktif lagi (`catalog_model_tombstones.catalog_ack`). Hanya baris rantai yang dinonaktifkan penskorsian (`disabled_by_retirement = 1`) yang kembali aktif; rantai di mana pengguna mematikan model tetap nonaktif (#2240) |
| Model yang hilang dari katalog | **Dihapus** (fallback_config lebih dulu, urutan FK) |

### Kolom Asal (`source`)

Menggantikan heuristik lama `size_label NOT IN ('User','Custom')`. Nilai:

- `'catalog'` — dibuat oleh sinkronisasi katalog
- `'user'` — konfigurasi deklaratif, tambahan admin, endpoint kustom
- `'discovered'`: ditemukan oleh penemuan model bawaan (#1348); katalog yang mencantumkan baris tersebut mengadopsinya, dan begitu katalog mengelola platform, baris discovered lain di sana penskorsian

---

## 5. Alur Sinkronisasi

```
syncCatalog(force=false)
  ├─ GET /v1/latest?since=<appliedVersion> (with Bearer license if set)
  ├─ 304 → up_to_date
  ├─ Verify signature (Ed25519)
  ├─ Parse + structural validation (catalogShapeProblems)
  ├─ version < MIN_CATALOG_VERSION? → skipped_older (would roll back migrations)
  ├─ Same version+tier as applied? → up_to_date
  ├─ applyCatalog(db, catalog) → transactional upsert/insert/delete
  ├─ Persist settings: appliedVersion, appliedTier, appliedJSON (verified doc)
  └─ Log counts: updated, inserted, removed, skippedUnknownPlatform, quirks
```

### Terapkan Ulang Saat Boot (`reapplyCachedCatalog`)

Migrasi berjalan di setiap boot dan menegaskan ulang baseline terlampir (INSERT OR IGNORE model baseline yang mungkin dihapus katalog). Sinkronisasi jaringan pada boot akan 304 untuk versi yang tidak berubah dan **TIDAK** akan menerapkan ulang. Tanpa langkah ini, setiap restart menggeser DB kembali ke baseline sampai versi katalog berikutnya naik.

```
reapplyCachedCatalog()
  ├─ Read SETTING_APPLIED_JSON (cached verified document)
  ├─ Validate + version ≥ MIN_CATALOG_VERSION
  ├─ applyCatalog(db, parsed) → synchronous, no network
  └─ Log: "re-applied cached live v2026.06.07 after boot"
```

- Upgrade legasi: instalasi dengan versi terapplied tetapi tanpa dokumen cache → bersihkan versi terapplied → pemindaian berikutnya mengambil katalog penuh.

---

## 6. Gerbang Usia Model (30 Hari)

Model yang lebih baru dari 30 hari **dikecualikan dari lapis monthly** (instalasi gratis mendapatkannya sekitar 30 hari kemudian). Lapis Live (Premium) mendapatkannya sekaligus. Layanan katalog yang menegakkan ini; klien hanya menerima apa yang diberikan lapis tersebut.

---

## 7. Status Lisensi

```typescript
interface LicenseStatus {
  valid: boolean;
  plan: 'annual' | 'lifetime' | null;
  status: string | null;
  expiresAt: string | null;
  checkedAtMs: number;
}
```

- Di-cache di pengaturan (`premium_license_status`), diperbarui di setiap sinkronisasi.
- Hak akses dipaksakan **di sisi server** di `/v1/latest` — cache lokal hanya status informatif UI.
- Luring / layanan turun → pertahankan status ter-cache.
- `GET /api/premium/lead` → `{ newModels }`: berapa model yang tersedia di feed live yang belum ada di katalog gratis. Dibaca dari `/v1/meta` publik layanan saat instalasi tanpa lisensi valid membuka halaman Premium, di-cache satu jam, `null` bila tidak diketahui atau `CATALOG_SYNC_DISABLED=1`. Permintaan itu tidak membawa data instalasi.

---

## 8. Kekhususan (Saran Operasional)

```typescript
interface CatalogQuirk {
  slug: string;
  title: string;
  body: string;
  severity: 'blocker' | 'warning' | 'info';
  targets: { platform: string | null; modelGlob: string | null }[];
}
```

- Kontak murni: **diganti menyeluruh** di setiap sinkronisasi (DELETE + INSERT).
- Dasbor menampilkan blocker/warning untuk model yang terpengaruh.

---

## 9. Kunci Pengaturan

| Key | Purpose |
|-----|---------|
| `premium_license_key` | Token bearer untuk lapis live |
| `premium_license_status` | JSON `LicenseStatus` ter-cache |
| `catalog_applied_version` | Versi katalog terakhir yang diterapkan |
| `catalog_applied_tier` | `'live'` \| `'monthly'` |
| `catalog_applied_json` | Dokumen katalog terverifikasi (untuk terapkan ulang saat boot) |
| `catalog_last_sync_ms` | Timestamp sinkronisasi terakhir yang berhasil |
| `catalog_last_error` | Pesan error sinkronisasi terakhir |

---

## 10. Integrasi Penjadwal

```typescript
startCatalogSync(scheduler: Scheduler)
  ├─ reapplyCachedCatalog()  // synchronous, no network
  ├─ scheduler.after(10s, run)  // boot delay
  └─ scheduler.every(12h, run)  // twice daily
```

- `run()` = `refreshLicenseStatus()` + `syncCatalog()`
- Tombol mati: `CATALOG_SYNC_DISABLED=1`

---

## 11. Seeding Migrasi vs Katalog Hosted

| Aspek | Migrasi Terlampir | Sinkronisasi Katalog Hosted |
|--------|-------------------|---------------------|
| **Kedaulatan** | Lantai baseline | Sumber kebenaran live |
| **Versi** | `MIN_CATALOG_VERSION` (tanggal) | `catalog.version` (tanggal) |
| **Model baru** | Ditambahkan lewat PR migrasi | Muncul di penerbitan katalog berikutnya |
| **Koreksi batas** | PR migrasi | Dipelajari dari error pemasok + pembaruan katalog |
| **Penskorsian** | Migrasi (nonaktif + tombstone) | `enabled: false` baru di katalog → nonaktifkan |
| **Model relay** | Tidak ada di katalog | Hanya endpoint kustom (baris pengguna) |
| **Perlindungan rollback** | N/A | `version < MIN_CATALOG_VERSION` → dilewati |

### Model Kustom / Model Relay

- **Tidak pernah** berasal dari katalog. Dibuat melalui:
  - `POST /api/media/custom` (media generatif / STT)
  - `POST /api/keys/custom` (relay chat)
  - file konfigurasi deklaratif
- Terikat ke baris `api_keys` yang membawa endpointnya (`key_id` di baris `models`).
- `endpoint_scope` = `base_url` ternormalkan relay membedakan relay yang melayani `model_id` yang sama.
- Sinkronisasi katalog **melewati** `platform = 'custom'` dan platform yang tidak dikenali (biner lebih tua).

---

## 12. Fungsi Kunci

| Fungsi | Purpose |
|----------|---------|
| `syncCatalog(force?)` | Ambil → verifikasi → terapkan (atau 304/skip) |
| `applyCatalog(db, catalog)` | upsert/insert/delete transaksional + quirks |
| `reapplyCachedCatalog()` | Terapkan ulang saat boot dari cache terverifikasi |
| `refreshLicenseStatus()` | Validasi lisensi terhadap layanan katalog |
| `getSyncState()` | Panel status dasbor |
| `startCatalogSync(scheduler)` | Daftarkan interval 12 jam + jeda boot |
| `catalogShapeProblems(value)` | Validasi struktural (gagal keras bila body rusak) |

---

## 13. Tabel yang Disentuh

| Tabel | Operasi |
|-------|-----------|
| `models` | UPSERT model chat (sumber katalog) |
| `media_models` | UPSERT gambar/audio/transkripsi |
| `embedding_models` | UPSERT embeddings (snapshot penuh) |
| `fallback_config` | Pastikan setiap model punya baris |
| `catalog_model_tombstones` | Hormati penghapusan pengguna |
| `quirks` + `quirk_targets` | Ganti menyeluruh |
| `settings` | Simpan versi/lapis/json terapplied, status lisensi, waktu sinkron |

---

## 14. Variabel Lingkungan

| Variabel | Default | Purpose |
|----------|---------|---------|
| `CATALOG_BASE_URL` | `https://api.freellmapi.co` | Endpoint layanan katalog |
| `CATALOG_PUBKEY` | Kunci Ed25519 ter-pin | Override untuk katalog self-hosted |
| `CATALOG_SYNC_DISABLED` | `0` | Tombol mati (`1` = nonaktif) |

---

## 15. Penanganan Error

| Skenario | Perilaku |
|----------|----------|
| Timeout jaringan (20 detik) | Catat peringatan, pertahankan katalog sebelumnya |
| HTTP 304 | `up_to_date`, perbarui `last_sync_ms` |
| HTTP non-2xx | Error, pertahankan katalog sebelumnya |
| Tanda tangan hilang | Dibuang, error |
| Verifikasi tanda tangan GAGAL | Dibuang, **error keras** — "catalog signature verification FAILED — discarding response" |
| JSON/bentuk tidak valid | Dibuang, error |
| Versi lebih tua dari baseline | `skipped_older`, tunggu katalog yang lebih baru |
| DB tidak tersedia saat menerapkan | Transaksi dibatalkan, error, pertahankan status sebelumnya |
| Pemeriksaan lisensi tidak terjangkau | Pertahankan status ter-cache, sinkronisasi tetap berjalan (lapis ditentukan sisi server) |
