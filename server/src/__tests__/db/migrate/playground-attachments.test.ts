import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../../db/migrate/runner.js';
import { up, down } from '../../../db/migrations/20261211_000001_playground_attachments.js';

// playground_attachments (#2383): images move out of messages_json into their
// own table, keyed by sha256. UP moves existing inline images; DOWN puts them
// back before dropping the table.

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const PNG_SHA = createHash('sha256').update(PNG).digest('hex');
const JPEG = Buffer.from('ffd8ffe0', 'hex');
const JPEG_URI = `data:image/jpeg;base64,${JPEG.toString('base64')}`;

function insertConversation(db: Database.Database, messages: unknown): number {
  const info = db.prepare(`
    INSERT INTO playground_conversations (title, messages_json, created_at_ms, updated_at_ms)
    VALUES ('t', ?, 1, 1)
  `).run(typeof messages === 'string' ? messages : JSON.stringify(messages));
  return Number(info.lastInsertRowid);
}

function transcript(db: Database.Database, id: number): any {
  return JSON.parse((db.prepare('SELECT messages_json FROM playground_conversations WHERE id = ?').get(id) as any).messages_json);
}

describe('20261211_000001_playground_attachments', () => {
  it('moves existing inline images into the table and leaves references', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(db, 'up');
      down(db);
      const a = insertConversation(db, [
        { role: 'user', content: 'look', images: [PNG_URI, JPEG_URI] },
        { role: 'assistant', content: 'ok' },
      ]);
      const b = insertConversation(db, [{ role: 'user', content: 'again', images: [PNG_URI] }]);
      const plain = insertConversation(db, [{ role: 'user', content: 'no images' }]);
      const broken = insertConversation(db, 'not json');

      up(db);

      expect(transcript(db, a)[0].images[0]).toBe(`attachment:${PNG_SHA}`);
      expect(transcript(db, a)[0].images[1]).toMatch(/^attachment:[0-9a-f]{64}$/);
      expect(transcript(db, a)[1]).toEqual({ role: 'assistant', content: 'ok' });
      expect(transcript(db, b)[0].images).toEqual([`attachment:${PNG_SHA}`]);
      expect(transcript(db, plain)).toEqual([{ role: 'user', content: 'no images' }]);
      expect((db.prepare('SELECT messages_json FROM playground_conversations WHERE id = ?').get(broken) as any).messages_json).toBe('not json');

      // Deduplicated: the PNG used twice is stored once.
      const rows = db.prepare('SELECT sha256, mime, size, data FROM playground_attachments ORDER BY mime').all() as any[];
      expect(rows.map(r => [r.mime, r.size])).toEqual([['image/jpeg', JPEG.length], ['image/png', PNG.length]]);
      expect(Buffer.from(rows[1].data).equals(PNG)).toBe(true);

      // Idempotent: a re-run finds only references and changes nothing.
      expect(() => up(db)).not.toThrow();
      expect(transcript(db, b)[0].images).toEqual([`attachment:${PNG_SHA}`]);
    } finally {
      db.close();
    }
  });

  it('down inlines the images again, then drops the table', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(db, 'up');
      down(db);
      const id = insertConversation(db, [{ role: 'user', content: 'look', images: [PNG_URI, JPEG_URI] }]);
      up(db);
      down(db);

      expect(transcript(db, id)[0].images).toEqual([PNG_URI, JPEG_URI]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'playground_attachments'").get()).toBeUndefined();
      expect(() => down(db)).not.toThrow();
    } finally {
      db.close();
    }
  });
});
