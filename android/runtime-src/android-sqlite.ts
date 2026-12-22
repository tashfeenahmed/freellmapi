import { existsSync } from 'node:fs';
import type { Db, DbFactory, DbStatement } from '../../server/src/db/types.js';

interface NativeStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
}

interface NativeDatabase {
  prepare(sql: string): NativeStatement;
  exec(sql: string): void;
  pragma(source: string): unknown[];
  close(): void;
}

interface NativeSqliteModule {
  openDatabase(path: string): NativeDatabase;
}

let cachedAddon: NativeSqliteModule | null = null;

function loadNativeSqlite(): NativeSqliteModule {
  if (cachedAddon) return cachedAddon;

  const nativePath = process.env.FREELLM_SQLITE_NATIVE_PATH?.trim();
  if (!nativePath) {
    throw new Error('FREELLM_SQLITE_NATIVE_PATH is not set; native SQLite addon cannot load.');
  }
  if (!existsSync(nativePath)) {
    throw new Error(`Native SQLite addon not found at ${nativePath}`);
  }

  const mod = { exports: {} as NativeSqliteModule };
  // Load directly from Android's trusted nativeLibraryDir (SELinux-allowed).
  (process as unknown as { dlopen(m: { exports: unknown }, p: string): void }).dlopen(mod, nativePath);
  if (typeof mod.exports?.openDatabase !== 'function') {
    throw new Error(`Native SQLite addon at ${nativePath} did not export openDatabase()`);
  }
  cachedAddon = mod.exports;
  return cachedAddon;
}

function wrapStatement(stmt: NativeStatement): DbStatement {
  return {
    get: (...params) => stmt.get(...params),
    all: (...params) => stmt.all(...params),
    run: (...params) => stmt.run(...params),
  };
}

/**
 * Android DbFactory backed by our NDK-compiled SQLite C amalgamation N-API addon.
 * Mirrors the synchronous Db contract and nested savepoint semantics of node-sqlite.ts.
 */
export const androidSqliteFactory: DbFactory = (resolvedPath) => {
  const native = loadNativeSqlite();
  const raw = native.openDatabase(resolvedPath);
  let transactionDepth = 0;
  let savepointSequence = 0;

  return {
    name: resolvedPath,
    memory: resolvedPath === ':memory:',
    prepare: (sql) => wrapStatement(raw.prepare(sql)),
    exec: (sql) => raw.exec(sql),
    pragma: (source) => raw.pragma(source),
    close: () => raw.close(),
    transaction: <F extends (...args: any[]) => unknown>(fn: F): F => {
      const wrapped = function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
        const outermost = transactionDepth === 0;
        const savepoint = `freellmapi_tx_${++savepointSequence}`;

        raw.exec(outermost ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
        transactionDepth += 1;

        try {
          const result = fn.apply(this, args) as ReturnType<F>;
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            throw new Error('SQLite transaction callbacks must be synchronous');
          }
          raw.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (error) {
          try {
            if (outermost) {
              raw.exec('ROLLBACK');
            } else {
              raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
            }
          } catch {
            // Preserve the original callback/commit error.
          }
          throw error;
        } finally {
          transactionDepth -= 1;
        }
      };
      return wrapped as F;
    },
  };
};
