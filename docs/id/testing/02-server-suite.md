[English](../en/testing/02-server-suite.md) · **Bahasa Indonesia**

# Suite server

## Tata letak

Semua uji server berada di bawah [`server/src/__tests__/`](../../../server/src/__tests__), meniru `src/`:

| Direktori | Isi |
| --- | --- |
| `db/` | Inisialisasi DB/enkripsi/pengetatan, tingkat kecerdasan, perilaku node-sqlite, dan `db/migrate/` — uji runner migrasi, drift registry, identitas endpoint, serta `roundtrip.test.ts` yang dijalankan `test:migrations` secara terisolasi. |
| `lib/` | Unit modul murni: klasifikasi error, kripto, anggaran, kawat/skema Gemini, loop fallback (termasuk abort client, hedge, lease, varian model-bench), drift env, kesetaraan modul (lihat di bawah). |
| `providers/` | Uji per-adapter: google (params/auth-header/skema), openai-compat, cohere, cloudflare, zhipu, aihorde, modelscope, pollinations, batch provider CN, plus perilaku lintas bidang — sinyal abort, timeout reasoning, byte pertama stream, parsing retry yang dinyatakan (#798), batas max-token. |
| `routes/` | Uji permukaan HTTP: proxy/retry/fallback, shim messages Anthropic, gemini `/v1beta`, emulasi ollama, url-tokens, auth, analytics, provider/endpoint kustom, header keamanan kompresi/CSP. |
| `services/` | Router/skema/fusion, health (jadwal, pacing, error/log/transport), cooldown-probe, sinkronisasi katalog (jadwal/sumber), konkurensi key, learn-limits, degradasi, embeddings/media/transkripsi. |
| `integration/` | `full-flow.test.ts` — siklus hidup permintaan melalui app yang digabung; `bare-v1-post.test.ts`. |
| `helpers/` | Utilitas uji bersama (`auth.ts`, `acl.ts`, `chain.ts`, `decision-models.ts`, `dns.ts`, `search-engines.ts`). |
| `fixtures/` | File emas (mis. `compression-golden.json`). |

## Eksekusi fork serial

`npm run test -w server` menjalankan `vitest run --pool=forks --fileParallelism=false`. Dua pilihan sengaja:

- **`--pool=forks`** mengisolasi setiap file uji dalam proses baru. Suite memanipulasi state nyata — database better-sqlite3, `process.env`, cache level modul (peta cooldown, jadwal health) — yang tidak boleh bocor antar file.
- **`--fileParallelism=false`** menyerialkan file sehingga sumber daya bersama (port, direktori data sementara) tidak bisa bertabrakan antar file yang berjalan bersamaan.

Pertukarannya adalah waktu wall-clock; imbalannya adalah bahwa suite lebih dari 4.800 tes bersifat deterministik. Workspace client tidak butuh ini: [konfigurasi vitest mandiri](../../../client/vitest.config.ts) ada terutama untuk menghindari pemuatan plugin React/Tailwind vite, dan tesnya adalah TypeScript murni di lingkungan node default.

## Guard impor lib murni (#858)

[`src/__tests__/lib/module-purity.test.ts`](../../../server/src/__tests__/lib/module-purity.test.ts) menegakkan invarian arsitektur: modul yang dinyatakan murni di [`server/src/lib/`](../../../server/src/lib/) (fungsi atas argumennya — tanpa I/O, tanpa DB, tanpa config) harus tetap bebas dari impor **nilai**. `import type` tetap legal karena impor tipe dihapus sebelum bisa membentuk siklus.

Mengapa ada: modul daun murni seperti `error-classify.ts` diimpor oleh jalur chat proxy, jalur responses, DAN panel fusion justru karena tidak bergantung pada apa pun. Satu `import { getDb }` tambahan kompilasi bersih, lulus setiap tes perilaku, dan diam-diam mengubah sebuah daun menjadi hub — muncul kemudian sebagai siklus impor (kasus fusion↔proxy) atau tes unit yang tiba-tiba butuh database. Guard juga mendeteksi impor dinamis, re-exports, dan `require()`.

Daftar ini memelihara dirinya sendiri: modul lib baru tanpa impor apa pun akan gagal suite sampai diklasifikasikan sebagai terlindungi atau sengaja tidak — keputusan yang diucapkan keras dalam sebuah diff, bukan karena kelalaian.

## Konvensi binding loopback (#888)

Setiap tes rute/integrasi memulai servernya dengan:

```ts
const server = app.listen(0, '127.0.0.1');
if (!server.listening) await new Promise<void>(r => server.once('listening', () => r()));
```

Dua detail, keduanya menentukan (#888):

1. **ikat ke `127.0.0.1` secara eksplisit.** `app.listen(0)` yang lama mengikat wildcard IPv6 `::`, sedangkan tes mengambil `http://127.0.0.1:PORT` lewat IPv4. Alamat berbeda berarti proses lokal lain yang memegang listener IPv4 di port ephemeral yang sama memenangkan koneksi tanpa memicu `EADDRINUSE` — permintaan dijawab proses itu (diamati dengan proses workerd `wrangler dev` yang membalas 404/501), menghasilkan kegagalan asersi acak, parse JSON rusak, dan timeout 5s sekitar setiap dua sampai empat kali jalankan.
2. **Tunggu event `listening` sebelum membaca `address()`.** `listen(port, host)` menamai host secara asinkron (berbeda dari `listen(port)`), sehingga `server.address().port` hanya andal setelah event itu terpicu.

Perbaikan yang terverifikasi: sepuluh jalankan suite penuh bersih berturut-turut terhadap mesin dengan proses tabrakan tetap berjalan.
