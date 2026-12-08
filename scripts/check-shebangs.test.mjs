import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const projectRoot = resolve(import.meta.dirname, '..');
const scriptExtensions = /\.(?:ts|js|mjs|cjs|sh)$/;
// A shebang that hardcodes the Termux prefix only works on that one device and
// breaks every other OS that executes the file directly. `#!/usr/bin/env` keeps
// interpreter lookup on PATH, which is what the scripts in this repo use.
const termuxShebang = /^#!\/data\/data\/com\.termux\//;

function hasTermuxShebang(firstLine) {
  return termuxShebang.test(firstLine);
}

test('detects a hardcoded Termux shebang and ignores portable ones', () => {
  assert.equal(hasTermuxShebang('#!/data/data/com.termux/files/usr/bin/env node'), true);
  assert.equal(hasTermuxShebang('#!/data/data/com.termux/files/usr/bin/env bash'), true);
  assert.equal(hasTermuxShebang('#!/usr/bin/env node'), false);
  assert.equal(hasTermuxShebang('#!/bin/bash'), false);
  assert.equal(hasTermuxShebang('const x = 1;'), false);
});

test('tracked scripts do not hardcode a Termux interpreter path', () => {
  const files = execFileSync('git', ['ls-files', '-z'], {
    cwd: projectRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => file !== '' && scriptExtensions.test(file));

  const offenders = [];
  for (const file of files) {
    const firstLine = readFileSync(join(projectRoot, file), 'utf8').split('\n', 1)[0];
    if (hasTermuxShebang(firstLine)) {
      offenders.push(`${file}: ${firstLine}`);
    }
  }

  assert.deepEqual(
    offenders,
    [],
    'Tracked scripts must use `#!/usr/bin/env ...`, not a device-specific Termux path',
  );
});
