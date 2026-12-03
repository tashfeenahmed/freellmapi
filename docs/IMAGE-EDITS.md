# Plan: image editing (img2img) through `/v1/images/generations`

**Status: implemented and live-verified.** All planned changes landed;
6491 server tests green, `tsc` clean, eslint clean. Live smoke against the
real Cloudflare credential (2026-12-03): `input_image_0` + prompt on
`flux-2-dev` returned a 1024x1024 edited JPEG in ~10s. One deviation:
source inputs are validated by magic bytes only, not a sharp decode —
keeps Cloudflare edits working on sharp-less installs (its txt2img path
never required sharp); garbage bytes get upstream's honest 400.

Motivation: free img2img already exists on two registered providers — the only
gap is that no request field can carry a source image to them.

- **Cloudflare FLUX.2 [dev] / [klein] 4B/9B**: up to 4 reference images as
  `input_image_0..3` (each ≤512x512) in the multipart form the adapter already
  builds when `meta_json.requestStyle === 'multipart'`. Live capability
  confirmed in Cloudflare's changelog, not just docs.
- **AI Horde v2**: `source_image` (b64) + `source_processing: 'img2img'`
  inside `params`, keyless or with a registered key. `queuedImage` already
  POSTs to this API; it just never sets the field.
- Future, zero extra surface: `pollinations` `flux-kontext` takes an `image`
  URL param once a working free route exists; `google` editing slots in when
  quota returns (branch `feat/google-image-gen`).

## Surface decision

Add `image` to the existing `POST /v1/images/generations` JSON body — string
or array, each entry a base64 string, `data:` URL, or `https://` URL. No new
route, no multipart inbound (OpenAI's `/images/edits` is multipart; we stay
JSON — note the divergence in the API doc). A dedicated edits alias can come
later if asked for; the adapters are the real work and they're identical
either way.

## Changes

### 1. `server/src/routes/proxy.ts`

- `ImageBody`: `image: z.union([z.string(), z.array(z.string()).max(4)]).optional()`.
- Handler passes `image` through to `runImageGeneration` (normalized to
  `string[]`). Bound each entry's length in the schema (~14 MB chars ≈ 10 MB
  binary) so a JSON body can't smuggle an unbounded upload past the
  download guards.

### 2. `server/src/services/media.ts`

- `ImageParams`: `image?: string[]`.
- `canEditImageRow(row)`: `true` for `cloudflare` rows with
  `mediaRequestStyle(row) === 'multipart'` (the FLUX.2 family — klein and dev
  both accept inputs per the changelogs) and `aihorde`.
- In `runImageGeneration`, when `p.image?.length`:
  - `chain = chain.filter(canEditImageRow)`.
  - Empty + a `model` was named → `MediaError('<model> cannot edit images', 400)`
    so a pinned, incapable model tells the caller why instead of reporting an
    empty chain.
  - Empty + auto → fall through to `chainError` (503/no providers is accurate).
  This pre-filter beats letting every txt2img-only adapter 400 its way down
  the chain — same net behaviour, no log spam or wasted credential reserves.
- Shared decode helper `resolveImageInputs(inputs, platform, clientSignal)`
  → `{ bytes: Buffer; mime: string }[]`: data-URL/b64 decoded inline,
  `https://` URLs fetched through `downloadCheckedMedia` (URL assessment,
  redirect hygiene, byte cap — all existing). Called inside each capable
  adapter so the platform label on errors/proxy metrics is right; an
  unpinned failover may re-download a URL once — noted, accepted.
- `cloudflare` case, multipart branch: append each input as
  `form.append('input_image_' + i, new Blob([bytes], { type: mime }))`.
  >4 inputs → 400 (zod already caps).
- `queuedImage` (aihorde branch only): `>1` input → 400; add
  `source_image: bytes.toString('base64')` and
  `source_processing: 'img2img'` to `params`. Denoising strength stays the
  provider default — no new param this PR.
- Every other adapter: untouched — `p.image` is simply ignored because the
  chain never routes an edit request to them.

### 3. Validation

Same pipeline as output validation, run by `resolveImageInputs` on decoded
bytes: b64 charset check, PNG/JPEG/WEBP magic, `cpuCanRunSharp()` + sharp
decode under the 16 MP cap. Malformed input → 400 (caller's fault), decode
failures that look like our problem → 502.

### 4. Tests — `server/src/__tests__/services/image-edits.test.ts`

Clone the electronhub/google skeleton (in-memory DB, seeded rows, mocked
fetch):

- cloudflare multipart row (`meta_json` `{"requestStyle":"multipart"}`) +
  `image` → FormData contains `input_image_0`/`_1` blobs alongside `prompt`.
- aihorde row + `image` → request body carries `source_image` +
  `source_processing: 'img2img'`; second image → 400 before any fetch.
- `model` pinned to a txt2img-only row (e.g. electronhub) + `image` → 400
  'cannot edit', fetch never called.
- auto + `image` → chain skips txt2img rows entirely (first fetch goes to the
  capable row).
- `data:` URL and `https://` URL inputs both normalize; URL fetch goes through
  the assessed-download path (assert the extra GET).
- bad b64 / non-image bytes → 400, no upstream call.

### 5. Docs

- `docs/en/api/01-rest-api.md`: `image` field on `/v1/images/generations`,
  one line noting edits ride the generations endpoint (not OpenAI's
  multipart `/edits`).
- `docs/en/providers/01-supported-platforms.md`: cloudflare + aihorde rows
  note editing support.

## Deliberately out of scope

- `POST /v1/images/edits` alias, multipart inbound, `mask`/inpainting surface
  (Horde supports `source_mask`; OpenAI's edits takes a mask — same surface
  question, follow-up), a `strength`/denoise param, pollinations
  `flux-kontext` (needs a working free route first), n>1 outputs.
- Resizing inputs to ≤512x512 for Cloudflare — upstream 400s clearly; a
  resize would silently change user pixels. Revisit if the error proves
  cryptic.

## Verification

`npm test -w server`, `tsc`, `npm run lint`. Live smoke needs only a curl with
`-F`-equivalent JSON to a seeded local server plus the real cloudflare key —
verify a small PNG round-trips through `flux-2-dev` before opening the PR.
