# Plan: image editing (img2img) through `/v1/images/generations`

**Status: implemented and live-verified.** All planned changes landed; 6491 server tests green, `tsc` clean, eslint clean. Live smoke against the real Cloudflare credential (2026-12-03): `input_image_0` + prompt on `flux-2-dev` returned a 1024x1024 edited JPEG in ~10s. Deviations from the plan below, after review:

- `source_image`/`source_processing` are **top-level** fields of the Horde job body (`GenerationInputStable`), not inside `params`; swagger confirmed, and inside `params` they are silently ignored so the job would serve plain txt2img. The swagger names `source_image` a base64-encoded webp, so the adapter transcodes caller bytes to lossless webp through the already-required sharp decoder. Live-verified (2026-12-04): a real queued job on `stable_diffusion` returned `state: ok` with a valid 512x512 webp.
- Inputs resolve once in `runImageGeneration`, not per adapter; normalized bytes ride `ImageParams.inputImages`. A URL that fails the guard or the download maps to 400 (caller's bad input), not 502.
- Input MIME comes from magic bytes only (the Content-Type header is not trusted); no sharp decode on inputs, so Cloudflare edits still work on sharp-less installs. Garbage bytes get upstream's honest 400.
- URL inputs are `https://` only; b64 and URL paths share one 8 MB cap.

Motivation: free img2img already exists on two registered providers; the only gap was that no request field could carry a source image to them.

- **Cloudflare FLUX.2 [dev] / [klein] 4B/9B**: up to 4 reference images as `input_image_0..3` (each <=512x512) in the multipart form the adapter already builds when `meta_json.requestStyle === 'multipart'`. Live capability confirmed in Cloudflare's changelog, not just docs.
- **AI Horde v2**: `source_image` (b64) + `source_processing: 'img2img'` as top-level job fields (swagger `GenerationInputStable`), keyless or with a registered key. `queuedImage` already POSTs to this API; it just never sets the fields.
- Future, zero extra surface: `pollinations` `flux-kontext` takes an `image` URL param once a working free route exists; `google` editing slots in when quota returns (branch `feat/google-image-gen`).

## Surface decision

Add `image` to the existing `POST /v1/images/generations` JSON body: string or array, each entry a base64 string, `data:` URL, or `https://` URL. No new route, no multipart inbound (OpenAI's `/images/edits` is multipart; we stay JSON; note the divergence in the API doc). A dedicated edits alias can come later if asked for; the adapters are the real work and they're identical either way.

## Changes

### 1. `server/src/routes/proxy.ts`

- `ImageBody`: `image: z.union([z.string().max(16MB), z.array(...).max(4)]).optional()`.
- Handler passes `image` through to `runImageGeneration` (normalized to `string[]`).

### 2. `server/src/services/media.ts`

- `ImageParams`: `image?: string[]` plus `inputImages?: {bytes,mime}[]` carrying the normalized bytes.
- `canEditImageRow(row)`: `true` for `cloudflare` rows with `mediaRequestStyle(row) === 'multipart'` (the FLUX.2 family) and `aihorde`.
- In `runImageGeneration`, when `p.image?.length`: trim the chain to `canEditImageRow`; empty + named model -> 400 `cannot edit images`; empty + auto -> 503. Then `resolveImageInputs` once into `params.inputImages`.
- `cloudflare` case, multipart branch: `form.append('input_image_' + i, new Blob([bytes], { type: mime }))` for each input.
- `queuedImage` (aihorde branch only): `>1` input -> 400; add `source_image` + `source_processing: 'img2img'` as top-level job fields. Denoising strength stays the provider default; no new param this PR.
- Every other adapter: untouched; the chain gate keeps edit requests away from them.

### 3. Validation

`resolveImageInputs` on decoded bytes: b64 charset check, PNG/JPEG/WEBP magic bytes, one 8 MB cap shared by b64 and URL paths. Malformed input -> 400 (caller's fault). No sharp decode on inputs, so Cloudflare edits still work on sharp-less installs.

### 4. Tests: `server/src/__tests__/services/image-edits.test.ts`

Clones the electronhub/google skeleton (in-memory DB, seeded rows, mocked fetch). Covers multipart `input_image_N`, data/URL input forms, pinned 400, auto-chain skipping, Horde root fields, malformed inputs, URL failure mapping.

### 5. Docs

- `docs/en/api/01-rest-api.md`: `image` field on `/v1/images/generations`, one line noting edits ride the generations endpoint (not OpenAI's multipart `/edits`).
- `docs/en/providers/01-supported-platforms.md`: cloudflare + aihorde rows note editing support.
- `server/src/docs/openapi.ts`: `image` property on `ImageRequest`.

## Deliberately out of scope

`POST /v1/images/edits` alias, multipart inbound, `mask`/inpainting surface (Horde supports `source_mask`; OpenAI's edits takes a mask; same surface question, follow-up), a `strength`/denoise param, pollinations `flux-kontext` (needs a working free route first), n>1 outputs. Resizing inputs to <=512x512 for Cloudflare is also out: upstream 400s clearly, while a resize would silently change user pixels.

## Verification

`npm test -w server`, `tsc`, `npm run lint`. Live smoke against a real Cloudflare credential verified an actual FLUX.2-dev edit end to end.
