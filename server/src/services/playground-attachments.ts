import { createHash } from 'node:crypto';
import type { Db } from '../db/types.js';

// Playground image attachments (#2383). A screenshot used to be stored inline
// in playground_conversations.messages_json as a base64 data URI, so two of
// them pushed a transcript past the JSON size cap and every later save of that
// chat failed. Images now live once each in playground_attachments, keyed by
// the SHA-256 of their bytes, and the transcript holds a short reference
// ("attachment:<sha256>") in their place. The same image sent twice, or in two
// conversations, is stored once.

export const ATTACHMENT_REF_PREFIX = 'attachment:';
const REF_PATTERN = /^attachment:([0-9a-f]{64})$/;
const SHA_PATTERN = /^[0-9a-f]{64}$/;

/** Image types the Playground composer can produce (client/src/lib/attachments.ts). */
export const ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

/**
 * Largest single image accepted, in decoded bytes. Matches the composer's own
 * per-image cap (MAX_IMAGE_BYTES in client/src/lib/attachments.ts): the client
 * downscales and re-encodes until an image fits, so anything bigger did not
 * come from the Playground.
 */
export const MAX_ATTACHMENT_BYTES = 1_200_000;

const DATA_URI_PATTERN = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i;

export function isSha256(value: string): boolean {
  return SHA_PATTERN.test(value);
}

/** The sha256 inside an "attachment:<sha256>" reference, or null. */
export function refSha(value: string): string | null {
  return REF_PATTERN.exec(value)?.[1] ?? null;
}

export function toRef(sha: string): string {
  return `${ATTACHMENT_REF_PREFIX}${sha}`;
}

/** Split a base64 data URI into its mime type and bytes; null when it is not one. */
export function parseDataUri(value: string): { mime: string; bytes: Buffer } | null {
  if (!value.startsWith('data:')) return null;
  const match = DATA_URI_PATTERN.exec(value);
  if (!match) return null;
  return { mime: match[1].toLowerCase(), bytes: Buffer.from(match[2], 'base64') };
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Store one image (a no-op when the same bytes are already stored) and return its sha256. */
export function storeAttachment(db: Db, mime: string, bytes: Buffer, now = Date.now()): string {
  const sha = sha256(bytes);
  db.prepare(`
    INSERT OR IGNORE INTO playground_attachments (sha256, mime, data, size, created_at_ms)
    VALUES (?, ?, ?, ?, ?)
  `).run(sha, mime, bytes, bytes.length, now);
  return sha;
}

export function getAttachment(db: Db, sha: string): { mime: string; data: Buffer } | undefined {
  const row = db.prepare('SELECT mime, data FROM playground_attachments WHERE sha256 = ?')
    .get(sha) as { mime: string; data: Uint8Array } | undefined;
  // better-sqlite3 hands back a Buffer, node:sqlite a Uint8Array.
  return row ? { mime: row.mime, data: Buffer.from(row.data) } : undefined;
}

export class AttachmentError extends Error {
  constructor(message: string, readonly status: 400 | 413 = 400) {
    super(message);
  }
}

interface MessageWithImages {
  images?: string[];
}

/**
 * Move every inline image out of a validated transcript into
 * playground_attachments and return the transcript with references in their
 * place. References the client sends back are kept, even when the image is gone:
 * one missing picture must not cost the user the chat. Throws AttachmentError on
 * a malformed or non-image data URI, or an image over the cap.
 * Call inside the same transaction as the row write.
 */
export function externaliseImages<T extends MessageWithImages>(db: Db, messages: T[], now = Date.now()): T[] {
  return messages.map(message => {
    if (!message.images || message.images.length === 0) return message;
    const images = message.images.map(image => {
      if (refSha(image) !== null) return image;
      const parsed = parseDataUri(image);
      if (!parsed || !(ATTACHMENT_MIME_TYPES as readonly string[]).includes(parsed.mime)) {
        throw new AttachmentError('Images must be PNG, JPEG, WebP or GIF data URIs, or stored attachment references');
      }
      if (parsed.bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new AttachmentError(
          `Image is too large (${Math.round(parsed.bytes.length / 1000)} KB; the limit is ${MAX_ATTACHMENT_BYTES / 1000} KB)`,
          413,
        );
      }
      return toRef(storeAttachment(db, parsed.mime, parsed.bytes, now));
    });
    return { ...message, images };
  });
}

/**
 * Delete stored images no conversation refers to any more. A reference is a
 * fixed 75-character string, so a substring match over the stored JSON is
 * exact. Returns how many rows went.
 */
export function deleteOrphanAttachments(db: Db): number {
  const info = db.prepare(`
    DELETE FROM playground_attachments
     WHERE NOT EXISTS (
       SELECT 1 FROM playground_conversations
        WHERE instr(messages_json, '${ATTACHMENT_REF_PREFIX}' || playground_attachments.sha256) > 0
     )
  `).run();
  return info.changes;
}

/** The references in these images that the server no longer has an image for. */
export function missingImages(db: Db, images: unknown[]): string[] {
  const stored = db.prepare('SELECT 1 FROM playground_attachments WHERE sha256 = ?');
  return [...new Set(images)].filter((image): image is string => {
    const sha = typeof image === 'string' ? refSha(image) : null;
    return sha !== null && !stored.get(sha);
  });
}

/** Stored images put into one model request: about 20 MB as base64, the most a provider accepts. */
export const MAX_EXPANDED_IMAGE_BYTES = 15 * 1024 * 1024;

/**
 * The Playground sends "attachment:<sha256>" for an image this server already
 * stores, so a long chat does not upload every screenshot again with each
 * message. Put the images back, newest first; one that is gone or no longer
 * fits becomes a short note, so the model knows it was there. Edits in place.
 */
export function expandStoredImages(db: Db, messages: { content?: unknown }[]): void {
  let left = MAX_EXPANDED_IMAGE_BYTES;
  for (const message of [...messages].reverse()) {
    if (!Array.isArray(message.content)) continue;
    message.content = message.content.map((block: { type?: string; image_url?: { url?: unknown } }) => {
      const url = block?.type === 'image_url' ? block.image_url?.url : undefined;
      const sha = typeof url === 'string' ? refSha(url) : null;
      if (sha === null) return block;
      const image = getAttachment(db, sha);
      if (!image || image.data.length > left) {
        left = image ? 0 : left;
        return { type: 'text', text: '[An earlier image is not included.]' };
      }
      left -= image.data.length;
      return { ...block, image_url: { ...block.image_url, url: `data:${image.mime};base64,${image.data.toString('base64')}` } };
    });
  }
}
