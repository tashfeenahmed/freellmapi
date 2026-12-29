import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'url';
import { runMigrationsSync } from './migrate/runner.js';
import { applyModelPricing } from './model-pricing.js';
import { initEncryptionKey, isEncryptionKeyInitialized, probeStoredSecrets } from '../lib/crypto.js';
import { restrictAllToOwner, restrictDirToOwner } from '../lib/file-permissions.js';
import { nodeSqliteFactory } from './node-sqlite.js';
import type { Db, DbFactory } from './types.js';

export type { Db, DbFactory } from './types.js';
export * from './agent-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.resolve(__dirname, '../../data/freeapi.db');
const runtimeRequire = createRequire(import.meta.url);

let db: Db;
let activeFactory: DbFactory | null = null;

export function getDb(): Db {
  if (!db) {
    throw new Error('Database not initialized. Call initDb() or connectDb() first.');
  }
  return db;
}

/** Open another database file with the driver the server itself uses. */
export function openSideDb(dbPath: string): Db {
  return (activeFactory ?? defaultDbFactory())(dbPath);
}

export function getDefaultDbPath(): string {
  return process.env.FREEAPI_DB_PATH?.trim() || DB_PATH;
}

/**
 * better-sqlite3's constructor. It is an optional dependency, so npm install
 * finishes without it when its native build fails. Its native addon loads later,
 * when the first connection opens, so an addon error is not handled here.
 */
export function loadBetterSqlite(
  load: () => unknown = () => runtimeRequire('better-sqlite3'),
): new (path: string) => unknown {
  try {
    return load() as new (path: string) => unknown;
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException;
    const missing = error?.code === 'MODULE_NOT_FOUND'
      && String(error.message).startsWith("Cannot find module 'better-sqlite3'");
    throw new Error(
      missing
        ? 'better-sqlite3 is not installed. It is an optional dependency, so npm install skips it '
          + 'when its native build fails, for example on a Node.js version with no prebuilt binary.'
        : `better-sqlite3 could not be loaded: ${error instanceof Error ? error.message : String(cause)}`,
      { cause },
    );
  }
}

