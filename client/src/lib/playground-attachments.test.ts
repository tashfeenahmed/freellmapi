import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachmentSha,
  rememberStoredImages,
  resetAttachmentCaches,
  resolveImage,
  resolveImages,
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
    expect(await resolveImage(REF)).toBe(DATA_URI)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(new RegExp(`/api/conversations/attachments/${SHA}$`))
    expect((init as RequestInit).headers).toEqual({ Authorization: 'Bearer tok' })
  })

  it('passes data URIs through and fetches each stored image once', async () => {
    const resolved = await resolveImages([DATA_URI, REF, REF])
    expect(resolved).toEqual([DATA_URI, DATA_URI, DATA_URI])
    await resolveImage(REF)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a failed fetch rejects and is retried next time', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(resolveImage(REF)).rejects.toThrow(/404/)
    expect(await resolveImage(REF)).toBe(DATA_URI)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('an image that is gone keeps its reference', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 404 }))
    expect(await resolveImages([REF, DATA_URI])).toEqual([REF, DATA_URI])
  })

  it('after a save, that chat sends references and no other chat does', async () => {
    const sent: ChatMessage[] = [{ role: 'user', content: 'look', images: [DATA_URI] }]
    const saved: ChatMessage[] = [{ role: 'user', content: 'look', images: [REF] }]
    expect(toStoredMessages(sent, 1)[0].images).toEqual([DATA_URI])

    rememberStoredImages(1, sent, saved)

    expect(toImageRefs(1, [DATA_URI, 'data:image/png;base64,AAAA'])).toEqual([REF, 'data:image/png;base64,AAAA'])
    expect(toStoredMessages(sent, 1)[0].images).toEqual([REF])
    // The server deletes an image with the last chat that uses it, so another
    // chat with the same picture sends the picture itself.
    expect(toStoredMessages(sent, 2)[0].images).toEqual([DATA_URI])
    expect(toStoredMessages(sent)[0].images).toEqual([DATA_URI])
    // The live transcript still renders its own data URI.
    expect(sent[0].images).toEqual([DATA_URI])
    expect(await resolveImage(REF)).toBe(DATA_URI)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
