// Stored Playground images (#2383). The server keeps each image once, by the
// SHA-256 of its bytes, and a saved transcript carries "attachment:<sha256>"
// where the data URI used to be. This module is the client half:
//
//   * render: fetch a reference's bytes (the dashboard session is a Bearer
//     header, so a bare <img src> cannot load them) and hand back an object URL;
//   * send to a model: turn references back into data URIs, so /v1 requests
//     look exactly as they always did;
//   * save: send the reference, not the data URI, for an image the server
//     already has, so each PUT stays small however many screenshots the chat holds.

// Relative, not the `@/` alias: the unit tests run under the standalone
// vitest config, which does not carry the app's path aliases.
import { API_BASE, getToken } from './api'

export const ATTACHMENT_REF_PREFIX = 'attachment:'
const REF_PATTERN = /^attachment:([0-9a-f]{64})$/

/** The sha256 inside an "attachment:<sha256>" reference, or null for anything else. */
export function attachmentSha(src: string): string | null {
  return REF_PATTERN.exec(src)?.[1] ?? null
}

export function attachmentPath(sha: string): string {
  return `/api/conversations/attachments/${sha}`
}

// One fetch per image per page load. Failed fetches are forgotten, so the next
// render (or send) tries again.
const blobs = new Map<string, Promise<Blob>>()
const dataUrls = new Map<string, Promise<string>>()
const objectUrls = new Map<string, Promise<string>>()
// data URI -> its stored reference, learned from save responses.
const refsByDataUrl = new Map<string, string>()

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key)
  if (hit) return hit
  const promise = load()
  cache.set(key, promise)
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key)
  })
  return promise
}

export function fetchAttachment(sha: string): Promise<Blob> {
  return cached(blobs, sha, async () => {
    const token = getToken()
    const res = await fetch(`${API_BASE}${attachmentPath(sha)}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    if (!res.ok) throw new Error(`Could not load an image (HTTP ${res.status})`)
    return res.blob()
  })
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`
}

/** An object URL for a stored image, for <img src>. */
export function attachmentObjectUrl(sha: string): Promise<string> {
  return cached(objectUrls, sha, async () => URL.createObjectURL(await fetchAttachment(sha)))
}

/** The data URI a model request needs for one image: references are fetched, data URIs pass through. */
export function resolveImageForRequest(src: string): Promise<string> {
  const sha = attachmentSha(src)
  if (sha === null) return Promise.resolve(src)
  return cached(dataUrls, sha, async () => blobToDataUrl(await fetchAttachment(sha)))
}

export function resolveImagesForRequest(images: string[] = []): Promise<string[]> {
  return Promise.all(images.map(resolveImageForRequest))
}

interface WithImages {
  images?: string[]
}

/**
 * Learn which stored reference each freshly sent data URI became, from a save
 * response laid out like the transcript that was sent. Later saves then send
 * the reference, and a later model request reuses the data URI already in
 * memory instead of fetching it back.
 */
export function rememberStoredImages(sent: WithImages[], saved: WithImages[]): void {
  sent.forEach((message, i) => {
    const savedImages = saved[i]?.images
    if (!message.images || !savedImages) return
    message.images.forEach((src, j) => {
      const ref = savedImages[j]
      const sha = ref ? attachmentSha(ref) : null
      if (sha === null || attachmentSha(src) !== null) return
      refsByDataUrl.set(src, ref)
      if (!dataUrls.has(sha)) dataUrls.set(sha, Promise.resolve(src))
    })
  })
}

/** Swap each data URI the server already stores for its reference. */
export function toImageRefs(images: string[]): string[] {
  return images.map(src => refsByDataUrl.get(src) ?? src)
}

/** Test hook: forget everything cached. */
export function resetAttachmentCaches(): void {
  blobs.clear()
  dataUrls.clear()
  objectUrls.clear()
  refsByDataUrl.clear()
}
