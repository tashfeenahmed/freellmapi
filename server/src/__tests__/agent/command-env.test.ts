import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildCommandEnv, runCommandTool } from '../../agent/index.js';

describe('buildCommandEnv', () => {
  it('keeps only allowlisted keys, preserving their case', () => {
    const out = buildCommandEnv({
      ENCRYPTION_KEY: 'secret',
      FREEAPI_DB_PATH: '/db',
      PORT: '3001',
      HOST: '0.0.0.0',
      GROQ_API_KEY: 'gsk',
      NODE_ENV: 'production',
      Path: 'C:\\bin',
      LC_ALL: 'C',
    });
    expect(out).toEqual({ Path: 'C:\\bin', LC_ALL: 'C' });
  });

  it('matches parenthesised keys literally', () => {
    expect(buildCommandEnv({ 'ProgramFiles(x86)': 'C:\\pf', PROGRAMFILES: 'C:\\p' }))
      .toEqual({ 'ProgramFiles(x86)': 'C:\\pf', PROGRAMFILES: 'C:\\p' });
  });
});

describe('run_command environment', () => {
  let tempDir: string;
  let saved: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'freellm-agent-env-'));
    saved = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = 'super-secret';
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = saved;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });

  it('does not leak ENCRYPTION_KEY to commands', async () => {
    const res = await runCommandTool.execute(
      { command: `node -e "console.log(process.env.ENCRYPTION_KEY ?? 'none')"` },
      { workspaceDir: tempDir },
    );
    expect(res.output).toContain('none');
    expect(res.output).not.toContain('super-secret');
  });
});
