[English](../en/install/03-oidc-sso.md) · **Bahasa Indonesia**

# SSO Dasbor dengan OpenID Connect (OIDC)

FreeLLMAPI mendukung masuk **OpenID Connect (OIDC)** opsional untuk dasbor menggunakan **Authorization Code + PKCE (S256)** standar (`openid-client` v6). Ini bekerja dengan penyedia identitas yang di-host sendiri seperti **Authentik**, **Authelia**, **Pocket ID**, dan **Keycloak**, serta IdP yang di-host seperti **Okta**, **Microsoft Entra ID**, dan **Google**.

OIDC bersifat **sepenuhnya opsional**. Ketika `OIDC_ISSUER_URL` dan `OIDC_CLIENT_ID` tidak dikonfigurasi, instalasi lokal, Docker, dan desktop berperilaku sama seperti sebelumnya tanpa panggilan eksternal apa pun.

---

## Cara kerjanya

- **Masuk dasbor:** Ketika OIDC dikonfigurasi, layar login menampilkan tombol **Sign in with \<Provider\>** bersama login email/password (atau menggantikan formulir password bila `OIDC_DISABLE_PASSWORD_LOGIN=true`).
- **Kunci API tidak berubah:** OIDC hanya mengautentikasi pengguna dasbor. `/v1/*`, `/v1beta/*`, `/mcp`, dan endpoint Ollama tetap mengautentikasi dengan kunci API FreeLLMAPI Anda.
- **Kontrol akses fail-closed:** Setiap pengguna dasbor memiliki akses admin penuh ke kunci pemasok yang tersimpan. Karena itu penyediaan otomatis pengguna baru **ditolak** kecuali Anda mengonfigurasi `OIDC_ALLOWED_EMAILS` / `OIDC_ALLOWED_GROUPS` atau secara eksplisit menetapkan `OIDC_ALLOW_ANY_USER=true` (jika akses sudah ditegakkan di IdP Anda).
- **Akun yang ada:** Jika Anda sudah membuat akun dasbor lokal, masuk melalui OIDC dengan email yang sama yang sudah diverifikasi akan menautkan identitas `(issuer, sub)` Anda secara otomatis. Anda dapat mempertahankan login password sebagai fallback atau menonaktifkannya dengan `OIDC_DISABLE_PASSWORD_LOGIN=true`.
- **Tindakan sensitif (tampilkan/ekspor kunci):** Akun OIDC tanpa password tidak dapat memasukkan password lokal saat menampilkan atau mengekspor kunci pemasok. Alih-alih, dialog menampilkan tombol **Re-verify with \<Provider\>** yang menjalankan pemeriksaan OIDC baru (`prompt=login`, `max_age=60`) dan membuka tampilkan/ekspor kunci selama 5 menit.
- **Pemulihan darurat:** Jika IdP Anda tidak tersedia dan `OIDC_DISABLE_PASSWORD_LOGIN=true`, hapus `OIDC_DISABLE_PASSWORD_LOGIN` untuk memulihkan masuk password lokal.

---

## Variabel lingkungan

Semua variabel dapat diatur di `.env` / Docker Compose, atau melalui objek `oidc` di `FREEAPI_CONFIG_JSON` / `FREEAPI_CONFIG_PATH` (variabel lingkungan berpreferensi).

| Variabel | Default | Deskripsi |
| --- | --- | --- |
| `OIDC_ISSUER_URL` | *(unset)* | Wajib. Base URL issuer OIDC Anda (di mana `/.well-known/openid-configuration` dilayani). |
| `OIDC_CLIENT_ID` | *(unset)* | Wajib. Client ID yang terdaftar di IdP Anda. |
| `OIDC_CLIENT_SECRET` | *(unset)* | Opsional. Client secret untuk klien terlindungi. Biarkan tidak diatur untuk klien publik PKCE-only (seperti Pocket ID). |
| `OIDC_REDIRECT_URI` | *(derived)* | URL callback eksplisit (`https://your-host/api/auth/oidc/callback`). **Disarankan di belakang reverse proxy.** |
| `OIDC_SCOPES` | `openid email profile` | Scope OIDC dipisah spasi. Tambahkan `groups` jika IdP Anda menempatkan klaim grup di scope `groups`. |
| `OIDC_PROVIDER_NAME` | `SSO` | Label tombol yang ditampilkan di dasbor (`Sign in with <name>`). |
| `OIDC_ALLOWED_EMAILS` | *(unset)* | Daftar izinkan email dipisah koma (tidak peka huruf besar/kecil). |
| `OIDC_ALLOWED_GROUPS` | *(unset)* | Daftar izinkan grup dipisah koma yang dicocokkan dengan `OIDC_GROUPS_CLAIM` (dicek di token ID dan UserInfo). |
| `OIDC_GROUPS_CLAIM` | `groups` | Nama klaim yang berisi grup pengguna. |
| `OIDC_AUTO_PROVISION` | `true` *(when guarded)* | Buat akun dasbor tanpa password pada masuk OIDC pertama. Ditolak kecuali ada allowlist atau `OIDC_ALLOW_ANY_USER=true`. Set `false` untuk hanya mengizinkan akun lokal yang sudah ada. |
| `OIDC_ALLOW_ANY_USER` | `false` | Secara eksplisit izinkan pengguna terautentikasi apa pun dari issuer untuk menyediakan otomatis (gunakan hanya jika IdP Anda membatasi akses aplikasi). |
| `OIDC_DISABLE_PASSWORD_LOGIN` | `false` | Sembunyikan login email/password dan tolak `POST /api/auth/login` dengan HTTP 403. |
| `OIDC_AUTO_REDIRECT` | `false` | Arahkan kunjungan dasbor tanpa autentikasi langsung ke IdP (berhenti pada error untuk menghindari loop redirect). |
| `OIDC_REQUIRE_VERIFIED_EMAIL` | `true` | Wajibkan `email_verified: true` dari IdP sebelum menautkan atau menyediakan. |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | *(unset)* | Jika disetel dan didukung IdP (`end_session_endpoint`), logout dasbor diarahkan melalui logout RP yang dimulai IdP. |
| `OIDC_ALLOW_INSECURE_HTTP` | `false` | Izinkan panggilan discovery/token `http://` biasa ke issuer LAN non-loopback (`http://localhost` / `127.0.0.1` selalu diizinkan untuk pengembangan lokal). |

