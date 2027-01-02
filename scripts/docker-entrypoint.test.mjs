import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');

function fixture(t, uid) {
  const dir = mkdtempSync(join(root, '.entrypoint-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls');
  const stub = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('id', `case "$*" in '-u') echo ${uid};; '-u node'|'-g node') echo 1000;; *) exit 99;; esac`);
  for (const command of ['mkdir', 'chown', 'stat', 'setpriv']) {
    stub(command, `echo 'unexpected ${command}' >&2; exit 99`);
  }
  const run = (args, env = {}) => spawnSync('/bin/sh', [join(root, 'docker-entrypoint.sh'), ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      FREEAPI_DB_PATH: '',
      FREEAPI_DB_BACKUP_PATH: '',
      TEST_LOG: log,
      ...env,
    },
  });
  return { dir, log, stub, run };
}

test('startup as node (--user node) executes the command without attempting ownership repair', (t) => {
  const { run } = fixture(t, 1000);
  const result = run([process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1))); process.exit(23)', 'argument with spaces']);
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['argument with spaces']);
  assert.equal(result.stderr, '');
});

test('default root startup repairs configured storage and drops privileges before exec', (t) => {
  const { dir, log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'printf "chown %s\\n" "$*" >> "$TEST_LOG"');
  stub('setpriv', 'printf "setpriv %s %s %s %s\\n" "$1" "$2" "$3" "$4" >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'console.log("started")'], {
    FREEAPI_DB_PATH: join(dir, 'database.db'),
    FREEAPI_DB_BACKUP_PATH: join(dir, 'backup.db'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'started\n');
  const calls = readFileSync(log, 'utf8');
  assert.equal(calls.split(`chown -R 1000:1000 ${dir}\n`).length - 1, 2);
  assert.ok(calls.endsWith('setpriv --reuid=node --regid=node --init-groups --\n'));
});

test('root startup still drops privileges when storage ownership cannot be repaired', (t) => {
  const { dir, log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'exit 1');
  stub('setpriv', 'echo dropped >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'process.exit(0)'], {
    FREEAPI_DB_PATH: join(dir, 'database.db'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /could not chown/);
  assert.equal(readFileSync(log, 'utf8'), 'dropped\n');
});

test('docker workflow lowercases IMAGE before its first use in both jobs', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'docker.yml'), 'utf8').replace(/\r\n?/g, '\n');
  const lines = workflow.split('\n');
  const jobsIdx = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  assert.notEqual(jobsIdx, -1, 'missing jobs section');

  const jobs = new Map();
  let current = null;
  for (const line of lines.slice(jobsIdx + 1)) {
    if (/^\S/.test(line) && !line.startsWith('#')) break;
    const match = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
    if (match) {
      current = match[1];
      jobs.set(current, []);
    } else if (current) {
      jobs.get(current).push(line);
    }
  }

  for (const name of ['build', 'merge']) {
    const job = jobs.get(name)?.join('\n');
    assert.ok(job, `missing ${name} job`);
    const lowercaseIdx = job.search(/echo\s+"IMAGE=\$\{IMAGE,,\}"\s*>>\s*"\$GITHUB_ENV"/);
    assert.notEqual(lowercaseIdx, -1, `${name} job must lowercase IMAGE into GITHUB_ENV`);
    const firstUseIdx = job.search(/\$\{\{\s*env\.IMAGE\s*\}\}|\$\{IMAGE\}|\$IMAGE\b/);
    assert.notEqual(firstUseIdx, -1, `${name} job must reference IMAGE`);
    assert.ok(lowercaseIdx < firstUseIdx, `${name} job must lowercase IMAGE before its first use`);
  }
});