/** True when this Node has the built-in node:sqlite module without flags (22.13+). */
function nodeSqliteAvailable(): boolean {
  try {
    runtimeRequire('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

/** Seams for tests; production uses the real module loaders and console. */
export interface DbDriverProbe {
  loadBetterSqlite?: () => new (path: string) => unknown;
  nodeSqliteAvailable?: () => boolean;
  warn?: (message: string) => void;
}

/**
 * Picks the SQLite driver. Android always uses node:sqlite. Elsewhere the
 * default is better-sqlite3; when it cannot be loaded (not installed because
 * its native build failed, or built for another Node.js version), the server
 * logs the reason and uses node:sqlite if this Node has it.
 */
export function defaultDbFactory(
  platform: NodeJS.Platform = process.platform,
  probe: DbDriverProbe = {},
): DbFactory {
  if (platform === 'android') return nodeSqliteFactory;

  let BetterSqlite: new (path: string) => unknown;
  try {
    BetterSqlite = (probe.loadBetterSqlite ?? loadBetterSqlite)();
    // Requiring the package does not load its native addon; the first
    // connection does. An in-memory connection checks the addon without
    // touching the database file, so a file error (permissions, a damaged
    // file) still comes from the real open and never changes the driver.
    (new BetterSqlite(':memory:') as Db).close?.();
  } catch (error) {
    const original = error instanceof Error ? error.message : String(error);
    const reason = original.startsWith('better-sqlite3 ')
      ? original
      : `better-sqlite3 could not be loaded: ${original}`;
    if (!(probe.nodeSqliteAvailable ?? nodeSqliteAvailable)()) {
      throw new Error(
        `${reason} Node.js 22.13 or newer has a built-in SQLite driver that the server uses instead. `
          + 'Use that, or install a C++ build toolchain and reinstall dependencies.',
        { cause: error },
      );
    }
    (probe.warn ?? console.warn)(`[db] Using the built-in node:sqlite driver. ${reason}`);
    return nodeSqliteFactory;
  }
  return (resolvedPath) => new BetterSqlite(resolvedPath) as Db;
}

export function connectDb(
  dbPath?: string,
  opts?: {
    /** Create the parent directory if absent. Default: true. Set false in
     *  environments that do not have a writable local filesystem. */
    ensureDir?: boolean;
    /** Factory that constructs the raw Db connection. Default: defaultDbFactory(). */
    factory?: DbFactory;
  },
): Db {
  const resolvedPath = dbPath ?? getDefaultDbPath();
  const isMemory = resolvedPath === ':memory:';
  const ensureDir = opts?.ensureDir ?? true;
  const factory = opts?.factory ?? defaultDbFactory();

  // Gated on ensureDir along with the mkdir: that flag means "this process does
  // not shape the filesystem here", and changing a directory's permissions is
  // exactly that kind of change. It also keeps the warning below from firing on
  // every boot in the read-only environments the flag exists for.
  if (!isMemory && ensureDir) {
    const dataDir = path.dirname(resolvedPath);
    let created = false;
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
      created = true;
    }
    // Before the connection, not after: on Windows the restriction is inherited,
    // so hardening first means the database file is born protected instead of
    // spending its first moments with whatever ACL the parent handed down.
    restrictDataDir(dataDir, created);
  }

  db = factory(resolvedPath);
  activeFactory = factory;
  if (!isMemory) {
    const walResult = db.pragma('journal_mode = WAL') as unknown;
    const journalMode = Array.isArray(walResult)
      ? (walResult[0] as { journal_mode?: unknown } | undefined)?.journal_mode
      : walResult;
    // Safe with WAL (no corruption risk; only the last commits can be lost on
    // power failure) and avoids an fsync per commit on the hot path. Skipped
    // when WAL did not take effect (some network mounts), where NORMAL with a
    // rollback journal carries a small corruption risk.
    if (String(journalMode).toLowerCase() === 'wal') db.pragma('synchronous = NORMAL');
  }
  db.pragma('foreign_keys = ON');
  // The dashboard and the proxy hot path write concurrently; without a busy
  // timeout the loser of a write race gets SQLITE_BUSY immediately and the
  // request fails. Five seconds is far longer than any write here takes.
  db.pragma('busy_timeout = 5000');

  if (!isMemory) restrictDbFilePermissions(resolvedPath);

  console.log(`Database initialized at ${resolvedPath}`);
  return db;
}

/**
 * Whether the directory holding the database may be restricted to this account.
 *
 * The sidecars can only be covered by the directory: SQLite creates `-wal` and
 * `-shm` on the first write and deletes them on the last clean close, so at
 * startup there is nothing there to chmod. But the directory is also shared
 * state — FREEAPI_DB_PATH may point anywhere — and locking down a directory
 * that is not ours is a worse outage than the leak it prevents. Pointing the DB
 * at `/tmp/freeapi.db` must not chmod 0700 `/tmp`.
 *
 * So the rule is ownership by construction rather than a guess about what is
 * safe. Two cases qualify, and nothing else does:
 *
 *   1. We just created the directory. Nothing else can be living in a directory
 *      that did not exist a moment ago.
 *   2. It is the built-in default data directory, which ships as ours.
 *
 * Case 2 is what covers the installed base: an existing deployment already has
 * `server/data`, so case 1 alone would harden new installs and quietly leave
 * every upgrade behind.
 *
 * An operator who points FREEAPI_DB_PATH at a dedicated directory can opt in
 * with FREEAPI_DB_DIR_HARDENING=1, and one who dislikes the default can opt out
 * with =0. It is a deliberate default-on-where-safe rather than a flag, because
 * hardening that only runs when someone remembers to ask for it is the same
 * class of failure as hardening nobody noticed had stopped running.
 */
export function shouldHardenDataDir(
  dataDir: string,
  created: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const override = parseDirHardeningOverride();
  if (override !== undefined) return override;
  if (created) return true;

  // Windows paths are case-insensitive; comparing them case-sensitively would
  // miss `C:\App\Data` vs `c:\app\data` and silently skip the default install.
  const normalize = (p: string): string =>
    platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  return normalize(dataDir) === normalize(path.dirname(DB_PATH));
}

/** Tri-state, matching CSP_UPGRADE_INSECURE_REQUESTS in lib/config.ts: on, off,
 *  or unset to leave the policy above in charge. */
function parseDirHardeningOverride(): boolean | undefined {
  const raw = process.env.FREEAPI_DB_DIR_HARDENING;
  if (raw === undefined || raw.trim() === '') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return undefined;
}

/** Emitted at most once: connectDb runs once in a server, but a test suite
 *  reconnects constantly and does not need the same line each time. */
let warnedUnhardenedDataDir = false;

function restrictDataDir(dataDir: string, created: boolean): void {
  if (!shouldHardenDataDir(dataDir, created)) {
    if (!warnedUnhardenedDataDir) {
      warnedUnhardenedDataDir = true;
      console.log(
        `[db] leaving permissions on ${dataDir} as they are: it is not a directory this server created. ` +
        'The WAL sidecars written there inherit whatever it already grants. ' +
        'Set FREEAPI_DB_DIR_HARDENING=1 if it belongs to this account alone.',
      );
    }
    return;
  }

  if (!restrictDirToOwner(dataDir)) {
    console.warn(
      `[db] could not restrict permissions on ${dataDir}; ` +
      'the database and its WAL sidecars may be readable by other local accounts',
    );
  }
}

/** Restrict the DB and its WAL sidecars to the owner. The file holds encrypted
 *  provider keys plus the dashboard password hash, so it must not be readable by
 *  other local users. Best-effort: a filesystem that cannot express the
 *  restriction must not stop startup — but it now says so instead of failing
 *  silently, because a hardening step nobody can see failing is one nobody
 *  notices is absent.
 *
 *  This pass only ever finds the main file on a clean start; the sidecars do not
 *  exist yet. They are covered by the directory instead — see
 *  shouldHardenDataDir. It still runs for both, because a directory this server
 *  is not allowed to touch can still hold sidecars left behind by an unclean
 *  shutdown, and because the main file predates the directory pass on any
 *  install that upgraded into it. */
function restrictDbFilePermissions(resolvedPath: string): void {
  const failed = restrictAllToOwner(['', '-wal', '-shm'].map(suffix => `${resolvedPath}${suffix}`));
  if (failed.length > 0) {
    console.warn(
      `[db] could not restrict database file permissions (${failed.length} of 3 targets); ` +
      'the database may be readable by other local accounts',
    );
  }
}

export function initDb(
  dbPath?: string,
  opts?: { ensureDir?: boolean; factory?: DbFactory },
): Db {
  const db = connectDb(dbPath, opts);
  // No tables yet means this is a brand-new install (#1870: no-key providers
  // are switched on by default for new installs only).
  const freshDatabase = !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'").get();

  if (process.env.NODE_ENV !== 'development') {
    runMigrationsSync(db, 'up');
  } else {
    // In dev, verify the DB has been initialised. If not, give a clear error.
    const ready = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'"
    ).get();
    if (!ready) {
      console.error(
        '\n  [dev] Database not initialised. Run:\n\n' +
        '    npm run db:migration:up\n\n' +
        '  Then restart the server.\n'
      );
      process.exit(1);
    }
  }

  // Re-apply the paid-equivalent price map (analytics "Est. savings") on every
  // boot, so a release that changes the map reaches existing installs. The
  // legacy baseline migration applies it once; without this, later map changes
  // never landed (#2243). It only writes rows the map lists, and nothing else
  // writes these columns (no dashboard edit, no catalog-sync field).
  applyModelPricing(db);

  if (!isEncryptionKeyInitialized()) initEncryptionKey(db);
  // Recorded once; later boots keep the first answer. Read by
  // services/keyless-defaults.ts ('pending' = new install, not yet applied).
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    .run('keyless_defaults', freshDatabase ? 'pending' : 'skip');

  keyStoreDecryptable = probeStoredSecrets(db);
  if (keyStoreDecryptable === false) {
    console.error(
      '[crypto] The loaded encryption key cannot decrypt the provider keys in this database. ' +
      'Every request will fail with "Unsupported state or unable to authenticate data" and nothing ' +
      'will route until this is fixed. The database and the key file (.encryption-key next to it, ' +
      'or ENCRYPTION_KEY) came from different installs — restore the key that belongs to this ' +
      'database, then restart.',
    );
  }

  return db;
}

let keyStoreDecryptable: boolean | null = null;

/**
 * Result of the boot-time probe: true when the key opens stored secrets, false
 * when it does not, null when the database holds no secret to check. Read by the
 * health and status endpoints so a key mismatch is visible instead of surfacing
 * as one failing provider after another.
 */
export function isKeyStoreDecryptable(): boolean | null {
  return keyStoreDecryptable;
}

export function getUnifiedApiKey(): string {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get() as { value: string };
  return row.value;
}

export function regenerateUnifiedKey(): string {
  const db = getDb();
  const key = `freellmapi-${crypto.randomBytes(24).toString('hex')}`;
  db.prepare("UPDATE settings SET value = ? WHERE key = 'unified_api_key'").run(key);
  return key;
}

// Generic key/value settings accessors (used by routing strategy, etc.).
export function getSetting(key: string): string | undefined {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

export function deleteSetting(key: string): void {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(key);
}
