import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { Db } from '../db/types.js';

// Reading and writing the SQL text of a backup, a piece at a time.
//
// A dump used to be built, and read back, as one JavaScript string. V8 cannot
// hold a string of more than about 512 MB, and blobs take two characters a
// byte, so a database with some 250 MB of chat images could not be backed up
// at all ("Invalid string length"). The desktop updater does not install an
// update without its backup, so those installs also stopped getting updates.

/** Rows are written, and statements therefore restored, in pieces of about
 *  this many characters. One row larger than this is a piece of its own. */
const PIECE_CHARS = 1024 * 1024;
const READ_BYTES = 1024 * 1024;

function httpError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/* ------------------------------------------------------------------ */
/* Writing                                                            */
/* ------------------------------------------------------------------ */

function sqliteEscape(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  const s = String(value);
  // SQLite stops reading SQL at a NUL character, so one pasted into a chat
  // would cut the dump off there and make all of it impossible to restore.
  if (s.includes('\0')) return `CAST(X'${Buffer.from(s, 'utf8').toString('hex')}' AS TEXT)`;
  return `'${s.replace(/'/g, "''")}'`;
}

function sqliteCreateTable(db: Db, table: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined;
  if (!row?.sql) return null;
  return `${row.sql.replace(/^CREATE TABLE/i, 'CREATE TABLE IF NOT EXISTS')};`;
}

/** Write `header` and the given tables to a new file. No BEGIN/COMMIT in the
 *  body: restore runs the whole file inside one db.transaction() so a failure
 *  halfway through rolls the database back to where it started, and a nested
 *  BEGIN would abort that. A failed dump leaves no file behind. */
export function writeDump(db: Db, filepath: string, header: string, tables: string[]): void {
  const fd = fs.openSync(filepath, 'wx', 0o600);
  let pending: string[] = [];
  let pendingChars = 0;
  const flush = (): void => {
    if (pending.length === 0) return;
    // Unlike writeSync, writeFileSync on a descriptor retries short writes.
    fs.writeFileSync(fd, pending.join(''), 'utf8');
    pending = [];
    pendingChars = 0;
  };
  const write = (text: string): void => {
    pending.push(text);
    pendingChars += text.length;
    if (pendingChars >= PIECE_CHARS) flush();
  };

  try {
    write(`${header}\n`);
    for (const table of tables) {
      const create = sqliteCreateTable(db, table);
      if (create) write(`${create}\n`);
      write(`DELETE FROM "${table}";\n`);

      const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
      const insert = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES\n  `;
      let statementChars = 0;
      for (const row of db.prepare(`SELECT * FROM "${table}"`).iterate() as Iterable<Record<string, unknown>>) {
        const values = `(${columns.map((c) => sqliteEscape(row[c])).join(', ')})`;
        write(`${statementChars === 0 ? insert : ',\n  '}${values}`);
        statementChars += values.length;
        if (statementChars >= PIECE_CHARS) {
          write(';\n');
          statementChars = 0;
        }
      }
      if (statementChars > 0) write(';\n');
    }
    flush();
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(filepath, { force: true });
    throw err;
  }
  fs.closeSync(fd);
}

/* ------------------------------------------------------------------ */
/* Reading                                                            */
/* ------------------------------------------------------------------ */

/** The comment lines at the top of a dump. */
export function readDumpHeader(filepath: string): string {
  const fd = fs.openSync(filepath, 'r');
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const lines = buffer.toString('utf8', 0, length).split(/\r?\n/);
    const end = lines.findIndex((line) => !line.startsWith('--'));
    return (end === -1 ? lines : lines.slice(0, end)).join('\n');
  } finally {
    fs.closeSync(fd);
  }
}

export interface DumpStatement {
  sql: string;
  /** The statement with every single-quoted literal (text, and the X'..' blob
   *  form) blanked and every comment removed: only statements and identifiers. */
  bare: string;
}

/** The statements of a dump, one at a time. One left-to-right scan, like
 *  SQLite's tokenizer: a quote inside a comment ("-- the owner's key") or
 *  inside a "quoted identifier" must not open a literal that would hide the
 *  statements after it. */
export function* readDumpStatements(filepath: string): Generator<DumpStatement> {
  const fd = fs.openSync(filepath, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(READ_BYTES);
    let mode: 'code' | 'text' | 'identifier' | 'line' | 'block' = 'code';
    let sql: string[] = [];
    let bare: string[] = [];
    let carry = '';

    for (;;) {
      const length = fs.readSync(fd, buffer, 0, buffer.length, null);
      const last = length === 0;
      const text = carry + (last ? decoder.end() : decoder.write(buffer.subarray(0, length)));
      carry = '';
      let at = 0;

      while (at < text.length) {
        if (mode === 'code') {
          const token = /[;'"]|--|\/\*/g;
          token.lastIndex = at;
          const match = token.exec(text);
          if (!match) {
            // A comment opener can be split over two reads.
            const end = !last && /[-/]$/.test(text) ? text.length - 1 : text.length;
            sql.push(text.slice(at, end));
            bare.push(text.slice(at, end));
            carry = text.slice(end);
            break;
          }
          const piece = text.slice(at, match.index);
          sql.push(piece, match[0]);
          bare.push(piece);
          at = match.index + match[0].length;
          if (match[0] === ';') {
            yield { sql: sql.join(''), bare: `${bare.join('')};` };
            sql = [];
            bare = [];
          } else if (match[0] === "'") {
            bare.push("'");
            mode = 'text';
          } else if (match[0] === '"') {
            bare.push('"');
            mode = 'identifier';
          } else {
            bare.push(' ');
            mode = match[0] === '--' ? 'line' : 'block';
          }
          continue;
        }

        const closer = mode === 'text' ? "'" : mode === 'identifier' ? '"' : mode === 'line' ? '\n' : '*/';
        const index = text.indexOf(closer, at);
        const end = index === -1
          ? (mode === 'block' && !last && text.endsWith('*') ? text.length - 1 : text.length)
          : index + closer.length;
        const piece = text.slice(at, end);
        sql.push(piece);
        if (mode === 'identifier') bare.push(piece);
        else if (mode === 'text' && index !== -1) bare.push("'");
        if (index === -1) {
          carry = text.slice(end);
          break;
        }
        // A doubled quote closes here and opens again at once, which splits
        // the same way as an escaped one.
        mode = 'code';
        at = end;
      }

      if (last) break;
    }

    if (mode === 'text' || mode === 'identifier') {
      throw httpError('This backup file is incomplete: it ends in the middle of a value.', 400);
    }
    if (bare.join('').trim()) yield { sql: sql.join(''), bare: bare.join('') };
  } finally {
    fs.closeSync(fd);
  }
}
