import { beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { MAX_EXPANDED_IMAGE_BYTES, expandStoredImages, missingImages, storeAttachment, toRef } from '../../services/playground-attachments.js';

const NOTE = { type: 'text', text: '[An earlier image is not included.]' };
const image = (url: string) => ({ type: 'image_url', image_url: { url } });

describe('expandStoredImages', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('puts stored images back and leaves everything else alone', () => {
    const bytes = Buffer.from('picture');
    const ref = toRef(storeAttachment(getDb(), 'image/png', bytes));
    const other = image('https://example.com/a.png');
    const messages: { content?: unknown }[] = [
      { content: 'plain text' },
      { content: [{ type: 'text', text: ref }, image(ref), other, image(`attachment:${'a'.repeat(64)}`)] },
    ];
    expandStoredImages(getDb(), messages);
    expect(messages[0].content).toBe('plain text');
    expect(messages[1].content).toEqual([
      { type: 'text', text: ref },
      image(`data:image/png;base64,${bytes.toString('base64')}`),
      other,
      NOTE,
    ]);
  });

  it('names the images that are gone, once each', () => {
    const ref = toRef(storeAttachment(getDb(), 'image/png', Buffer.from('picture')));
    const gone = `attachment:${'a'.repeat(64)}`;
    expect(missingImages(getDb(), [ref, gone, 'data:image/png;base64,AA==', undefined, gone])).toEqual([gone]);
  });

  it('keeps the newest images when a chat holds more than one request can carry', () => {
    const size = Math.floor(MAX_EXPANDED_IMAGE_BYTES / 2) - 1;
    const messages = [1, 2, 3].map(n => ({
      content: [image(toRef(storeAttachment(getDb(), 'image/png', Buffer.alloc(size, n))))] as unknown[],
    }));
    expandStoredImages(getDb(), messages);
    expect(messages[0].content).toEqual([NOTE]);
    for (const m of messages.slice(1)) expect(JSON.stringify(m.content)).toContain('data:image/png;base64,');
  });
});
