[English](../en/install/04-windows-warnings.md) · **Bahasa Indonesia**

# Peringatan keamanan Windows dan verifikasi unduhan

[← Install & deploy](01-install.md) · [Indeks dokumentasi](../README.md)

Windows mungkin memberi peringatan atau memblokir FreeLLMAPI saat Anda mengunduh, menginstal, atau membukanya. Halaman ini menjelaskan mengapa hal itu terjadi dan bagaimana memverifikasi unduhan Anda sebelum menjalankannya.

## Arti peringatan tersebut

Anda mungkin melihat salah tiga pesan Windows:

1. **Microsoft Defender SmartScreen ("Windows protected your PC")**: muncul saat membuka `FreeLLMAPI-Setup-<version>.exe` atau `FreeLLMAPI.exe` dari GitHub.
2. **Smart App Control ("blocked an app that may be unsafe")**: memblokir `.exe` GitHub yang belum ditandatangani di Windows 11 tanpa tombol "Run anyway".
3. **Microsoft Defender Antivirus (`Trojan:Win32/Wacatac.B!ml`)**: mengisolasi atau menghapus installer atau `FreeLLMAPI.exe`.

Akhir `!ml` berarti peringatan berasal dari model machine-learning Defender, bukan kecocokan dengan malware yang dikenal. Model sering memberi tanda pada aplikasi Electron baru yang belum ditandatangani.

### Mengapa ini terjadi

- Bangunan Windows dari GitHub (`FreeLLMAPI-Setup-<version>.exe` dan `FreeLLMAPI-<version>-win.zip`) belum ditandatangani kode.
- Setiap rilis membuat hash file baru, sehingga Windows memperlakukan versi baru sebagai unknown.
- **Mengapa salinan Microsoft Store juga bisa memicu Defender**: Microsoft Store menandatangani paket `.msix` luar, yang memungkinkannya melewati Smart App Control. Ia tidak menambahkan signature Authenticode terpisah ke binari `FreeLLMAPI.exe` di dalamnya. Ketika Defender memindai `FreeLLMAPI.exe` di disk, model machine-learningnya tetap bisa menandainya.

Kami sedang mengerjakan penandatanganan kode Windows untuk rilis GitHub. Kami tidak bisa menjanjikan tanggal. Selama build yang sudah ditandatangani belum live dan membangun reputasi dengan Microsoft, peringatan tersebut dapat muncul pada rilis baru.

## Langkah 1: Verifikasi hash SHA-256

Selalu periksa hash file sebelum melewati peringatan atau memulihkan file yang terisolasi.

1. Buka **PowerShell** di folder tempat Anda mengunduh file.
2. Hitung hash SHA-256-nya:

```powershell
Get-FileHash .\FreeLLMAPI-Setup-<version>.exe -Algorithm SHA256
```

3. Bandingkan keluaran dengan hash resmi untuk rilis tersebut (huruf besar/kecil tidak penting). Anda dapat memeriksa salah satu sumber berikut:
   - Bagian **SHA-256 checksums** di [halaman Rilis GitHub](https://github.com/tashfeenahmed/freellmapi/releases).
   - File `SHA256SUMS.txt` yang dilampirkan pada rilis.
   - Bidang `digest` dari API GitHub: `https://api.github.com/repos/tashfeenahmed/freellmapi/releases/tags/v<version>`.

Setiap file resmi pada setiap rilis dibangun langsung dari sumber bertag oleh workflow GitHub Actions [`desktop-release.yml`](../../../.github/workflows/desktop-release.yml) publik.

**Jika hash tidak cocok, jangan jalankan file tersebut.** Hapus dan unduh lagi hanya dari [halaman Rilis GitHub](https://github.com/tashfeenahmed/freellmapi/releases) resmi atau [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F).

## Langkah 2: Jalankan atau pulihkan aplikasi (hanya setelah hash cocok)

- **Prompt SmartScreen**: klik **More info**, lalu klik **Run anyway**.
- **Blokir Smart App Control**: instal dari [Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F), atau jalankan FreeLLMAPI dengan [Docker Compose](01-install.md#docker-compose).
- **Defender mengisolasi file (`Wacatac.B!ml`)**:
  1. Buka **Windows Security**, lalu **Virus & threat protection**, lalu **Protection history**.
  2. Pilih item FreeLLMAPI yang terisolasi, buka **Actions**, lalu pilih **Restore**.
  3. Jika entri **Threat found** baru muncul untuk file yang sama, pilihnya dan pilih **Allow on device**.

## Cara lain menjalankan FreeLLMAPI di Windows

Jika Anda lebih suka tidak melewati semua prompt keamanan Windows, Anda memiliki dua alternatif:

- **Jalankan dengan Docker**: ikuti panduan [Docker Compose](01-install.md#docker-compose) (tidak perlu `.exe` desktop).
- **Build dari sumber**: kompilasi aplikasi desktop secara lokal mengikuti [`desktop/README.md`](../../../desktop/README.md). Binari yang dibangun lokal tidak membawa Mark-of-the-Web Windows.

## Terkait

- [Install & deploy](01-install.md#desktop-app): instalasi dan pembaruan aplikasi desktop.
- [Masalah umum](../troubleshooting/01-common-issues.md#windows-microsoft-defender-reports-trojanwin32wacatacbml): troubleshooting Defender dan Smart App Control secara detail.