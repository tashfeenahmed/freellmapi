import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { getDb, getDefaultDbPath, getSetting, openSideDb, setSetting } from '../db/index.js';
import { DEFAULT_MIGRATIONS } from '../db/migrate/defaults.js';
import { applyMigrationsSync, runMigrationsSync } from '../db/migrate/runner.js';
import type { Db } from '../db/types.js';
import { encryptionKeyFingerprint, withLoadedEncryptionKey } from '../lib/crypto.js';
import { restrictDirToOwner, restrictToOwner } from '../lib/file-permissions.js';
import type { Scheduler } from '../lib/scheduler.js';
import { readDumpHeader, readDumpStatements, writeDump } from './backup-dump.js';

const SCHEDULE_SETTING = 'backup_schedule';
const LAST_RUN_SETTING = 'backup_last_run_day';

// #1675: the automatic dump sources — the background scheduler and the
// desktop updater's pre-update snapshot — write a full dump each time they
// fire and nothing ever removed one. A single-user desktop install that
// updated a few times a month accumulated 60-70 MB per update indefinitely.
// Manual dumps are the operator's own intent and pre-restore snapshots are
// the only undo for a restore, so neither is ever auto-deleted; only the two
// sources the software creates by itself are bounded, by count. `0` disables
// the prune (the "documented opt-out" the issue asks for).
const DEFAULT_AUTO_DUMP_RETENTION = 10;
export const AUTO_DUMP_SOURCES: ReadonlySet<string> = new Set(['scheduled', 'pre-update']);

export function getAutoDumpRetention(): number {
  const raw = process.env.AUTO_BACKUP_DUMP_RETENTION;
  if (raw === undefined || raw.trim() === '') return DEFAULT_AUTO_DUMP_RETENTION;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_AUTO_DUMP_RETENTION;
  return parsed;
}

/** Bumped whenever the on-disk dump layout changes in a way an older restore
 *  path would misread. Restore refuses anything it does not know. */
const DUMP_FORMAT = 1;

export const BACKUP_SOURCES = ['manual', 'scheduled', 'pre-restore', 'pre-update'] as const;
export type BackupSource = (typeof BACKUP_SOURCES)[number];

export interface BackupSchedule {
  enabled: boolean;
  /** Local wall-clock time, HH:mm. */
  time: string;
  /** Minimum days between automatic backups. */
  intervalDays: number;
  /** Optional sub-directory of the database directory; '' means <db-dir>/backups. */
  backupPath: string;
}

export interface BackupMeta {
  id: number;
  filename: string;
  filesize: number;
  isFull: boolean;
  source: BackupSource;
  createdAt: string;
  tables: string[];
}

const DEFAULT_SCHEDULE: BackupSchedule = {
  enabled: false,
  time: '03:00',
  intervalDays: 1,
  backupPath: '',
};

function httpError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/* ------------------------------------------------------------------ */
/* Table selection                                                    */
/* ------------------------------------------------------------------ */

// Credentials and live login state. A dump is a file an operator downloads,
// mails to themselves and drops in cloud storage; it must not carry the
// password hashes and session tokens that authenticate the dashboard, and
// restoring one must not resurrect deleted accounts or revoked sessions (or
// log the current operator out mid-restore). `settings` is deliberately NOT
// here: routing strategy, the unified key and the proxy config are exactly
// what an operator expects a backup to bring back.
const EXCLUDED_TABLES = new Set(['users', 'sessions', 'url_tokens']);

/** `backups` is the on-disk backup index itself; dumping and restoring it
 *  would wipe the metadata that tracks the files. `migrations` is the schema
 *  ledger, which restore checks rather than overwrites. */
function isInternalTable(name: string): boolean {
  return name === 'migrations' || name === 'backups' || name.startsWith('sqlite_');
}

export function isExcludedTable(name: string): boolean {
  return EXCLUDED_TABLES.has(name);
}

function isBackupableTable(name: string): boolean {
  return !isInternalTable(name) && !isExcludedTable(name);
}

/** Every table a dump may contain, in a stable order. */
export function listTables(db: Db = getDb()): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return rows.map((row) => row.name).filter(isBackupableTable);
}

/* ------------------------------------------------------------------ */
/* Backup directory (confined to the database directory)              */
/* ------------------------------------------------------------------ */

