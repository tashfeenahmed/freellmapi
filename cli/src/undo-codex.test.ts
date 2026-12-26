import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyGeneratedFiles } from './config-files.js';
import { getTool } from './tools.js';
import { isCodexConnected, removeCodexSetup, undoCodexSetup } from './undo-codex.js';

let home: string;
let codexHome: string;
let config: string;
let env: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-undo-'));
  codexHome = path.join(home, '.codex');
  config = path.join(codexHome, 'config.toml');
  env = path.join(codexHome, '.env');
  fs.mkdirSync(codexHome);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function setup(profile = 'default', windowSize = 26_214): void {
  applyGeneratedFiles(getTool('codex')!.generate({
    url: 'http://127.0.0.1:31415', apiKey: 'freellmapi-secret', profile, homeDir: home,
    models: [{ id: 'auto', context_window: windowSize }], detectedClient: { kind: 'cli', cliPath: '/bin/codex' },
  }).files, false);
}
const read = (file: string): string => fs.readFileSync(file, 'utf8');

const ORIGINAL = `# my settings
model = "gpt-5.5-codex"
model_reasoning_effort = "high"

[mcp_servers.docs]
command = "docs"

[projects."/work/app"]
trust_level = "trusted"
`;

describe('undo of setup-codex (#2554)', () => {
  it('gives back the earlier settings', () => {
    fs.writeFileSync(config, ORIGINAL);
    fs.writeFileSync(env, 'OTHER=1\n');
    setup();
    expect(read(config)).toContain('model_provider = "freellmapi"');
    expect(isCodexConnected(codexHome)).toBe(true);

    undoCodexSetup(codexHome, false);
    expect(isCodexConnected(codexHome)).toBe(false);
    const after = read(config);
    expect(after).not.toMatch(/freellmapi/i);
    expect(after).not.toContain('26214');
    for (const line of ORIGINAL.split('\n').filter(Boolean)) expect(after).toContain(line);
    // Still a top-level key, not one that slid under a table.
    expect(after.indexOf('model = "gpt-5.5-codex"')).toBeLessThan(after.indexOf('['));
    expect(read(env)).toBe('OTHER=1\n');
  });

  it('keeps what Codex wrote after setup', () => {
    fs.writeFileSync(config, ORIGINAL);
    setup();
    fs.appendFileSync(config, '\n[projects."/work/new"]\ntrust_level = "trusted"\n');
    undoCodexSetup(codexHome, false);
    expect(read(config)).toContain('[projects."/work/new"]\ntrust_level = "trusted"');
    expect(read(config)).toContain('model = "gpt-5.5-codex"');
  });

  it('finds the original after setup ran more than once', () => {
    fs.writeFileSync(config, ORIGINAL);
    setup();
    setup('default', 204_800);
    undoCodexSetup(codexHome, false);
    expect(read(config)).toContain('model = "gpt-5.5-codex"');
    expect(read(config)).not.toMatch(/freellmapi|204800/);
  });

  it('works when the markers are gone and no backup is left', () => {
    setup();
    fs.writeFileSync(config, read(config).split('\n').filter(line => !line.startsWith('#')).join('\n'));
    undoCodexSetup(codexHome, false);
    expect(read(config)).toBe('');
    expect(read(env)).toBe('');
  });

  it('leaves the model alone when the user already chose another provider', () => {
    fs.writeFileSync(config, ORIGINAL);
    setup();
    fs.writeFileSync(config, read(config)
      .replace('model = "auto"', 'model = "gpt-6"')
      .replace('model_provider = "freellmapi"', 'model_provider = "openai"'));
    undoCodexSetup(codexHome, false);
    const after = read(config);
    expect(after).toContain('model = "gpt-6"');
    expect(after).toContain('model_provider = "openai"');
    expect(after).not.toContain('gpt-5.5-codex');
    expect(after).not.toMatch(/freellmapi|model_context_window/);
  });

  it('removes a named profile and keeps the user\'s own', () => {
    fs.writeFileSync(config, `${ORIGINAL}\n[profiles.mine]\nmodel = "gpt-5"\n`);
    setup('free');
    undoCodexSetup(codexHome, false);
    expect(read(config)).toContain('[profiles.mine]\nmodel = "gpt-5"');
    expect(read(config)).not.toMatch(/profiles\.free|freellmapi/);
  });

  it('does not touch settings that never used FreeLLMAPI', () => {
    fs.writeFileSync(config, ORIGINAL);
    fs.writeFileSync(env, 'OTHER=1\n');
    expect(undoCodexSetup(codexHome, false)).toEqual([]);
    expect(read(config)).toBe(ORIGINAL);
    expect(fs.readdirSync(codexHome).sort()).toEqual(['.env', 'config.toml']);
  });

  it('dry run changes nothing, and a real run keeps no copy of the key', () => {
    fs.writeFileSync(config, ORIGINAL);
    setup();
    const before = read(config);
    expect(undoCodexSetup(codexHome, true).map(file => file.changed)).toEqual([true, true]);
    expect(read(config)).toBe(before);
    expect(read(env)).toContain('freellmapi-secret');

    undoCodexSetup(codexHome, false);
    for (const name of fs.readdirSync(codexHome)) expect(read(path.join(codexHome, name)), name).not.toContain('freellmapi-secret');
  });

  it('keeps CRLF files readable', () => {
    const after = removeCodexSetup('# freellmapi:start\r\nmodel = "auto"\r\nmodel_provider = "freellmapi"\r\n# freellmapi:end\r\n\r\n[a]\r\nb = 1\r\n', 'model = "x"\r\n');
    expect(after).toMatch(/^model = "x"\n\n\[a\]\nb = 1\n$/);
  });
});