> **Di belakang reverse proxy (Caddy, Nginx, Traefik):** Tetapkan `TRUST_PROXY=1` dan `OIDC_REDIRECT_URI=https://llm.example.com/api/auth/oidc/callback`. Menetapkan `OIDC_REDIRECT_URI` secara eksplisit memastikan URL callback selalu cocok dengan yang terdaftar di IdP Anda.

---

## Konfigurasi deklaratif (`FREEAPI_CONFIG_JSON`)

Alih-alih variabel `OIDC_*` individual, Anda dapat mendeklarasikan blok `oidc` di `FREEAPI_CONFIG_JSON` atau `FREEAPI_CONFIG_PATH`:

```json
{
  "oidc": {
    "issuerUrl": "https://auth.example.com/application/o/freellmapi/",
    "clientId": "freellmapi",
    "clientSecret": "replace-with-client-secret",
    "redirectUri": "https://llm.example.com/api/auth/oidc/callback",
    "providerName": "Authentik",
    "scopes": "openid email profile groups",
    "allowedGroups": ["freellmapi-admins"],
    "disablePasswordLogin": true
  }
}
```

---

## Resep penyiapan pemasok

Daftarkan URL callback di IdP Anda sebagai:

```text
https://<your-freellmapi-host>/api/auth/oidc/callback
```

### Authentik

1. Di Authentik, buat **OAuth2/OpenID Provider** (`Client type: Confidential`, `Signing Key: authentik Self-signed Certificate`, `Redirect URI: https://llm.example.com/api/auth/oidc/callback`).
2. Tempelkan ke **Application** baru (slug mis. `freellmapi`).
3. Konfigurasi FreeLLMAPI:

```env
TRUST_PROXY=1
OIDC_ISSUER_URL=https://auth.example.com/application/o/freellmapi/
OIDC_CLIENT_ID=<client-id>
OIDC_CLIENT_SECRET=<client-secret>
OIDC_REDIRECT_URI=https://llm.example.com/api/auth/oidc/callback
OIDC_PROVIDER_NAME=Authentik
OIDC_SCOPES=openid email profile
OIDC_ALLOWED_GROUPS=freellmapi-admins
```

*(Authentik menyertakan `groups` dalam scope `profile` default; verifikasi pemetaan properti Anda jika menggunakan filter grup khusus.)*

### Authelia

1. Tambahkan klien di bawah `identity_providers.oidc.clients` dalam `configuration.yml` Authelia:

```yaml
- client_id: freellmapi
  client_name: FreeLLMAPI
  client_secret: '$pbkdf2-sha512$...'
  public: false
  authorization_policy: two_factor
  require_pkce: true
  pkce_challenge_method: S256
  redirect_uris:
    - https://llm.example.com/api/auth/oidc/callback
  scopes:
    - openid
    - email
    - profile
    - groups
```

2. Konfigurasi FreeLLMAPI:

```env
TRUST_PROXY=1
OIDC_ISSUER_URL=https://auth.example.com
OIDC_CLIENT_ID=freellmapi
OIDC_CLIENT_SECRET=<plain-client-secret>
OIDC_REDIRECT_URI=https://llm.example.com/api/auth/oidc/callback
OIDC_PROVIDER_NAME=Authelia
OIDC_SCOPES=openid email profile groups
OIDC_ALLOWED_GROUPS=admins
```

### Pocket ID

Pocket ID mendukung passkeys dan klien publik PKCE (tanpa client secret):

1. Di Pocket ID, buat **OIDC Client** baru, centang **Public Client (PKCE)**, dan atur URL callback ke `https://llm.example.com/api/auth/oidc/callback`.
2. Konfigurasi FreeLLMAPI:

```env
TRUST_PROXY=1
OIDC_ISSUER_URL=https://id.example.com
OIDC_CLIENT_ID=<pocket-id-client-id>
OIDC_REDIRECT_URI=https://llm.example.com/api/auth/oidc/callback
OIDC_PROVIDER_NAME=Pocket ID
OIDC_ALLOWED_EMAILS=you@example.com
```

### Keycloak

1. Buat klien **OpenID Connect** baru di realm Anda (mis. `myrealm`) dengan **Client authentication** diaktifkan, **Standard flow** diaktifkan, **PKCE Code Challenge Method: S256**, dan Valid Redirect URI `https://llm.example.com/api/auth/oidc/callback`.
2. Jika menggunakan `OIDC_ALLOWED_GROUPS`, tambahkan pemetaan **Group Membership** client scope dengan Token Claim Name `groups` (dan nonaktifkan **Full group path** jika mencocokkan nama grup tanpa jalur).
3. Konfigurasi FreeLLMAPI:

```env
TRUST_PROXY=1
OIDC_ISSUER_URL=https://keycloak.example.com/realms/myrealm
OIDC_CLIENT_ID=freellmapi
OIDC_CLIENT_SECRET=<client-secret>
OIDC_REDIRECT_URI=https://llm.example.com/api/auth/oidc/callback
OIDC_PROVIDER_NAME=Keycloak
OIDC_ALLOWED_GROUPS=freellmapi-admins
```