/** The directory that holds the database file. Dumps live beside the data they
 *  came from — never relative to process.cwd(), which depends on how the server
 *  happened to be launched and can sit anywhere on the disk. */
function dataDir(db: Db): string {
  const name = db.name;
  if (name && name !== ':memory:' && db.memory !== true) {
    return path.resolve(path.dirname(path.resolve(name)));
  }
  return path.resolve(path.dirname(path.resolve(getDefaultDbPath())));
}

function isInside(root: string, target: string): boolean {
  if (target === root) return true;
  return target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** Resolve (and create) the directory a dump is written to. `override` is
 *  interpreted relative to the database directory and may not escape it:
 *  an operator-supplied path is otherwise an arbitrary-write primitive, and
 *  `..`, an absolute path or a symlink out of the tree would all take it
 *  there. Both the lexical path and — once the directory exists — its real
 *  path are checked, so a symlink planted inside the data directory does not
 *  widen the hole. */
export function resolveBackupDir(db: Db, override?: string): string {
  const root = dataDir(db);
  const trimmed = override?.trim() ?? '';
  const dir = trimmed ? path.resolve(root, trimmed) : path.join(root, 'backups');
  if (!isInside(root, dir)) {
    throw httpError(`backupPath must stay inside the database directory (${root})`, 400);
  }

  fs.mkdirSync(dir, { recursive: true });
  restrictDirToOwner(dir);

  try {
    const realRoot = fs.realpathSync(root);
    const realDir = fs.realpathSync(dir);
    if (!isInside(realRoot, realDir)) {
      throw httpError(`backupPath resolves outside the database directory (${realRoot})`, 400);
    }
  } catch (err) {
    if ((err as { status?: number }).status === 400) throw err;
    // realpath is best-effort hardening; the lexical check above already ran.
  }

  return dir;
}

/** Validation hook for the schedule route: reject a path the writer would
 *  refuse later, at the moment the operator types it. */
export function assertBackupPathAllowed(db: Db, backupPath: string): void {
  if (!backupPath.trim()) return;
  resolveBackupDir(db, backupPath);
}

/* ------------------------------------------------------------------ */
/* Schedule                                                           */
/* ------------------------------------------------------------------ */

export function readBackupSchedule(): BackupSchedule {
  const raw = getSetting(SCHEDULE_SETTING);
  if (!raw) return { ...DEFAULT_SCHEDULE };
  try {
    const parsed = JSON.parse(raw) as Partial<BackupSchedule>;
    return {
      enabled: parsed.enabled === true,
      time: typeof parsed.time === 'string' && /^\d{2}:\d{2}$/.test(parsed.time) ? parsed.time : DEFAULT_SCHEDULE.time,
      intervalDays: typeof parsed.intervalDays === 'number' && parsed.intervalDays >= 1 ? Math.floor(parsed.intervalDays) : DEFAULT_SCHEDULE.intervalDays,
      backupPath: typeof parsed.backupPath === 'string' ? parsed.backupPath : DEFAULT_SCHEDULE.backupPath,
    };
  } catch {
    return { ...DEFAULT_SCHEDULE };
  }
}

export function writeBackupSchedule(schedule: BackupSchedule): BackupSchedule {
  setSetting(SCHEDULE_SETTING, JSON.stringify(schedule));
  return schedule;
}

/* ------------------------------------------------------------------ */
/* Dump header                                                        */
/* ------------------------------------------------------------------ */

function appliedMigrations(db: Db): string[] {
  const rows = db.prepare('SELECT filename FROM migrations ORDER BY filename').all() as { filename: string }[];
  return rows.map((row) => row.filename);
}

/** Identity of the schema a dump was taken against: the number of applied
 *  migrations plus the latest filename. The rows of a dump only fit that
 *  schema, so restore compares it with the live one. */
export function schemaVersion(db: Db): string {
  return describeSchema(appliedMigrations(db));
}

function describeSchema(migrations: readonly string[]): string {
  return `${migrations.length} migrations, latest ${migrations.at(-1) ?? '(none)'}`;
}

function currentKeyFingerprint(): string {
  return encryptionKeyFingerprint() ?? 'none';
}

interface DumpHeader {
  format: number;
  schema: string;
  /** Null in a dump written before the header listed them. */
  migrations: string[] | null;
  keyFingerprint: string;
  tables: string[];
}

function renderHeader(db: Db, tables: string[], createdAt: string): string {
  return [
    '-- freellmapi database backup',
    `-- format: ${DUMP_FORMAT}`,
    `-- created: ${createdAt}`,
    `-- schema: ${schemaVersion(db)}`,
    `-- migrations: ${appliedMigrations(db).join(', ')}`,
    `-- key-fingerprint: ${currentKeyFingerprint()}`,
    `-- tables: ${tables.join(', ')}`,
    '-- excluded by policy: ' + [...EXCLUDED_TABLES].join(', '),
    '',
  ].join('\n');
}

function splitList(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
}

function readHeaderField(sql: string, field: string): string | null {
  const match = new RegExp(`^--\\s*${field}:\\s*(.*)$`, 'm').exec(sql);
  return match ? match[1].trim() : null;
}

function parseHeader(sql: string): DumpHeader {
  const format = Number.parseInt(readHeaderField(sql, 'format') ?? '', 10);
  const schema = readHeaderField(sql, 'schema');
  const keyFingerprint = readHeaderField(sql, 'key-fingerprint');
  const tablesLine = readHeaderField(sql, 'tables');
  const migrationsLine = readHeaderField(sql, 'migrations');
  if (!Number.isInteger(format) || schema === null || keyFingerprint === null) {
    throw httpError('This file is not a freellmapi backup (its header is missing or damaged).', 400);
  }
  return {
    format,
    schema,
    migrations: migrationsLine === null ? null : splitList(migrationsLine),
    keyFingerprint,
    tables: splitList(tablesLine ?? ''),
  };
}

/* ------------------------------------------------------------------ */
/* Backup creation                                                    */
/* ------------------------------------------------------------------ */

export function createBackup(
  db: Db,
  opts: { tables?: string[]; source?: BackupSource; backupPath?: string } = {},
): BackupMeta {
  const available = listTables(db);
  const requested = (opts.tables ?? []).filter((t) => available.includes(t));
  const isFull = requested.length === 0;
  const tables = isFull ? available : requested;

  if (tables.length === 0) {
    throw httpError('No tables to backup', 400);
  }

  const source: BackupSource = opts.source ?? 'manual';
  const now = new Date();
  const createdAt = now.toISOString();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const prefix = source === 'scheduled' ? 'auto-backup' : source === 'manual' ? 'backup' : source;
  const filename = `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}.sql`;

  const dir = resolveBackupDir(db, opts.backupPath ?? readBackupSchedule().backupPath);
  const filepath = path.join(dir, filename);

  writeDump(db, filepath, renderHeader(db, tables, createdAt), tables);
  restrictToOwner(filepath);

  const filesize = fs.statSync(filepath).size;
  const result = db.prepare(
    'INSERT INTO backups (filename, filepath, filesize, is_full, source, created_at, tables_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(filename, filepath, filesize, isFull ? 1 : 0, source, createdAt, JSON.stringify(tables));

  // #1675: writing a dump is the one moment we know the auto-dump pile needs
  // re-checking. Runs after the insert so the fresh row counts toward the
  // bound, and never fails the backup that just succeeded.
  try {
    pruneAutoDumps(db);
  } catch (err) {
    console.error('[backups] auto-dump retention sweep failed:', err);
  }

  return { id: Number(result.lastInsertRowid), filename, filesize, isFull, source, createdAt, tables };
}

/**
 * Bound the pile of automatic dumps (#1675).
 *
 * The scheduler and the desktop updater append a full dump each and nothing
 * removed them, so disk usage grew forever (the reporter's `backups/` held
 * 60-70 MB per app update). Keeps the newest `AUTO_BACKUP_DUMP_RETENTION`
 * auto dumps per source-agnostic count; `0` keeps every dump (opt-out).
 * Manual and pre-restore dumps are never touched: one is operator intent,
 * the other is the only undo for a restore.
 *
 * Deleting the row reuses deleteBackup's path re-check (a stale or hand-edited
 * row may point outside the data directory; that dump is left alone rather
 * than unlinking an arbitrary file) — so a dump whose file is already gone
 * still loses its index row, which is the half that mattered for the listing.
 */
export function pruneAutoDumps(db: Db, keep = getAutoDumpRetention()): number {
  if (keep <= 0) return 0;
  const stale = db.prepare(`
    SELECT id FROM backups
    WHERE source IN (${[...AUTO_DUMP_SOURCES].map(() => '?').join(', ')})
      AND id NOT IN (
        SELECT id FROM backups
        WHERE source IN (${[...AUTO_DUMP_SOURCES].map(() => '?').join(', ')})
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      )
    ORDER BY id ASC
  `).all(...AUTO_DUMP_SOURCES, ...AUTO_DUMP_SOURCES, keep) as { id: number }[];

  let deleted = 0;
  for (const row of stale) {
    try {
      deleteBackup(db, row.id);
      deleted += 1;
    } catch {
      // Path outside the data directory (or row vanished mid-sweep): not ours
      // to delete; the next sweep tries again, same as today's behaviour.
    }
  }
  return deleted;
}

/* ------------------------------------------------------------------ */
/* Backup listing / download / delete / restore                       */
/* ------------------------------------------------------------------ */

interface BackupRow {
  id: number;
  filename: string;
  filepath: string | null;
  filesize: number;
  is_full: number;
  source: string;
  created_at: string;
  tables_json: string;
}

const SELECT_COLUMNS = 'id, filename, filepath, filesize, is_full, source, created_at, tables_json';

function toMeta(row: BackupRow): BackupMeta {
  let tables: string[] = [];
  try {
    const parsed = JSON.parse(row.tables_json) as unknown;
    if (Array.isArray(parsed)) tables = parsed.map(String);
  } catch {
    tables = [];
  }
  const source: BackupSource = (BACKUP_SOURCES as readonly string[]).includes(row.source)
    ? row.source as BackupSource
    : 'manual';
  return {
    id: row.id,
    filename: row.filename,
    filesize: row.filesize,
    isFull: row.is_full === 1,
    source,
    createdAt: row.created_at,
    tables,
  };
}

export function listBackups(db: Db, opts: { page?: number; pageSize?: number } = {}): { items: BackupMeta[]; total: number } {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, opts.pageSize ?? 20));
  const total = (db.prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number }).n;
  const rows = db.prepare(`SELECT ${SELECT_COLUMNS} FROM backups ORDER BY id DESC LIMIT ? OFFSET ?`).all(pageSize, (page - 1) * pageSize) as BackupRow[];
  return { items: rows.map(toMeta), total };
}

