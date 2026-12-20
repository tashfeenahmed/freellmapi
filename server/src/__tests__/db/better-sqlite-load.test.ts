import { describe, expect, it } from 'vitest';
import { loadBetterSqlite } from '../../db/index.js';

function moduleNotFound(name: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`Cannot find module '${name}'\nRequire stack:\n- /app/server/src/db/index.ts`), {
    code: 'MODULE_NOT_FOUND',
  });
}

describe('loadBetterSqlite (#2440)', () => {
  it('returns the constructor when the module loads', () => {
    class FakeDatabase {}
    expect(loadBetterSqlite(() => FakeDatabase)).toBe(FakeDatabase);
  });

  it('explains the optional dependency when better-sqlite3 is missing', () => {
    const cause = moduleNotFound('better-sqlite3');
    let thrown: Error | undefined;
    try {
      loadBetterSqlite(() => { throw cause; });
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown?.message).toMatch(/^better-sqlite3 is not installed\. It is an optional dependency/);
    expect(thrown?.cause).toBe(cause);
  });

  it('passes on the message when the installed package itself fails to load', () => {
    // better-sqlite3 is present but one of its own files is missing or broken:
    // "not installed" would be wrong, so the original message is shown.
    expect(() => loadBetterSqlite(() => { throw moduleNotFound('./util'); }))
      .toThrow("better-sqlite3 could not be loaded: Cannot find module './util'");
    expect(() => loadBetterSqlite(() => { throw new SyntaxError('Unexpected token'); }))
      .toThrow('better-sqlite3 could not be loaded: Unexpected token');
  });
});
