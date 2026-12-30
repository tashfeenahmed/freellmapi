[English](../en/deployment/02-updates-and-backup.md) · **Bahasa Indonesia**

# Pembaruan dan backup

Menjaga deployment Docker tetap terkini, melindungi volume data SQLite, dan membuat instalasi dapat direproduksi dengan konfigurasi deklaratif.

- [Memperbarui kontainer](#memperbarui-kontainer)
- [Pemeriksa pembaruan dasbor (#635 / #703)](#pemeriksa-pembaruan-dasbor-635--703)
- [Backup volume data SQLite](#backup-volume-data-sqlite)
- [Konfigurasi deklaratif & kontrol katalog (#f4cd7b4)](#konfigurasi-deklaratif--kontrol-katalog-f4cd7b4)

## Memperbarui kontainer

Lacak `:latest` (atau tetapkan tag rilis) dan buat ulang kontainer dengan gambar baru:

```bash
docker compose pull && docker compose up -d
```

Dua invarian di setiap pembaruan:

1. **Pertahankan `.env` `ENCRYPTION_KEY` yang sama.** Kunci pemasok terenkripsi di disk; kunci yang berubah membuat setiap kunci tersimpan tidak bisa didekripsikan. Lihat [02-security-and-keys.md](../env/02-security-and-keys.md).
2. **Pertahankan volume data yang sama** (`freellmapi-data` di `/app/server/data`). Migrasi berjalan idempoten saat boot.

Dialog pembaruan dasbor menampilkan perintah persis ini untuk instalasi Docker (lihat di bawah).

## Pemeriksa pembaruan dasbor (#635 / #703)

Dasbor memiliki satu permukaan pembaruan, dialog pembaruan (**⋯ → Periksa pembaruan**): ia melaporkan rilis yang berjalan dan apakah ada yang lebih baru, dan — ketika instalasi Docker — mencetak perintah upgrade `docker compose pull && docker compose up -d` (atau menampilkan **Perbarui sekarang** bila profil Compose `autoupdate` berjalan). Kontrol terkait:

| Variabel | Default | Tujuan |
| --- | --- | --- |
| `FREELLMAPI_UPDATE_CHECK` | Enabled | Setel ke `off` untuk mematikan pemeriksa dan mencegah penemuan Git atau permintaan cek pembaruan keluar. Ini juga mematikan pengingat rilis otomatis, setelan dasbor terpisah (tombol **Periksa pembaruan otomatis** di dialog pembaruan) yang mati hingga diaktifkan di sana. |
| `FREELLMAPI_UPDATE_GITHUB_TOKEN` | Kosong (pemeriksaan anonim) | Token opsional yang hanya dipakai untuk cek pembaruan terhadap GitHub. Gunakan token yang lingkup sempit hanya jika batas laju lebih tinggi dibutuhkan; nilai `GITHUB_TOKEN` generik secara sengaja diabaikan. |

Dua fakta level build mendukung tampilan versi: `FREELLMAPI_INSTALL_METHOD=docker` memberi tahu server jalur upgrade yang akan disarankan, dan gambar runtime menyalin `desktop/package.json` — di mana versi rilis hidup, karena `server/package.json` melacak workspace — sebagai manifest ~400 byte agar instalasi kontainer dapat menamai versi sendiri (#703).

## Backup volume data SQLite

Semua yang penting hidup di satu tempat: volume bernama `freellmapi-data` yang terpasang di `/app/server/data`, berisi database SQLite (`freeapi.db`, atau di mana `FREEAPI_DB_PATH` menunjuk), sidecarnya `-wal`/`-shm`, dan file `.encryption-key` untuk instalasi bergaya pengembangan. Backup semuanya bersamaan, dan simpan `ENCRYPTION_KEY` yang cocok dengan aman — tanpa itu, kunci pemasok yang di-backup adalah ciphertext yang tidak bisa didekripsikan.

Backup terenkripsi bawaan (direkomendasikan, tanpa downtime). FreeLLMAPI dapat mengirim backup terenkripsi database live pada jadwal:

```env
FREEAPI_DB_BACKUP_PATH=/app/server/data/freellmapi.db.backup
# or:
FREEAPI_DB_BACKUP_URL=https://example.com/freellmapi.db.backup
FREEAPI_DB_BACKUP_TOKEN=optional-bearer-token
FREEAPI_DB_BACKUP_KEY=64-char-hex-backup-key        # defaults to ENCRYPTION_KEY
FREEAPI_DB_BACKUP_INTERVAL_MS=300000
```

`FREEAPI_DB_BACKUP_TARGET` adalah nama ketiga untuk setelan yang sama. Ia menerima path file atau URL dan, bila disetel, mengalahkan `FREEAPI_DB_BACKUP_URL` dan `FREEAPI_DB_BACKUP_PATH` (dalam urutan itu).

Semantik pemulihan: saat file database yang dikonfigurasi hilang saat startup, FreeLLMAPI memulihkan backup sebelum migrasi dijalankan; saat server berjalan, itu mengunggah backup terenkripsi baru secara berkala. Pada host dengan disk sementara, ini perlindungan utama.

Snapshot volume (pendekatan Docker biasa). Pola standar berjalan tanpa perubahan:

```bash
docker run --rm -v freellmapi-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/freellmapi-data.tar.gz -C /data .
```

Karena server mempertahankan database terbuka (mode WAL), lebih baik melakukan ini saat kontainer dihentikan (`docker compose stop`) agar Anda mengambil salinan yang tenang, lalu `docker compose start`.

## Konfigurasi deklaratif & kontrol katalog (#f4cd7b4)

Untuk instalasi Docker/server yang dapat diulang, FreeLLMAPI dapat menerapkan konfigurasi JSON di setiap boot. Set `FREEAPI_CONFIG_PATH=/path/to/freellmapi.config.json`, atau letakkan JSON yang sama secara inline di `FREEAPI_CONFIG_JSON`. Aplikasinya idempotent: kunci yang ada, pemasok kustom, edit model, baris fallback, dan pengaturan routing diperbarui alih-alih diduplikasi, setelah migrasi, di setiap boot.

```json
{
  "keys": [
    { "platform": "groq", "key": "gsk_...", "label": "main" },
    { "platform": "google", "key": "AIza...", "enabled": true }
  ],
  "customProviders": [
    {
      "baseUrl": "http://host.docker.internal:11434/v1",
      "label": "Ollama",
      "models": [
        { "model": "llama3.1:8b", "displayName": "Local Llama", "supportsTools": true }
      ]
    }
  ],
  "models": [
    {
      "platform": "groq",
      "modelId": "llama-3.3-70b-versatile",
      "displayName": "Llama 3.3 70B",
      "supportsTools": true,
      "fallbackEnabled": true
    }
  ],
  "routing": { "strategy": "balanced" }
}
```

Jika dua endpoint kustom melayani id model yang sama, tambahkan `"endpoint"` ke entri `models` atau `fallback` untuk menyatakan yang Anda maksud — URL endpoint, atau handle singkat yang ditampilkan dasbor di sampingnya. Tanpa itu, entri yang cocok dengan lebih dari satu endpoint dilewati dengan peringatan `[config]` di log server, alih-alih diterapkan pada endpoint acak:

```json
{
  "models": [
    { "platform": "custom", "modelId": "deepseek-v3.1", "endpoint": "https://relay-b.example.com/v1", "enabled": false }
  ]
}
```

Sisi katalog: instalasi memperbarui roster modelnya dari feed katalog yang ditandatangani (katalog lengkap dicantumkan di freellmapi.co/models), sehingga tidak ada pemeliharaan roster manual yang diperlukan bersamaan dengan pembaruan.