function readBackupRecord(db: Db, id: number): BackupRow {
  const row = db.prepare(`SELECT ${SELECT_COLUMNS} FROM backups WHERE id = ?`).get(id) as BackupRow | undefined;
  if (!row) throw httpError('Backup not found', 404);
  return row;
}

/** The recorded path, re-checked against the data directory on every read: a
 *  row written before the directory moved (or edited by hand) must not become
 *  a way to read or delete a file elsewhere on the disk. */
function backupFilePath(db: Db, row: BackupRow): string {
  const root = dataDir(db);
  const candidate = row.filepath
    ? path.resolve(row.filepath)
    : path.join(resolveBackupDir(db, readBackupSchedule().backupPath), row.filename);
  if (!isInside(root, candidate)) {
    throw httpError('Backup file lies outside the database directory', 400);
  }
  return candidate;
}

export function getBackupFile(db: Db, id: number): { path: string; filename: string } {
  const row = readBackupRecord(db, id);
  const filePath = backupFilePath(db, row);
  if (!fs.existsSync(filePath)) {
    throw httpError('Backup file is missing', 404);
  }
  return { path: filePath, filename: row.filename };
}

export function deleteBackup(db: Db, id: number): void {
  const row = readBackupRecord(db, id);
  const filePath = backupFilePath(db, row);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Metadata removal below still succeeds; a missing file is not fatal.
  }
  db.prepare('DELETE FROM backups WHERE id = ?').run(id);
}

