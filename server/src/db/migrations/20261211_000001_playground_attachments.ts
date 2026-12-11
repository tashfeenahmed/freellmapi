// Migration: Playground image attachments stored once, by hash (#2383)
// Created: 2026-12-11
//
// DOWN: reversible (inlines the images back, then drops the table)
//
// Playground images used to be stored inline in
// playground_conversations.messages_json as base64 data URIs. Two screenshots
// pushed a transcript past the router's JSON size cap, and from then on every
// save of that conversation failed. This table holds each image once, keyed by
// the SHA-256 of its bytes; the transcript keeps "attachment:<sha256>" in the
// image's place.
//
// UP also moves the images already stored inline into the table, so existing
// conversations shrink at once. DOWN puts them back as data URIs before it
// drops the table, so no conversation loses an image on a rollback.
//
// The data step is self-contained on purpose (no imports from the router or
// services): a migration must keep doing what it did when it shipped.

import { createHash } from 'node:crypto';
import type { Db } from '../types.js';

const DATA_URI = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i;
const REF = /^attachment:([0-9a-f]{64})$/;

interface StoredMessage {
  images?: unknown;
  [key: string]: unknown;
}

function parseTranscript(json: string): StoredMessage[] | null {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Rewrite every images[] entry of every conversation; rows with no change are left alone. */
function rewriteImages(db: Db, map: (image: string) => string): void {
  const rows = db.prepare('SELECT id, messages_json FROM playground_conversations').all() as {
    id: number;
    messages_json: string;
  }[];
  const update = db.prepare('UPDATE playground_conversations SET messages_json = ? WHERE id = ?');
  for (const row of rows) {
    const messages = parseTranscript(row.messages_json);
    if (!messages) continue;
    let changed = false;
    const next = messages.map(message => {
      if (!message || !Array.isArray(message.images)) return message;
      const images = message.images.map(image => {
        if (typeof image !== 'string') return image;
        const mapped = map(image);
        if (mapped !== image) changed = true;
        return mapped;
      });
      return { ...message, images };
    });
    if (changed) update.run(JSON.stringify(next), row.id);
  }
}

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS playground_attachments (
      sha256 TEXT PRIMARY KEY,
      mime TEXT NOT NULL,
      data BLOB NOT NULL,
      size INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
  `);

  const insert = db.prepare(`
    INSERT OR IGNORE INTO playground_attachments (sha256, mime, data, size, created_at_ms)
    VALUES (?, ?, ?, ?, ?)
  `);
  const now = Date.now();
  db.transaction(() => {
    rewriteImages(db, image => {
      const match = DATA_URI.exec(image);
      if (!match) return image;
      const bytes = Buffer.from(match[2], 'base64');
      const sha = createHash('sha256').update(bytes).digest('hex');
      insert.run(sha, match[1].toLowerCase(), bytes, bytes.length, now);
      return `attachment:${sha}`;
    });
  })();
}

export function down(db: Db): void {
  const exists = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'playground_attachments'",
  ).get();
  if (exists) {
    const select = db.prepare('SELECT mime, data FROM playground_attachments WHERE sha256 = ?');
    db.transaction(() => {
      rewriteImages(db, image => {
        const match = REF.exec(image);
        if (!match) return image;
        const row = select.get(match[1]) as { mime: string; data: Uint8Array } | undefined;
        // A dangling reference cannot be inlined; leave it rather than drop the turn.
        if (!row) return image;
        return `data:${row.mime};base64,${Buffer.from(row.data).toString('base64')}`;
      });
    })();
  }
  db.exec('DROP TABLE IF EXISTS playground_attachments;');
}
