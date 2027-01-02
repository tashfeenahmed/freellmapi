import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildCommandEnv, runCommandTool } from '../../agent/index.js';

describe('buildCommandEnv', () => {
  it('passes the user environment through but withholds freellmapi settings and credentials', () => {
    const out = buildCommandEnv({
      ENCRYPTION_KEY: 'secret',
      FREEAPI_DB_PATH: '/db',
      FREELLMAPI_COMPRESSION: '1',
      PORT: '3001',
      HOST: '0.0.0.0',
      GROQ_API_KEY: 'gsk',
      GITHUB_TOKEN: 'ghp',
      AWS_SECRET_ACCESS_KEY: 'aws',
      AWS_ACCESS_KEY_ID: 'AKIA',
      DB_PASSWORD: 'pw',
      NODE_ENV: 'production',
      Path: 'C:\bin',
      LC_ALL: 'C',
      JAVA_HOME: 'C:\jdk',
      VIRTUAL_ENV: '/venv',
      HTTPS_PROXY: 'http://proxy:8080',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
    });
    expect(out).toEqual({
      Path: 'C:\bin',
      LC_ALL: 'C',
      JAVA_HOME: 'C:\jdk',
      VIRTUAL_ENV: '/venv',
      HTTPS_PROXY: 'http://proxy:8080',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      CI: '1',
    });
  });

  it('matches keys case-insensitively and keeps their case', () => {
    const out = buildCommandEnv({ 'ProgramFiles(x86)': 'C:\pf', encryption_key: 'x', Github_Token: 'y' });
    expect(out['ProgramFiles(x86)']).toBe('C:\pf');
    expect(out.encryption_key).toBeUndefined();
    expect(out.Github_Token).toBeUndefined();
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