/** Statements naming a table the dump policy excludes. A dump this server
 *  wrote never contains them, so hitting this means the file was edited or
 *  produced elsewhere — and restoring it would overwrite the operator's own
 *  accounts and sessions. Tested against each statement with its quoted values
 *  blanked (`DumpStatement.bare`): a saved chat that says "update users" is row
 *  data, not a statement. */
const EXCLUDED_STATEMENT_RE = new RegExp(
  `\\b(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|REPLACE\\s+INTO|DELETE\\s+FROM|UPDATE(?:\\s+OR\\s+\\w+)?|DROP\\s+TABLE)` +
    `\\s+(?:"?main"?\\s*\\.\\s*)?"?(?:${[...EXCLUDED_TABLES].join('|')})"?\\b`,
  'i',
);

export interface RestoreResult {
  backup: BackupMeta;
  /** Dump of the pre-restore state, written before anything was changed. */
  snapshot: BackupMeta;
}

function writesToExcludedTable(filePath: string): boolean {
  for (const statement of readDumpStatements(filePath)) {
    if (EXCLUDED_STATEMENT_RE.test(statement.bare)) return true;
  }
  return false;
}

/** Replace rows of `tables` in one transaction: better-sqlite3 rolls it back if
 *  any statement throws, so a bad dump leaves the database exactly as it was. */
