[English](../en/testing/OVERVIEW.md) · **Bahasa Indonesia**

# Ringkasan Pengujian

## Cakupan

Domain ini mendokumentasikan cara menguji FreeLLMAPI: matriks perintah lokal di seluruh workspace monorepo, tata letak dan konvensi suite server (eksekusi fork serial, guard kesetaraan modul, binding loopback), serta suite kompatibilitas e2e untuk agen coding yang diperkenalkan di #629.

Sumber: rantai test root [`package.json`](../../../package.json), skrip `package.json` per-workspace ([server](../../../server/package.json), [client](../../../client/package.json)), [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml), dan suite itu sendiri di bawah [`server/src/__tests__/`](../../../server/src/__tests__).

## Indeks file

| File | Deskripsi |
| --- | --- |
| [01-running-tests.md](01-running-tests.md) | Matriks lokal lengkap — urutan rantai root, perintah per-workspace, cek roundtrip migrasi — serta ringkasan apa yang dijalankan CI di ubuntu-24.04. |
| [02-server-suite.md](02-server-suite.md) | Tata letak direktori `src/__tests__/`, mengapa vitest dijalankan dengan `--pool=forks --fileParallelism=false`, guard impor lib murni (#858), dan konvensi binding ke loopback (#888). |
| [03-compatibility-suite.md](03-compatibility-suite.md) | Suite kompatibilitas e2e agen coding dari #629: apa yang dicakupnya, di mana ia berada, dan apa yang dibuktikannya. |

## Konvensi

- Satu titik masuk: `npm test` di root repo menjalankan cek bootstrap dan hook, lalu workspace server, cli, dan client secara berurutan.
- Uji server deterministik dan sadar efek samping: tidak ada pemanggilan provider live, server terikat ke `127.0.0.1`, dan state bersama diisolasi dengan menjalankan file secara serial di fork pool.
- CI menjalankan langkah yang sama di Node 20, 22, 24, dan 26, dalam rentang Node yang didukung. Jika `npm test && npm run lint && npm run build` lolos secara lokal, CI seharusnya juga setuju.
