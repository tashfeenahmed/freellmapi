import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachmentSha,
  rememberStoredImages,
  resetAttachmentCaches,
  resolveImageForRequest,
  resolveImagesForRequest,
  toImageRefs,
} from './playground-attachments'
import { toStoredMessages, type ChatMessage } from './playground-conversations'

const SHA = 'a'.repeat(64)
const REF = `attachment:${SHA}`
const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
const DATA_URI = `data:image/png;base64,${Buffer.from(BYTES).toString('base64')}`

describe('playground attachments', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetAttachmentCaches()
    // Node environment: no localStorage, so stand in the one key api.ts reads.
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'freellmapi_dashboard_token' ? 'tok' : null) })
    fetchMock = vi.fn(async () => new Response(new Blob([BYTES], { type: 'image/png' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('recognises only well-formed references', () => {
    expect(attachmentSha(REF)).toBe(SHA)
    expect(attachmentSha(DATA_URI)).toBeNull()
    expect(attachmentSha('attachment:xyz')).toBeNull()
  })

  it('resolves a reference to the same data URI the model always got, with the session token', async () => {
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(new RegExp(`/api/conversations/attachments/${SHA}$`))
    expect((init as RequestInit).headers).toEqual({ Authorization: 'Bearer tok' })
  })

  it('passes data URIs through and fetches each stored image once', async () => {
    const resolved = await resolveImagesForRequest([DATA_URI, REF, REF])
    expect(resolved).toEqual([DATA_URI, DATA_URI, DATA_URI])
    await resolveImageForRequest(REF)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a failed fetch rejects and is retried next time', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(resolveImageForRequest(REF)).rejects.toThrow(/404/)
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('after a save, sends references for stored images and reuses the bytes in memory', async () => {
    const sent: ChatMessage[] = [{ role: 'user', content: 'look', images: [DATA_URI] }]
    const saved: ChatMessage[] = [{ role: 'user', content: 'look', images: [REF] }]
    expect(toStoredMessages(sent)[0].images).toEqual([DATA_URI])

    rememberStoredImages(sent, saved)

    expect(toImageRefs([DATA_URI, 'data:image/png;base64,AAAA'])).toEqual([REF, 'data:image/png;base64,AAAA'])
    expect(toStoredMessages(sent)[0].images).toEqual([REF])
    // The live transcript still renders and sends its own data URI.
    expect(sent[0].images).toEqual([DATA_URI])
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