function replaceRows(db: Db, tables: string[], write: () => void): void {
  // SQLite ignores `PRAGMA foreign_keys` inside a transaction, so it has to be
  // flipped out here. Whole tables are deleted and reloaded, which transiently
  // breaks references between them.
  const foreignKeysWereOn = readForeignKeysPragma(db);
  try {
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      // Replaying historical rows is not new activity. Every trigger on a
      // restored table (the per-key and per-model monthly usage ledgers on
      // `requests`, and any added later) would count them again: in a full
      // restore the ledgers are restored separately; in a partial log restore
      // the existing ledgers remain authoritative. Keep DDL in this same
      // transaction so a failed restore also restores the triggers.
      const triggers = tables.length === 0
        ? []
        : db.prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (${tables.map(() => '?').join(', ')})`,
        ).all(...tables) as { name: string; sql: string }[];
      for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
      write();
      for (const t of triggers) db.exec(t.sql);
    })();
  } finally {
    if (foreignKeysWereOn) {
      try {
        db.pragma('foreign_keys = ON');
      } catch {
        // The restore itself already succeeded or rolled back; the pragma is
        // re-applied on the next connection either way.
      }
    }
  }
}

function loadDump(db: Db, filePath: string, tables: string[]): void {
  replaceRows(db, tables, () => {
    for (const statement of readDumpStatements(filePath)) db.exec(statement.sql);
  });
}

/* ------------------------------------------------------------------ */
/* Restoring a dump from an earlier release                           */
/* ------------------------------------------------------------------ */

/** Migrations that were merged after one with a later date had already been
 *  released, with the `latest` of every release that shipped without them.
 *  Only needed for dumps whose header does not list its migrations. */
const LATE_MIGRATIONS: Readonly<Record<string, readonly string[]>> = {
  '20260901_000003_request_caller.ts': [
    '20260902_000001_analytics_latency_percentile_index.ts',
    '20260903_000002_response_cache.ts',
  ],
  '20260913_000001_request_model_attribution.ts': ['20260915_000001_quota_snapshot_freshness.ts'],
  '20261007_000001_model_probe_status.ts': [
    '20261013_000001_search_engines.ts',
    '20261017_000002_remove_github_provider.ts',
    '20261017_233153_request_failure_attribution.ts',
    '20261019_000001_remove_auray_provider.ts',
    '20261020_000001_key_last_healthy_at.ts',
  ],
  '20261028_000001_custom_media_endpoint_identity.ts': ['20261104_000001_cloudflare_neuron_usage.ts'],
  '20261105_000001_key_verification_basis.ts': ['20261111_000002_profile_routing_strategy.ts'],
  '20261223_000001_routing_tiers.ts': ['20261224_000001_remove_logfare_provider.ts'],
};

/** The migrations an earlier release had applied, or null when this server
 *  cannot tell, for example because the dump is from a newer release. */
function knownMigrations(header: DumpHeader): ReadonlySet<string> | null {
  const known = DEFAULT_MIGRATIONS.map((migration) => migration.filename);
  if (header.migrations) {
    const consistent = describeSchema(header.migrations) === header.schema;
    return consistent && header.migrations.length > 0 && header.migrations.every((name) => known.includes(name))
      ? new Set(header.migrations)
      : null;
  }

  const match = /^(\d+) migrations, latest (\S+)$/.exec(header.schema);
  if (!match || !known.includes(match[2])) return null;
  const count = Number(match[1]);
  const upToLatest = known.filter((name) => name <= match[2]);
  if (upToLatest.length === count) return new Set(upToLatest);
  const withoutLate = upToLatest.filter((name) => !LATE_MIGRATIONS[name]?.includes(match[2]));
  return withoutLate.length === count ? new Set(withoutLate) : null;
}

/** What to replay for a dump at another schema. Refuses one from a newer
 *  release, and refuses when this database itself was opened by a newer one:
 *  this server does not know those schemas. */
function migrationsOfOlderDump(db: Db, header: DumpHeader): ReadonlySet<string> {
  const migrations = knownMigrations(header);
  const applied = new Set(appliedMigrations(db));
  const databaseIsCurrent = applied.size === DEFAULT_MIGRATIONS.length
    && DEFAULT_MIGRATIONS.every((migration) => applied.has(migration.filename));
  if (!migrations || !databaseIsCurrent) {
    throw httpError(
      `This backup was taken at a different schema version (backup: ${header.schema}; database: ${schemaVersion(db)}), ` +
      'and this server cannot convert it. Install the newest version, then restore it again.',
      409,
    );
  }
  return migrations;
}

interface UpgradedDump {
  path: string;
  /** Tables the restore replaces. */
  tables: string[];
}

/** Load an older dump into a temporary database at the schema it was taken
 *  against, then run the migrations released since: the same steps its data
 *  would have gone through on an updated install. */
function upgradeDump(
  filePath: string,
  header: DumpHeader,
  migrations: ReadonlySet<string>,
  dir: string,
): UpgradedDump {
  // Beside the dumps, with the same protection: it holds the same data.
  // One left by a server that was killed during a restore goes first.
  for (const name of fs.readdirSync(dir)) {
    if (/^restore-[0-9a-f]{12}\.tmp$/.test(name)) removeSideDb(path.join(dir, name));
  }
  const sidePath = path.join(dir, `restore-${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(sidePath, '', { mode: 0o600, flag: 'wx' });
  restrictToOwner(sidePath);
  try {
    const side = openSideDb(sidePath);
    try {
      // Thrown away on any failure, so it needs no crash safety.
      side.pragma('journal_mode = MEMORY');
      side.pragma('synchronous = OFF');
      side.pragma('foreign_keys = ON');
      const tables = withLoadedEncryptionKey(() => {
        // Stops the first migration from announcing a unified key it made for
        // this temporary database.
        side.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('unified_api_key', 'restore')");
        applyMigrationsSync(side, migrations);
        // A full dump stands for the whole database of its time, so tables that
        // later migrations add or fill are part of the result.
        const isFull = listTables(side).every((table) => header.tables.includes(table));
        loadDump(side, filePath, header.tables);
        runMigrationsSync(side, 'up');
        return listTables(side).filter((table) => isFull || header.tables.includes(table));
      });
      return { path: sidePath, tables };
    } finally {
      side.close?.();
    }
  } catch (err) {
    removeSideDb(sidePath);
    throw err;
  }
}

function removeSideDb(sidePath: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try {
      fs.rmSync(`${sidePath}${suffix}`, { force: true });
    } catch (err) {
      console.error('[backups] could not delete a temporary restore file:', err);
    }
  }
}

function copyTables(db: Db, source: UpgradedDump): void {
  db.exec(`ATTACH DATABASE '${source.path.replace(/'/g, "''")}' AS restored`);
  try {
    replaceRows(db, source.tables, () => {
      for (const table of source.tables) {
        const columns = (db.prepare(`PRAGMA main.table_info("${table}")`).all() as { name: string }[])
          .map((c) => `"${c.name}"`).join(', ');
        db.exec(`DELETE FROM main."${table}"`);
        db.exec(`INSERT INTO main."${table}" (${columns}) SELECT ${columns} FROM restored."${table}"`);
      }
    });
  } finally {
    db.exec('DETACH DATABASE restored');
  }
}

export function restoreBackup(db: Db, id: number): RestoreResult {
  const row = readBackupRecord(db, id);
  const filePath = backupFilePath(db, row);
  if (!fs.existsSync(filePath)) {
    throw httpError('Backup file is missing', 404);
  }

  const header = parseHeader(readDumpHeader(filePath));

  if (header.format !== DUMP_FORMAT) {
    throw httpError(`This backup uses dump format ${header.format}; this server reads format ${DUMP_FORMAT}.`, 409);
  }

  // A dump only carries rows, not the schema evolution around them. Loading one
  // taken at a different migration state straight into this database would drop
  // columns added since, or insert into columns that no longer exist. One from
  // an earlier release is brought up to date first (upgradeDump).
  const upgradeFrom = header.schema === schemaVersion(db) ? null : migrationsOfOlderDump(db, header);

  // api_keys rows hold AES-GCM ciphertext keyed by ENCRYPTION_KEY. Restoring a
  // dump written under a different key would load provider keys nothing on this
  // server can decrypt — every request would then fail at send time, with the
  // real cause several layers away.
  const fingerprint = currentKeyFingerprint();
  if (header.keyFingerprint !== fingerprint) {
    throw httpError(
      `This backup was written under a different ENCRYPTION_KEY (backup: ${header.keyFingerprint}; server: ${fingerprint}). ` +
      'The stored provider keys could not be decrypted. Restore it on the server that holds the original key.',
      409,
    );
  }

  const offending = header.tables.find(isExcludedTable);
  if (offending || writesToExcludedTable(filePath)) {
    throw httpError(
      `This backup writes to ${offending ?? 'an account or session table'}, which backups never include. Refusing to restore it.`,
      400,
    );
  }

  // Written before a single row changes, so a restore that turns out to be the
  // wrong file is one restore away from being undone.
  const snapshot = createBackup(db, { source: 'pre-restore' });

  let upgraded: UpgradedDump | null = null;
  try {
    if (upgradeFrom) {
      upgraded = upgradeDump(filePath, header, upgradeFrom, path.dirname(filePath));
      copyTables(db, upgraded);
    } else {
      loadDump(db, filePath, header.tables);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw httpError(
      `Restore failed and was rolled back; the database is unchanged (${reason}). ` +
      `A snapshot of the current data was saved as ${snapshot.filename}.`,
      400,
    );
  } finally {
    if (upgraded) removeSideDb(upgraded.path);
  }

  return { backup: toMeta(row), snapshot };
}

function readForeignKeysPragma(db: Db): boolean {
  try {
    const result = db.pragma('foreign_keys') as unknown;
    if (Array.isArray(result) && result[0] && typeof result[0] === 'object') {
      return (result[0] as Record<string, unknown>).foreign_keys === 1;
    }
    if (typeof result === 'object' && result !== null) {
      return (result as Record<string, unknown>).foreign_keys === 1;
    }
  } catch {
    // Drivers without pragma introspection: assume it was on, which is the
    // stricter of the two states to put back.
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Auto-backup scheduler                                              */
/* ------------------------------------------------------------------ */

/** `YYYY-MM-DD` on the server's local calendar. The schedule HH:MM is local
 *  wall time, so the day key and the intervalDays span have to use that same
 *  clock. A UTC date rolls over at a different hour, and the backup then runs
 *  at that hour — twice on the first local day (#1888). Stored values are
 *  already `YYYY-MM-DD`, so an existing backup_last_run_day still compares. */
function localDayKey(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function startBackupScheduler(scheduler: Scheduler): () => void {
  let lastRunDay: string | null = getSetting(LAST_RUN_SETTING) ?? null;

  const tick = (): void => {
    const schedule = readBackupSchedule();
    if (!schedule.enabled) return;

    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    if (hhmm < schedule.time) return;

    const today = localDayKey(now);
    if (lastRunDay === today) return;

    const intervalDays = Math.max(1, schedule.intervalDays);
    if (lastRunDay) {
      const daysSince = Math.floor((Date.parse(today) - Date.parse(lastRunDay)) / 86_400_000);
      if (daysSince < intervalDays) return;
    }

    lastRunDay = today;
    setSetting(LAST_RUN_SETTING, today);
    try {
      createBackup(getDb(), { tables: [], source: 'scheduled', backupPath: schedule.backupPath });
    } catch (err) {
      console.error('[backups] scheduled backup failed:', err);
    }
  };

  const stop = scheduler.every(60_000, tick);
  tick();
  return stop;
}
