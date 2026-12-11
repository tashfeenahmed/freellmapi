import { describe, it, expect, vi } from 'vitest';
import { deflateSync } from 'node:zlib';
import type { ChatMessage } from '@freellmapi/shared/types.js';

// #2270: an inbound image is a caller's bytes. A small PNG can declare very
// large dimensions; without limitInputPixels sharp decodes it (up to its own
// ~268 MP default, 1 GiB as RGBA), twice when it has alpha. With the limit,
// sharp refuses from the header and the image rides through unchanged.
//
// Own file: sharp is wrapped to record what each sharp(...) call was given.
const { calls } = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('sharp', async (importOriginal) => {
  const real = (await importOriginal<typeof import('sharp')>()).default as unknown as (...a: unknown[]) => unknown;
  return { default: (...args: unknown[]) => { calls.push(args[1]); return real(...args); } };
});

const { normalizeMessageImages } = await import('../../lib/image-normalize.js');

function crc32(bytes: Buffer): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A valid, fully decodable 1-bit palette PNG with a transparent entry (so it
 *  has alpha and takes the stats() path too). Blank rows deflate to almost
 *  nothing: 9000 x 9000 (81 MP) is about 10 KB on the wire. */
function hugeBlankPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 1; ihdr[9] = 3; // bit depth 1, palette
  const raw = Buffer.alloc(height * (1 + Math.ceil(width / 8))); // filter 0, index 0
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('PLTE', Buffer.from([0, 0, 0, 255, 255, 255])),
    pngChunk('tRNS', Buffer.from([0])),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('inbound image normalization pixel limit', () => {
  it('does not decode a small PNG that declares 81 megapixels', async () => {
    const png = hugeBlankPng(9000, 9000);
    expect(png.length).toBeLessThan(64 * 1024);
    const url = `data:image/png;base64,${png.toString('base64')}`;
    const messages: ChatMessage[] = [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] } as any];

    const summary = await normalizeMessageImages(messages, { thresholdBytes: 0 });

    expect(summary.normalized).toBe(0);
    expect((messages[0].content as any[])[0].image_url.url).toBe(url);
    // Every sharp(...) call carried the default limit (64 Mi pixels)...
    expect(calls.length).toBeGreaterThan(0);
    for (const options of calls) expect(options).toMatchObject({ limitInputPixels: 64 * 1024 * 1024 });
    // ...and with that limit sharp refuses this image from its header.
    const real = (await vi.importActual<typeof import('sharp')>('sharp')).default;
    await expect(real(png, { limitInputPixels: 64 * 1024 * 1024 }).stats()).rejects.toThrow(/pixel limit/i);
  });
});
