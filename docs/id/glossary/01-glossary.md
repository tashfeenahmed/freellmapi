[English](../../en/glossary/01-glossary.md) · **Bahasa Indonesia**

# Glosarium

| Istilah | Arti |
| --- | --- |
| **Headroom** | Sisa kuota untuk sebuah model/kunci sebelum rate limit: `1 − max(RPM/RPD/TPM/TPD used)`. `0`=habis, `1`=penuh. Bisa diatur lewat pengaturan `routing_headroom_ramp_start`/`routing_headroom_floor` (`PUT /api/settings/headroom`; `../architecture/01-routing-and-bandit-scoring.md`). |
| **RPD / TPD** | Permintaan / token per hari — jendela kuota harian (`ratelimit.ts:modelWindowUsedFraction`, TTL 5s). Jendela per model adalah 24 jam bergeser, kecuali Google, yang menghitung dari tengah malam Pacific (`ratelimit.ts:dailyWindowMs`). |
| **RPM / TPM** | Permintaan / token per menit — kuota jendela pendek. |
| **Pool key** | Identifier pool kuota bersama (`provider-quota.ts:inferQuotaPoolKey`), mis. `openrouter::free`, `google::project`, `custom::key123`. Kunci dalam pool yang sama berbagi satu alokasi. |
| **Least-remaining** | Strategi pemilihan kunci (`c4c0221`) yang memilih kunci dengan sisa kuota paling banyak di pool (`services/router.ts:getKeySelectionStrategy`), melewati pool `::account`. |
| **`auto:<name>`** | Rantai fallback bernama yang diungkap sebagai model yang bisa dipilih di `GET /v1/models` (`cc1e985`) — mis. `auto:coding` hanya merute lewat rantai itu. `auto:fast`, `auto:smart`, dan alias pengurutan lain meranking semua model yang diaktifkan. |
| **Model-age gate** | Aturan sinkronisasi katalog: model baru menjadi `premium` selama 30 hari lalu `free` pada sinkronisasi bertanda berikutnya (`services/catalog-sync.ts`). |
| **Bandit router** | Router sampling Thompson (`services/router.ts` + `scoring.ts`) yang menyeimbankan posterior keandalan/kecepatan/keintelaman/headroom. Lantai eksplorasi opsional (nonaktif) mencoba model yang belum diukur pertama pada 10% permintaan. |
| **In-flight window** | Jendela deduplikasi permintaan konkurren — **tidak** didedupkan untuk idempotency (`95bc46f`, `services/idempotency.ts:16-20`) — retry konkurren dengan `Idempotency-Key` sama bisa bersaing. |
| **TRUST_PROXY** | Variabel env (`.env.example:446-455`, `lib/config.ts:117-135`) yang diteruskan ke Express `trust proxy` sehingga analytics/penentu rate limit melihat IP klien asli via `X-Forwarded-For`/`Proto`. Default `false` (tanpa pembohongan). |
| **`FREEAPI_SHOT`** | Flag mode tangkapan layar desktop di `desktop/src/main.ts` untuk screenshot. |
| **`freellmapi-…`** | Awalan kunci API seragam (`db/index.ts`) yang dikirim klien sebagai `Authorization: Bearer` di rute `/v1`. |

Lihat juga: [Arsitektur](../architecture/OVERVIEW.md), [Routing & bandit scoring](../architecture/01-routing-and-bandit-scoring.md), [Kuota & cooldown](../architecture/02-quota-and-cooldown-engine.md).
