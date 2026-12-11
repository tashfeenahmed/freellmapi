/** At most this many images go with one prompt (the server allows 4). */
export const MAX_IMAGES = 4

/** Longest side sent to the model; most vision models downscale past this anyway. */
const MAX_SIDE = 1568
/** Files under this size and within MAX_SIDE are sent as they are. */
const KEEP_BYTES = 1_500_000
const ACCEPTED = /^image\/(png|jpeg|gif|webp)$/

/** A message typed while the agent works, waiting for the turn to end. */
export interface QueuedPrompt {
  prompt: string
  images: string[]
}

/** The image files in a paste, a drop or a file picker, in order. */
export function imageFiles(source: { files: FileList | null } | null): File[] {
  if (!source?.files) return []
  return [...source.files].filter(f => ACCEPTED.test(f.type))
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('could not read the image'))
    reader.readAsDataURL(file)
  })
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('not an image the browser can open'))
    img.src = url
  })
}

/**
 * The image as a data URL small enough to send: big screenshots are scaled so
 * the longest side is at most 1568px and re-encoded as JPEG.
 */
export async function imageToDataUrl(file: File): Promise<string> {
  const url = await readAsDataUrl(file)
  let img: HTMLImageElement
  try {
    img = await loadImage(url)
  } catch {
    return url
  }
  const side = Math.max(img.naturalWidth, img.naturalHeight)
  if (side <= MAX_SIDE && file.size <= KEEP_BYTES) return url
  const scale = Math.min(1, MAX_SIDE / side)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return url
  // JPEG has no transparency: put transparent areas on white.
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.85)
}
