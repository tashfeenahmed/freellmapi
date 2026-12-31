import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tools } from './tools.js';
import { applyGeneratedFiles, renderFile } from './config-files.js';
import type { GenerateContext } from './types.js';

// Pinning ctx.detectedClient is not enough: tools.ts falls back to a live
// detectChatGptClient() when it is undefined, so a runner with `codex` on
// PATH (or ChatGPT.app installed) would still shift the golden notes. Mock
// the module outright — undefined keeps the snapshots host-independent.
vi.mock('./detect.js', () => ({
  detectChatGptClient: () => undefined,
  clientNotes: () => [
    'No Codex CLI detected on this machine.',
    'Install the CLI with: npm install -g @openai/codex',
  ],
}));

// CI runners export XDG_CONFIG_HOME (and could export MIMOCODE_HOME / DSH_HOME),
// which the XDG-aware generators honour over ctx.homeDir. Pin them so golden
// output is stable everywhere.
beforeEach(() => {
  vi.stubEnv('XDG_CONFIG_HOME', '');
  vi.stubEnv('XDG_DATA_HOME', '');
  vi.stubEnv('MIMOCODE_HOME', '');
  vi.stubEnv('DSH_HOME', '');
  vi.stubEnv('GOOSE_PATH_ROOT', '');
  vi.stubEnv('OPENCLAW_HOME', '');
  vi.stubEnv('OPENCLAW_STATE_DIR', '');
  vi.stubEnv('OPENCLAW_CONFIG_PATH', '');
  vi.stubEnv('HERMES_HOME', '');
  vi.stubEnv('PI_CODING_AGENT_DIR', '');
  vi.stubEnv('REASONIX_HOME', '');
  // Reasonix keeps its home under %APPDATA% on Windows instead of ~/.reasonix;
  // pin it so asPosix can map that home back to the POSIX golden (#1392).
  if (process.platform === 'win32') {
    vi.stubEnv('APPDATA', WIN_APPDATA);
    vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\tester\\AppData\\Local');
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// Golden snapshots must not depend on the host: pin the client detection the
// same way the XDG env vars above are pinned (a machine with `codex` on PATH
// or ChatGPT.app installed would otherwise produce different notes than CI).
const context: GenerateContext = {
  url: 'http://localhost:3000',
  apiKey: 'freellmapi-test-key',
  profile: 'default',
  homeDir: '/home/tester',
  detectedClient: undefined,
  models: [
    {
      id: 'fast-coder',
      name: 'Fast Coder',
      available: true,
      context_window: 131072,
    },
    {
      id: 'reasoning-model',
      name: 'Reasoning Model',
      available: true,
      context_window: 262144,
    },
  ],
};

// Generated file paths come from the host's path.join, so on Windows the
// separator is '\\' while the golden strings here are POSIX (#1392). Normalize
// before comparing, and map the pinned Windows Reasonix home to ~/.reasonix.
const WIN_APPDATA = 'C:\\Users\\tester\\AppData\\Roaming';
function asPosix(p: string): string {
  if (process.platform !== 'win32') return p;
  return p.replaceAll('\\', '/')
    .replace('C:/Users/tester/AppData/Local/hermes', '/home/tester/.hermes')
    .replace('C:/Users/tester/AppData/Roaming/Block/goose/config', '/home/tester/.config/goose')
    .replace('C:/Users/tester/AppData/Roaming/reasonix', '/home/tester/.reasonix')
    .replace('C:/Users/tester/AppData/Roaming/zero', '/home/tester/.config/zero');
}

// Snapshots embed the generated file paths verbatim; normalize them so the
// golden files stay POSIX on every host (#1392).
interface GeneratedFile {
  path: string;
  [key: string]: unknown;
}
function normalizeGenerationPaths<T extends { files: GeneratedFile[]; notes?: string[] }>(generation: T): T {
  return {
    ...generation,
    files: generation.files.map(f => ({ ...f, path: asPosix(f.path) })),
    // Generators also interpolate host-joined paths into their note text — Roo's
    // `autoImportSettingsPath` instructions quote the import file by full path —
    // so the notes are golden input as well (#1392).
    ...(generation.notes ? { notes: generation.notes.map(asPosix) } : {}),
  };
}

describe('tool generators', () => {
  it('defaults to auto, never fusion, when the live catalog lists virtual models first', () => {
    const liveContext: GenerateContext = {
      ...context,
      models: [
        { id: 'auto', name: 'Auto', available: true, context_window: 200_000 },
        { id: 'fusion', name: 'Fusion', available: true, context_window: 2_000_000 },
        ...context.models,
      ],
    };
    const claude = tools.find(tool => tool.id === 'claude')!.generate(liveContext);
    const settings = claude.files[0].value as { env: Record<string, string> };
    expect(settings.env.ANTHROPIC_MODEL).toBe('auto');
    const codex = tools.find(tool => tool.id === 'codex')!.generate(liveContext);
    expect(codex.files[0].content).toContain('model = "auto"');
    expect(codex.files[0].content).not.toContain('"fusion"');
  });

  for (const tool of tools) {
    it(`${tool.command} has stable golden output`, () => {
      expect(normalizeGenerationPaths(tool.generate(context))).toMatchSnapshot();
    });
  }

  it('sizes Claude Code to auto\'s window by default and to the largest on --context-window max (#2122)', () => {
    const pool: GenerateContext = {
      ...context,
      models: [{ id: 'auto', name: 'Auto', available: true, context_window: 104_857, max_context_window: 838_860 }, ...context.models],
    };
    const claude = tools.find(tool => tool.id === 'claude')!;
    const standard = claude.generate(pool);
    expect((standard.files[0].value as { env: Record<string, string> }).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('104857');
    expect(standard.notes.join('\n')).toContain('--context-window max');
    const largest = claude.generate({ ...pool, contextWindow: 'max' });
    expect((largest.files[0].value as { env: Record<string, string> }).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('838860');
    expect(largest.notes.join('\n')).not.toContain('--context-window max');
  });

  it('honours an explicit --model instead of the default-model heuristic', () => {
    // `--model` was parsed into CliOptions and then dropped: it never reached
    // GenerateContext, so `setup-claude --model X` wrote whatever
    // primaryModel() preferred and said nothing about ignoring the flag.
    const pinned = { ...context, requestedModelId: 'reasoning-model' };
    const claude = tools.find(tool => tool.id === 'claude')!.generate(pinned);
    expect(JSON.stringify(claude.files)).toContain('reasoning-model');
  });

  it('pins a requested model that the available-roster does not carry', () => {
    // Validated against the UNFILTERED catalog upstream, so an id missing from
    // ctx.models here is registered-but-out-of-quota, not a typo. Writing a
    // different model into the user's config would be the wrong repair.
    const pinned = { ...context, requestedModelId: 'benched-model' };
    const claude = tools.find(tool => tool.id === 'claude')!.generate(pinned);
    expect(JSON.stringify(claude.files)).toContain('benched-model');
  });

  it('sizes Claude and Codex to a pinned model the available-roster does not carry', () => {
    const pinned = {
      ...context,
      requestedModelId: 'benched-model',
      requestedModel: { id: 'benched-model', context_window: 262_144, available: false },
    };
    const generate = (id: string, ctx: typeof context) => tools.find(tool => tool.id === id)!.generate(ctx);
    const claudeWindow = (ctx: typeof context) => (generate('claude', ctx).files[0].value as { env: Record<string, string> })
      .env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    expect(claudeWindow(pinned)).toBe('262144');
    expect(generate('codex', pinned).files[0].content).toContain('model_context_window = 262144');
    // No catalog entry at all: the fallback window stays.
    const unknown = { ...pinned, requestedModel: undefined };
    expect(claudeWindow(unknown)).toBe('128000');
    expect(generate('codex', unknown).files[0].content).toContain('model_context_window = 128000');
  });

  it('setup-codex with a named profile has stable golden output', () => {
    const generation = tools.find(tool => tool.id === 'codex')!
      .generate({ ...context, profile: 'work' });
    expect(normalizeGenerationPaths(generation)).toMatchSnapshot();
  });

  it('writes named Codex profiles as [profiles.NAME] inside config.toml', () => {
    const generation = tools.find(tool => tool.id === 'codex')!
      .generate({ ...context, profile: 'work' });
    expect(generation.files).toHaveLength(2);
    const file = generation.files[0];
    // Codex only reads ~/.codex/config.toml; per-profile files are ignored.
    expect(asPosix(file.path)).toBe('/home/tester/.codex/config.toml');
    expect(file.content).toContain('[profiles.work]');
    expect(file.content).toContain('model = "fast-coder"');
    expect(file.content).toContain('model_provider = "freellmapi"');
    expect(file.content).toContain('[model_providers.freellmapi]');
    // A named profile must not hijack the root/default model selection.
    expect(file.content!.split('\n').findIndex(line => line.startsWith('model =')))
      .toBeGreaterThan(file.content!.split('\n').indexOf('[profiles.work]'));
    expect(generation.notes.join('\n')).toContain('codex --profile work');
  });

  it('stores the Codex key in ~/.codex/.env so env_key resolves without an export', () => {
    // Without this file Codex (CLI, IDE and the ChatGPT desktop app) fails with
    // "Missing environment variable: `FREELLMAPI_API_KEY`".
    const [config, env] = tools.find(tool => tool.id === 'codex')!.generate(context).files;
    expect(config.content).toContain('env_key = "FREELLMAPI_API_KEY"');
    expect(config.content).not.toContain('freellmapi-test-key');
    expect({ ...env, path: asPosix(env.path) }).toEqual({
      path: '/home/tester/.codex/.env',
      format: 'env',
      sensitive: true,
      content: 'FREELLMAPI_API_KEY=freellmapi-test-key\n',
    });
  });

  it('writes Codex config.toml and .env under $CODEX_HOME when set', () => {
    const codexHome = path.join(os.tmpdir(), 'codex-home');
    const generation = tools.find(tool => tool.id === 'codex')!.generate({ ...context, codexHome });
    expect(generation.files.map(file => file.path)).toEqual([
      path.join(codexHome, 'config.toml'),
      path.join(codexHome, '.env'),
    ]);
    expect(generation.notes.join('\n')).toContain(path.join(codexHome, '.env'));
  });

  it('keeps other .env lines, writes 0600 and replaces the Codex key on re-run', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-codex-'));
    try {
      const envPath = path.join(codexHome, '.env');
      fs.writeFileSync(envPath, '# mine\nOTHER=keep\nFREELLMAPI_API_KEY=old\n', { mode: 0o644 });
      const codex = tools.find(tool => tool.id === 'codex')!;
      applyGeneratedFiles(codex.generate({ ...context, codexHome }).files, false);
      applyGeneratedFiles(codex.generate({ ...context, codexHome, apiKey: 'new-key' }).files, false);
      expect(fs.readFileSync(envPath, 'utf8')).toBe('# mine\nOTHER=keep\nFREELLMAPI_API_KEY=new-key\n');
      if (process.platform !== 'win32') expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('keeps Cline on the router auto model by default', () => {
    const file = tools.find(tool => tool.id === 'cline')!.generate(context).files[0];
    const state = file.value as any;
    expect(asPosix(file.path)).toBe('/home/tester/.cline/data/settings/providers.json');
    expect(state).toMatchObject({
      version: 1,
      lastUsedProvider: 'openai-compatible',
    });
    expect(state.providers['openai-compatible']).toMatchObject({
      settings: {
        provider: 'openai-compatible',
        protocol: 'openai-chat',
        client: 'openai-compatible',
        model: 'auto',
        baseUrl: 'http://localhost:3000/v1',
        apiKey: 'freellmapi-test-key',
        contextWindow: 128000,
        capabilities: ['streaming', 'tools'],
      },
      tokenSource: 'manual',
    });
  });

  it('respects an explicitly pinned Cline model', () => {
    const state = tools.find(tool => tool.id === 'cline')!
      .generate({ ...context, requestedModelId: 'reasoning-model' }).files[0].value as any;
    expect(state.providers['openai-compatible'].settings.model).toBe('reasoning-model');
  });

  it('adds a named Cline profile as a second provider without moving lastUsedProvider', () => {
    const state = tools.find(tool => tool.id === 'cline')!
      .generate({ ...context, profile: 'Work' }).files[0].value as any;
    expect(state.lastUsedProvider).toBeUndefined();
    expect(Object.keys(state.providers)).toEqual(['freellmapi-work']);
    expect(state.providers['freellmapi-work'].settings).toMatchObject({
      provider: 'freellmapi-work',
      model: 'auto',
      baseUrl: 'http://localhost:3000/v1',
    });
  });

  it('generates a complete Continue v1 config with Agent tool support', () => {
    const config = tools.find(tool => tool.id === 'continue')!
      .generate(context).files[0].content!;
    expect(config).toContain('name: FreeLLMAPI');
    expect(config).toContain('version: 1.0.0');
    expect(config).toContain('schema: v1');
    expect(config).toContain('      - tool_use');
    expect(config).toContain('    apiKey: ${{ secrets.FREELLMAPI_API_KEY }}');
  });

  it('adds a named Continue profile as a quoted second entry instead of claiming the config', () => {
    const config = tools.find(tool => tool.id === 'continue')!
      .generate({ ...context, profile: 'work' }).files[0].content!;
    expect(config).toContain('name: "FreeLLMAPI (work)"');
    // Only the default keeps the unquoted literal its merge matches on.
    expect(config).not.toMatch(/^name: FreeLLMAPI$/m);
  });

  it('gives a named Aider profile its own config file, launched with --config', () => {
    const generation = tools.find(tool => tool.id === 'aider')!.generate({ ...context, profile: 'Work' });
    const file = generation.files[0];
    expect(asPosix(file.path)).toBe('/home/tester/.aider.work.conf.yml');
    expect(file.content).toContain('openai-api-base: "http://localhost:3000/v1"');
    expect(file.content).toContain('model: "openai/fast-coder"');
    expect(generation.notes.join('\n')).toContain('aider --config /home/tester/.aider.work.conf.yml');
  });

  it('generates Goose custom-provider registration without persisting the key', () => {
    const generation = tools.find(tool => tool.id === 'goose')!.generate(context);
    const provider = generation.files.find(file => file.path.endsWith('freellmapi.json'))!.value as any;
    const selection = generation.files.find(file => file.path.endsWith('config.yaml'))!.content!;
    expect(provider).toMatchObject({
      name: 'freellmapi',
      engine: 'openai',
      api_key_env: 'FREELLMAPI_API_KEY',
      base_url: 'http://localhost:3000/v1',
      requires_auth: true,
      dynamic_models: false,
    });
    expect(provider.models.map((model: any) => model.name)).toEqual([
      'fast-coder',
      'reasoning-model',
    ]);
    expect(selection).toContain('GOOSE_PROVIDER: freellmapi');
    expect(JSON.stringify(generation)).not.toContain('freellmapi-test-key');
  });

  it('adds a named Goose profile as a second custom-provider file without claiming config.yaml', () => {
    const generation = tools.find(tool => tool.id === 'goose')!.generate({ ...context, profile: 'Work' });
    const provider = generation.files[0].value as any;
    expect(asPosix(generation.files[0].path)).toBe('/home/tester/.config/goose/custom_providers/freellmapi-work.json');
    expect(provider).toMatchObject({
      name: 'freellmapi-work',
      display_name: 'FreeLLMAPI (Work)',
      api_key_env: 'FREELLMAPI_API_KEY',
    });
    // GOOSE_PROVIDER/GOOSE_MODEL name the default; a named profile only adds
    // an entry `goose configure` can switch to.
    expect(generation.files).toHaveLength(1);
  });

  it('generates Qwen Code provider catalogs using a supported auth type', () => {
    const generation = tools.find(tool => tool.id === 'qwen')!.generate(context);
    const settings = generation.files.find(file => file.path.endsWith('settings.json'))!.value as any;
    expect(settings.security.auth.selectedType).toBe('openai');
    expect(settings.model).toEqual({ name: 'fast-coder' });
    expect(settings.modelProviders.openai).toHaveLength(2);
    expect(settings.modelProviders.openai[0]).toMatchObject({
      id: 'fast-coder',
      envKey: 'FREELLMAPI_API_KEY',
      baseUrl: 'http://localhost:3000/v1',
      generationConfig: { contextWindowSize: 131072 },
    });
    expect(settings.modelProviders).not.toHaveProperty('freellmapi');
  });

  it('moves an old wrapped Qwen Code entry to the plain list and keeps the user\'s models', () => {
    const mine = { id: 'mine', envKey: 'MY_KEY', baseUrl: 'http://other.invalid/v1' };
    const stale = { id: 'gone', envKey: 'FREELLMAPI_API_KEY', baseUrl: 'http://old.invalid/v1' };
    const file = tools.find(tool => tool.id === 'qwen')!.generate(context).files[0];
    for (const openai of [{ protocol: 'openai', models: [mine, stale] }, [mine, stale]]) {
      const first = renderFile(file, JSON.stringify({
        $version: 4, modelProviders: { openai, anthropic: [{ id: 'claude' }] },
      }));
      const { modelProviders } = JSON.parse(first);
      expect(modelProviders.openai.map((model: { id: string }) => model.id)).toEqual(['mine', 'fast-coder', 'reasoning-model']);
      expect(modelProviders.openai[0]).toEqual(mine);
      expect(modelProviders.anthropic).toEqual([{ id: 'claude' }]);
      expect(renderFile(file, first)).toBe(first);
    }
  });

  it('adds a named Qwen Code profile as a second modelProviders entry without claiming the default model', () => {
    const generation = tools.find(tool => tool.id === 'qwen')!.generate({ ...context, profile: 'Work' });
    const settings = generation.files.find(file => file.path.endsWith('settings.json'))!.value as any;
    expect(settings.model).toBeUndefined();
    expect(settings.security).toBeUndefined();
    const provider = settings.modelProviders['freellmapi-work'];
    // Qwen Code ignores an id of our own that has no protocol mapping.
    expect(settings.providerProtocol).toEqual({ 'freellmapi-work': 'openai' });
    expect(provider[0]).toMatchObject({
      id: 'fast-coder',
      envKey: 'FREELLMAPI_API_KEY',
      baseUrl: 'http://localhost:3000/v1',
    });
    expect(settings.modelProviders).not.toHaveProperty('openai');
  });

  it('wraps Roo Code imports in the documented provider profile envelope', () => {
    const config = tools.find(tool => tool.id === 'roo')!
      .generate(context).files[0].value as any;
    expect(config.providerProfiles.currentApiConfigName).toBe('freellmapi');
    expect(config.providerProfiles.apiConfigs.freellmapi).toMatchObject({
      apiProvider: 'openai',
      openAiBaseUrl: 'http://localhost:3000/v1',
      openAiModelId: 'fast-coder',
    });
    expect(config.globalSettings).toEqual({});
  });

  it('adds a named Roo Code profile as its own import pair beside the default files', () => {
    const generation = tools.find(tool => tool.id === 'roo')!.generate({ ...context, profile: 'Work' });
    const [config, cli] = generation.files;
    expect(asPosix(config.path)).toBe('/home/tester/.roo/freellmapi-work.json');
    expect(asPosix(cli.path)).toBe('/home/tester/.roo/freellmapi-work-cli.json');
    const profiles = (config.value as any).providerProfiles;
    // Roo rejects an import file without currentApiConfigName.
    expect(profiles.currentApiConfigName).toBe('freellmapi-work');
    expect(Object.keys(profiles.apiConfigs)).toEqual(['freellmapi-work', 'freellmapi-work-cli']);
    expect((cli.value as any).providerProfiles.currentApiConfigName).toBe('freellmapi-work-cli');
    // The CLI defaults file keeps its model selection for the default setup.
    expect((generation.files[2].value as any).model).toBeUndefined();
  });

  it('writes Kilo trusted global config with every catalog model', () => {
    const file = tools.find(tool => tool.id === 'kilo')!.generate(context).files[0];
    const config = file.value as any;
    expect(asPosix(file.path)).toBe('/home/tester/.config/kilo/kilo.jsonc');
    expect(config.$schema).toBe('https://app.kilo.ai/config.json');
    expect(config.model).toBe('openai-compatible/fast-coder');
    expect(config.provider['openai-compatible'].options).toEqual({
      apiKey: '{env:FREELLMAPI_API_KEY}',
      baseURL: 'http://localhost:3000/v1',
    });
    expect(Object.keys(config.provider['openai-compatible'].models)).toEqual([
      'fast-coder',
      'reasoning-model',
    ]);
    expect(config.provider['openai-compatible'].models['fast-coder']).toMatchObject({
      tool_call: true,
      limit: { context: 131072, output: 8192 },
    });
    expect(JSON.stringify(config)).not.toContain('freellmapi-test-key');
  });

  it('adds a named Kilo profile as a second provider without claiming the default model', () => {
    const config = tools.find(tool => tool.id === 'kilo')!
      .generate({ ...context, profile: 'Work' }).files[0].value as any;
    expect(config.model).toBeUndefined();
    const provider = config.provider['freellmapi-work'];
    // A custom provider id is resolved through the AI SDK package.
    expect(provider.npm).toBe('@ai-sdk/openai-compatible');
    expect(provider.options).toEqual({
      apiKey: '{env:FREELLMAPI_API_KEY}',
      baseURL: 'http://localhost:3000/v1',
    });
    expect(config.provider).not.toHaveProperty('openai-compatible');
  });

  it('uses Crush openai-compat schema, lists every catalog model, and selects the default', () => {
    const config = tools.find(tool => tool.id === 'crush')!
      .generate(context).files[0].value as any;
    expect(config.$schema).toBe('https://charm.land/crush.json');
    expect(config.providers.freellmapi.type).toBe('openai-compat');
    expect(config.providers.freellmapi.models.map((model: any) => model.id)).toEqual([
      'fast-coder',
      'reasoning-model',
    ]);
    // A provider entry alone is never used: Crush auto-detects from whatever
    // credentials it finds on the machine unless `models.large`/`small` name it.
    expect(config.models).toEqual({
      large: { provider: 'freellmapi', model: 'fast-coder' },
      small: { provider: 'freellmapi', model: 'fast-coder' },
    });
    for (const model of config.providers.freellmapi.models) {
      expect(model).toMatchObject({
        cost_per_1m_in: 0,
        cost_per_1m_out: 0,
        cost_per_1m_in_cached: 0,
        cost_per_1m_out_cached: 0,
        can_reason: false,
        supports_attachments: false,
      });
    }
  });

  it('adds a named Crush profile as a second provider without claiming the large/small slots', () => {
    const config = tools.find(tool => tool.id === 'crush')!
      .generate({ ...context, profile: 'Work' }).files[0].value as any;
    expect(config.models).toBeUndefined();
    expect(config.providers['freellmapi-work']).toMatchObject({
      name: 'FreeLLMAPI (Work)',
      type: 'openai-compat',
      base_url: 'http://localhost:3000/v1',
    });
    expect(config.providers).not.toHaveProperty('freellmapi');
  });

  it('stores the OpenCode key as a literal in the config and in auth.json, never as an env placeholder', () => {
    // An `{env:FREELLMAPI_API_KEY}` placeholder only works when the process
    // making the request inherits the variable; unset, it resolves to an empty
    // key that also overrides a key stored with `/connect`. OpenCode 2.4+ no
    // longer reads auth.json for a custom provider, so the key must also be a
    // literal provider option (read by every version); auth.json stays for
    // older versions and `/connect`.
    const { files } = tools.find(tool => tool.id === 'opencode')!.generate(context);
    const [config, auth] = files;
    expect(asPosix(config.path)).toBe('/home/tester/.config/opencode/opencode.json');
    expect(asPosix(auth.path)).toBe('/home/tester/.local/share/opencode/auth.json');
    expect(auth.sensitive).toBe(true);
    expect(auth.value).toEqual({ freellmapi: { type: 'api', key: 'freellmapi-test-key' } });
    expect(config.sensitive).toBe(true);
    expect((config.value as any).provider.freellmapi.options.apiKey).toBe('freellmapi-test-key');
    expect(JSON.stringify(config.value)).not.toContain('{env:');

    // Re-running over a config an older CLI wrote retires the placeholder and
    // leaves the user's other providers and settings alone.
    const previous = JSON.stringify({
      theme: 'dark',
      provider: {
        other: { options: { apiKey: 'keep-me' } },
        freellmapi: { options: { baseURL: 'http://old/v1', apiKey: '{env:FREELLMAPI_API_KEY}' } },
      },
    });
    const merged = JSON.parse(renderFile(config, previous));
    expect(merged.theme).toBe('dark');
    expect(merged.provider.other.options.apiKey).toBe('keep-me');
    expect(merged.provider.freellmapi.options).toEqual({ baseURL: 'http://localhost:3000/v1', apiKey: 'freellmapi-test-key' });

    // auth.json is shared with every provider OpenCode has credentials for.
    const existingAuth = JSON.stringify({ anthropic: { type: 'oauth', refresh: 'r' } });
    expect(JSON.parse(renderFile(auth, existingAuth))).toEqual({
      anthropic: { type: 'oauth', refresh: 'r' },
      freellmapi: { type: 'api', key: 'freellmapi-test-key' },
    });
  });

  it('clears a stale FreeLLMAPI key from the other OpenCode config files', () => {
    // A key in opencode.jsonc, config.json or a home-folder project config
    // beats auth.json, so Connect reported success while every request got
    // "Invalid API key". Those files lose our provider's apiKey/baseURL only;
    // files that do not set them are not touched.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-stale-'));
    try {
      vi.stubEnv('XDG_CONFIG_HOME', '');
      vi.stubEnv('XDG_DATA_HOME', '');
      const dir = path.join(home, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const jsonc = path.join(dir, 'opencode.jsonc');
      fs.writeFileSync(jsonc, '{\n  // mine\n  "theme": "dark",\n  "provider": { "freellmapi": { "options": { "apiKey": "fla_old", "timeout": 5 } } }\n}\n');
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ theme: 'light' }));
      const project = path.join(home, 'opencode.json');
      fs.writeFileSync(project, JSON.stringify({ provider: { freellmapi: { options: { apiKey: '{env:FREELLMAPI_API_KEY}', baseURL: 'http://127.0.0.1:3001/v1' } } } }));

      const { files } = tools.find(tool => tool.id === 'opencode')!.generate({ ...context, homeDir: home });
      expect(files.map(file => file.path).slice(2).sort()).toEqual([project, jsonc].sort());

      const cleanedJsonc = renderFile(files.find(file => file.path === jsonc)!, fs.readFileSync(jsonc, 'utf8'));
      expect(cleanedJsonc).toContain('// mine');
      expect(cleanedJsonc).not.toContain('fla_old');
      expect(cleanedJsonc).toContain('"timeout": 5');
      const cleanedProject = JSON.parse(renderFile(files.find(file => file.path === project)!, fs.readFileSync(project, 'utf8')));
      expect(cleanedProject.provider.freellmapi.options).toEqual({});
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('gives an entry in the OpenCode 2.x `providers` format the same key, URL and models', () => {
    // Inside one file `providers.<id>` replaces `provider.<id>`, so an old key
    // there kept every request on 401 after a successful setup (OpenCode 2.7.0).
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v2-'));
    try {
      vi.stubEnv('XDG_CONFIG_HOME', '');
      vi.stubEnv('XDG_DATA_HOME', '');
      const dir = path.join(home, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const main = path.join(dir, 'opencode.json');
      fs.writeFileSync(main, JSON.stringify({
        permissions: [{ action: 'shell', resource: 'git push *', effect: 'deny' }],
        providers: {
          other: { settings: { apiKey: 'keep-me' } },
          freellmapi: { settings: { apiKey: 'fla_old', baseURL: 'http://old/v1', timeout: 5 }, models: { mine: { name: 'Mine' } } },
        },
      }));
      const jsonc = path.join(dir, 'opencode.jsonc');
      fs.writeFileSync(jsonc, JSON.stringify({ providers: { freellmapi: { settings: { apiKey: 'fla_old', timeout: 5 } } } }));

      const { files } = tools.find(tool => tool.id === 'opencode')!.generate({ ...context, homeDir: home });
      const merged = JSON.parse(renderFile(files[0], fs.readFileSync(main, 'utf8')));
      expect(merged.permissions).toHaveLength(1);
      expect(merged.providers.other).toEqual({ settings: { apiKey: 'keep-me' } });
      expect(merged.providers.freellmapi.settings).toEqual({ apiKey: 'freellmapi-test-key', baseURL: 'http://localhost:3000/v1', timeout: 5 });
      expect(Object.keys(merged.providers.freellmapi.models)).toEqual(['mine', ...Object.keys(merged.provider.freellmapi.models)]);
      const cleaned = JSON.parse(renderFile(files.find(file => file.path === jsonc)!, fs.readFileSync(jsonc, 'utf8')));
      expect(cleaned).toEqual({ providers: { freellmapi: { settings: { timeout: 5 } } } });

      // Without such an entry the config stays in the format every version reads.
      fs.rmSync(main);
      expect(tools.find(tool => tool.id === 'opencode')!.generate({ ...context, homeDir: home }).files[0].value).not.toHaveProperty('providers');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('takes a licence key out of a project OpenCode config, and only names other keys there', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-project-'));
    try {
      vi.stubEnv('XDG_CONFIG_HOME', '');
      vi.stubEnv('XDG_DATA_HOME', '');
      const cwd = path.join(root, 'app', 'sub');
      fs.mkdirSync(cwd, { recursive: true });
      const licence = path.join(root, 'app', 'opencode.json');
      fs.writeFileSync(licence, JSON.stringify({ theme: 'dark', provider: { freellmapi: { options: { apiKey: 'fla_old', baseURL: 'http://192.168.1.99:3001/' }, models: { mine: {} } } } }));
      const team = path.join(cwd, 'opencode.json');
      fs.writeFileSync(team, JSON.stringify({ provider: { freellmapi: { options: { apiKey: '{env:TEAM_KEY}' } } } }));

      const opencode = tools.find(tool => tool.id === 'opencode')!;
      const { files, notes } = opencode.generate({ ...context, homeDir: path.join(root, 'home'), cwd });
      expect(files.slice(2).map(file => file.path)).toEqual([licence]);
      expect(JSON.parse(renderFile(files[2], fs.readFileSync(licence, 'utf8'))))
        .toEqual({ theme: 'dark', provider: { freellmapi: { options: {}, models: { mine: {} } } } });
      expect(notes.some(note => note.includes(licence) && note.includes('licence key'))).toBe(true);
      expect(notes.some(note => note.includes(team) && note.includes('its own key or URL'))).toBe(true);

      // The desktop app has no project folder, and another provider's file is not ours to touch.
      expect(opencode.generate({ ...context, homeDir: path.join(root, 'home') }).files).toHaveLength(2);
      expect(opencode.generate({ ...context, profile: 'Work', homeDir: path.join(root, 'home'), cwd }).files).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('puts the OpenCode files under XDG_CONFIG_HOME / XDG_DATA_HOME when set', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/xdg/config');
    vi.stubEnv('XDG_DATA_HOME', '/xdg/data');
    const { files } = tools.find(tool => tool.id === 'opencode')!.generate(context);
    expect(files.map(file => asPosix(file.path))).toEqual([
      '/xdg/config/opencode/opencode.json',
      '/xdg/data/opencode/auth.json',
    ]);
  });

  it('adds a named OpenCode profile as a second provider, keyed by its id everywhere', () => {
    const { files } = tools.find(tool => tool.id === 'opencode')!
      .generate({ ...context, profile: 'Work' });
    const [config, auth] = files;
    expect(asPosix(config.path)).toBe('/home/tester/.config/opencode/opencode.json');
    const value = config.value as any;
    // No top-level `model`: the default setup keeps the selection.
    expect(value.model).toBeUndefined();
    expect(Object.keys(value.provider)).toEqual(['freellmapi-work']);
    expect(value.provider['freellmapi-work'].name).toBe('FreeLLMAPI (Work)');
    expect((auth.value as any)['freellmapi-work']).toEqual({ type: 'api', key: 'freellmapi-test-key' });
  });

  it('keeps `auto` in the OpenCode, Crush and Goose rosters when it is the default', () => {
    // OpenCode resolves `freellmapi/auto` only if `auto` is a declared model,
    // and Crush's `models.large` must name a listed model; with `auto` in the
    // live catalog all three generators put it first rather than filter it out.
    const liveContext: GenerateContext = {
      ...context,
      models: [{ id: 'auto', name: 'Auto', available: true, context_window: 200_000 }, ...context.models],
    };
    const opencode = tools.find(tool => tool.id === 'opencode')!.generate(liveContext).files[0].value as any;
    expect(opencode.model).toBe('freellmapi/auto');
    expect(Object.keys(opencode.provider.freellmapi.models)).toEqual(['auto', 'fast-coder', 'reasoning-model']);
    const crush = tools.find(tool => tool.id === 'crush')!.generate(liveContext).files[0].value as any;
    expect(crush.models.large.model).toBe('auto');
    expect(crush.providers.freellmapi.models[0].id).toBe('auto');
    const goose = tools.find(tool => tool.id === 'goose')!.generate(liveContext);
    const provider = goose.files.find(file => file.path.endsWith('freellmapi.json'))!.value as any;
    expect(provider.models[0].name).toBe('auto');
    // Qwen Code silently falls back to the first listed model when the selected
    // one is missing (it picked `fusion`); Kilo refuses to start outright.
    const qwen = tools.find(tool => tool.id === 'qwen')!.generate(liveContext).files[0].value as any;
    expect(qwen.modelProviders.openai[0].id).toBe('auto');
    const kilo = tools.find(tool => tool.id === 'kilo')!.generate(liveContext).files[0].value as any;
    expect(kilo.model).toBe('openai-compatible/auto');
    expect(Object.keys(kilo.provider['openai-compatible'].models)[0]).toBe('auto');
  });

  it('delivers the Continue secret through ~/.continue/.env', () => {
    const generation = tools.find(tool => tool.id === 'continue')!.generate(context);
    const env = generation.files.find(file => file.path.endsWith('.env'))!;
    expect(asPosix(env.path)).toBe('/home/tester/.continue/.env');
    expect(env.sensitive).toBe(true);
    expect(env.content).toBe('FREELLMAPI_API_KEY=freellmapi-test-key\n');
    const config = generation.files.find(file => file.path.endsWith('config.yaml'))!.content!;
    expect(config).not.toContain('freellmapi-test-key');
  });

  it('gives Roo an openai profile for the extension and a separate CLI import with an openrouter one', () => {
    const files = tools.find(tool => tool.id === 'roo')!.generate(context).files;
    const value = files[0].value as any;
    const configs = value.providerProfiles.apiConfigs;
    expect(value.providerProfiles.currentApiConfigName).toBe('freellmapi');
    // The CLI forces its provider onto the CURRENT profile of the file it
    // imports, so its file must make the openrouter-type profile current.
    const cli = files[1].value as any;
    expect(asPosix(files[1].path)).toBe('/home/tester/.roo/freellmapi-cli.json');
    expect(cli.providerProfiles.currentApiConfigName).toBe('freellmapi-cli');
    expect(cli.providerProfiles.apiConfigs['freellmapi-cli']).toEqual(configs['freellmapi-cli']);
    expect(asPosix(files[2].path)).toBe('/home/tester/.roo/cli-settings.json');
    expect(files[2].value).toEqual({ provider: 'openrouter', model: 'fast-coder' });
    expect(configs.freellmapi).toMatchObject({
      apiProvider: 'openai',
      openAiBaseUrl: 'http://localhost:3000/v1',
      openAiModelId: 'fast-coder',
      openAiCustomModelInfo: { contextWindow: 131072, maxTokens: 8192 },
    });
    expect(configs['freellmapi-cli']).toEqual({
      apiProvider: 'openrouter',
      openRouterBaseUrl: 'http://localhost:3000/v1',
      openRouterApiKey: 'freellmapi-test-key',
      openRouterModelId: 'fast-coder',
    });
  });

  it('declares a complete DeepSeek Harness route and claims the default model', () => {
    const dsh = tools.find(tool => tool.id === 'dsh')!;
    const generation = dsh.generate(context);
    const [settings, env, patch] = generation.files;
    expect(asPosix(patch.path)).toBe('/home/tester/.dsh/cordis.patch.yml');
    expect(patch.format).toBe('yaml-entries');
    expect(patch.value).toEqual(settings.value);
    expect(asPosix(settings.path)).toBe('/home/tester/.dsh/settings.yaml');
    expect(settings.format).toBe('yaml');
    const value = settings.value as {
      'llm-pi-ai': { providers: Record<string, { api: string; baseURL: string; apiKeyEnv: string; models: { id: string }[] }> };
      'agent-default-model': { provider: string; model: string; reasoningEffort?: string };
    };
    const route = value['llm-pi-ai'].providers.freellmapi;
    // A hand-declared route must carry api, baseURL, and a non-empty models
    // list, or DSH refuses the whole section where it is written.
    expect(route.api).toBe('openai-completions');
    expect(route.baseURL).toBe('http://localhost:3000/v1');
    expect(route.apiKeyEnv).toBe('FREELLMAPI_API_KEY');
    expect(route.models.map(model => model.id)).toEqual(['fast-coder', 'reasoning-model']);
    expect(value['agent-default-model']).toEqual({
      provider: 'freellmapi',
      model: 'fast-coder',
      reasoningEffort: undefined,
    });
    expect('reasoningEffort' in value['agent-default-model']).toBe(true);
    // DSH loads $DSH_HOME/.env as its user environment layer, which is how
    // `apiKeyEnv` resolves without an export.
    expect({ ...env, path: asPosix(env.path) }).toMatchObject({
      path: '/home/tester/.dsh/.env',
      format: 'env',
      sensitive: true,
      content: 'FREELLMAPI_API_KEY=freellmapi-test-key\n',
    });
  });

  it('adds a named DeepSeek Harness profile as a second route without moving the default', () => {
    const dsh = tools.find(tool => tool.id === 'dsh')!;
    const value = dsh.generate({ ...context, profile: 'Work Laptop' }).files[0].value as Record<string, unknown>;
    const providers = (value['llm-pi-ai'] as { providers: Record<string, unknown> }).providers;
    expect(Object.keys(providers)).toEqual(['freellmapi-work-laptop']);
    expect(value['agent-default-model']).toBeUndefined();
  });

  it('writes MiMo Code a custom provider its own schema accepts', () => {
    const mimo = tools.find(tool => tool.id === 'mimo')!;
    const [config] = mimo.generate(context).files;
    // The global config directory is XDG-based, and `config.json` is the
    // weakest of the three names it merges, so a hand-written
    // `mimocode.json` still wins.
    expect(asPosix(config.path)).toBe('/home/tester/.config/mimocode/config.json');
    const value = config.value as {
      model: string;
      provider: {
        freellmapi: {
          npm: string;
          options: Record<string, string>;
          models: Record<string, { limit: Record<string, number> }>;
        };
      };
    };
    const provider = value.provider.freellmapi;
    expect(provider.npm).toBe('@ai-sdk/openai-compatible');
    expect(provider.options).toEqual({
      baseURL: 'http://localhost:3000/v1',
      apiKey: '{env:FREELLMAPI_API_KEY}',
    });
    // `provider.<id>.models.<id>.limit` requires context AND output.
    expect(provider.models['fast-coder'].limit).toEqual({ context: 131072, output: 8192 });
    // The default model has to name an entry that exists in that map.
    expect(value.model).toBe('freellmapi/fast-coder');
    expect(Object.keys(provider.models)).toContain(value.model.split('/')[1]);
    // MIMOCODE_API_KEY and MIMOCODE_BASE_URL do not exist.
    expect(JSON.stringify(mimo.generate(context))).not.toContain('MIMOCODE_');
  });

  it('keeps the MiMo Code default model in its own provider map when auto leads', () => {
    const liveContext: GenerateContext = {
      ...context,
      models: [
        { id: 'auto', name: 'Auto', available: true, context_window: 200_000 },
        ...context.models,
      ],
    };
    const value = tools.find(tool => tool.id === 'mimo')!
      .generate(liveContext).files[0].value as {
        model: string;
        provider: { freellmapi: { models: Record<string, unknown> } };
      };
    expect(value.model).toBe('freellmapi/auto');
    expect(Object.keys(value.provider.freellmapi.models)).toContain('auto');
  });

  it('adds a named MiMo Code profile as a second provider without claiming the default model', () => {
    const config = tools.find(tool => tool.id === 'mimo')!
      .generate({ ...context, profile: 'Work' }).files[0].value as any;
    expect(config.model).toBeUndefined();
    expect(Object.keys(config.provider)).toEqual(['freellmapi-work']);
    expect(config.provider['freellmapi-work'].name).toBe('FreeLLMAPI (Work)');
    expect(config.provider['freellmapi-work'].npm).toBe('@ai-sdk/openai-compatible');
  });

  it('writes OpenClaw as a custom provider plus the default model ref, key via its own .env', () => {
    // OpenClaw resolves `${VAR}` in openclaw.json from the global
    // ~/.openclaw/.env it loads itself, so the pair works with nothing
    // exported. A custom origin gets no attribution header from OpenClaw, so
    // the provider carries a static User-Agent the gateway can classify.
    const [config, env] = tools.find(tool => tool.id === 'openclaw')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/home/tester/.openclaw/openclaw.json');
    expect(config.format).toBe('json');
    const value = config.value as {
      agents: { defaults: { model: { primary: string } } }
      models: { providers: Record<string, { baseUrl: string; apiKey: string; api: string; headers: Record<string, string>; models: { id: string }[] }> }
    };
    expect(value.agents.defaults.model.primary).toBe('freellmapi/fast-coder');
    const provider = value.models.providers.freellmapi;
    expect(provider.baseUrl).toBe('http://localhost:3000/v1');
    expect(provider.apiKey).toBe('${FREELLMAPI_API_KEY}');
    expect(provider.api).toBe('openai-completions');
    expect(provider.headers).toEqual({ 'User-Agent': 'openclaw' });
    expect(provider.models.map(model => model.id)).toEqual(['fast-coder', 'reasoning-model']);
    expect(asPosix(env.path)).toBe('/home/tester/.openclaw/.env');
    expect(env.sensitive).toBe(true);
    expect(env.content).toBe('FREELLMAPI_API_KEY=freellmapi-test-key\n');
  });

  it('gives a named OpenClaw profile its own provider without touching the default model', () => {
    const generation = tools.find(tool => tool.id === 'openclaw')!.generate({ ...context, profile: 'Work Box' });
    const value = generation.files[0].value as { agents?: unknown; models: { providers: Record<string, unknown> } };
    expect(value.agents).toBeUndefined();
    expect(Object.keys(value.models.providers)).toEqual(['freellmapi-work-box']);
  });

  it('honours OPENCLAW_CONFIG_PATH and OPENCLAW_STATE_DIR the way OpenClaw does', () => {
    vi.stubEnv('OPENCLAW_STATE_DIR', '/srv/claw');
    const [config, env] = tools.find(tool => tool.id === 'openclaw')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/srv/claw/openclaw.json');
    expect(asPosix(env.path)).toBe('/srv/claw/.env');
    vi.stubEnv('OPENCLAW_CONFIG_PATH', '/etc/openclaw.json');
    expect(tools.find(tool => tool.id === 'openclaw')!.generate(context).files[0].path).toBe('/etc/openclaw.json');
  });

  it('writes Hermes Agent as a custom model block with the key routed through its .env', () => {
    // config.yaml is Hermes's single source of truth for the endpoint:
    // OPENAI_BASE_URL is ignored for non-OpenAI hosts and OPENAI_API_KEY is only
    // sent to OpenAI hosts, so both go in the `model` block, the key as the
    // `${VAR}` form Hermes expands from ~/.hermes/.env. Leftover key_env keys
    // from the wizard are retired so they cannot shadow api_key.
    const [config, env] = tools.find(tool => tool.id === 'hermes')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/home/tester/.hermes/config.yaml');
    expect(config.format).toBe('yaml');
    expect(config.value).toEqual({
      model: {
        provider: 'custom',
        default: 'fast-coder',
        base_url: 'http://localhost:3000/v1',
        api_key: '${FREELLMAPI_API_KEY}',
        api_mode: 'chat_completions',
        context_length: 131072,
        default_headers: { 'User-Agent': 'hermes-agent' },
        key_env: undefined,
        api_key_env: undefined,
      },
    });
    expect(asPosix(env.path)).toBe('/home/tester/.hermes/.env');
    expect(env.sensitive).toBe(true);
    expect(env.content).toBe('FREELLMAPI_API_KEY=freellmapi-test-key\n');
  });

  it('gives a named Hermes profile a providers entry instead of the default model', () => {
    vi.stubEnv('HERMES_HOME', '/srv/hermes');
    const [config] = tools.find(tool => tool.id === 'hermes')!.generate({ ...context, profile: 'lab' }).files;
    expect(asPosix(config.path)).toBe('/srv/hermes/config.yaml');
    const value = config.value as { model?: unknown; providers: Record<string, { api: string; default_model: string }> };
    expect(value.model).toBeUndefined();
    expect(value.providers['freellmapi-lab'].api).toBe('http://localhost:3000/v1');
    expect(value.providers['freellmapi-lab'].default_model).toBe('fast-coder');
  });

  it('writes Pi as a models.json provider plus the startup default in settings.json', () => {
    // Pi has no .env of its own, so the key is literal in the 0600 models.json.
    // A provider entry only fills /model; defaultProvider + defaultModel in
    // settings.json is what a fresh `pi` starts on. A custom origin gets the
    // bare openai-node UA from Pi, so the provider names the client itself.
    const [models, settings] = tools.find(tool => tool.id === 'pi')!.generate(context).files;
    expect(asPosix(models.path)).toBe('/home/tester/.pi/agent/models.json');
    expect(models.format).toBe('json');
    expect(models.sensitive).toBe(true);
    const provider = (models.value as { providers: Record<string, any> }).providers.freellmapi;
    expect(provider).toMatchObject({
      name: 'FreeLLMAPI',
      baseUrl: 'http://localhost:3000/v1',
      api: 'openai-completions',
      apiKey: 'freellmapi-test-key',
      headers: { 'User-Agent': 'pi-coding-agent' },
    });
    expect(provider.models.map((model: { id: string }) => model.id)).toEqual(['fast-coder', 'reasoning-model']);
    expect(provider.models[0]).toEqual({
      id: 'fast-coder',
      name: 'Fast Coder',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      maxTokens: 8192,
    });
    expect(asPosix(settings.path)).toBe('/home/tester/.pi/agent/settings.json');
    expect(settings.sensitive).toBeUndefined();
    expect(settings.value).toEqual({ defaultProvider: 'freellmapi', defaultModel: 'fast-coder' });
  });

  it('keeps `auto` first in the Pi roster when it is the default', () => {
    const liveContext: GenerateContext = {
      ...context,
      models: [{ id: 'auto', name: 'Auto', available: true, context_window: 200_000 }, ...context.models],
    };
    const [models, settings] = tools.find(tool => tool.id === 'pi')!.generate(liveContext).files;
    const provider = (models.value as { providers: Record<string, { models: { id: string }[] }> }).providers.freellmapi;
    expect(provider.models.map(model => model.id)).toEqual(['auto', 'fast-coder', 'reasoning-model']);
    expect(settings.value).toEqual({ defaultProvider: 'freellmapi', defaultModel: 'auto' });
  });

  it('gives a named Pi profile its own provider and leaves the default model alone', () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', '/srv/pi');
    const files = tools.find(tool => tool.id === 'pi')!.generate({ ...context, profile: 'Work Box' }).files;
    expect(files).toHaveLength(1);
    expect(asPosix(files[0].path)).toBe('/srv/pi/models.json');
    const providers = (files[0].value as { providers: Record<string, { name: string }> }).providers;
    expect(Object.keys(providers)).toEqual(['freellmapi-work-box']);
    expect(providers['freellmapi-work-box'].name).toBe('FreeLLMAPI (Work Box)');
  });

  it('writes Reasonix as a [[providers]] entry plus its key in the Reasonix .env', () => {
    // Reasonix names the key variable in config.toml and keeps the value in the
    // .env beside it, which it loads itself. `default_model` is provider/model
    // and must sit in the root region, above the array entry.
    const [config, env] = tools.find(tool => tool.id === 'reasonix')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/home/tester/.reasonix/config.toml');
    expect(config.format).toBe('toml');
    expect(config.sensitive).toBeUndefined();
    const lines = (config.content ?? '').split('\n');
    expect(lines[0]).toBe('default_model = "freellmapi/fast-coder"');
    expect(lines.indexOf('[[providers]]')).toBeGreaterThan(0);
    expect(lines).toContain('name = "freellmapi"');
    expect(lines).toContain('kind = "openai"');
    expect(lines).toContain('base_url = "http://localhost:3000/v1"');
    expect(lines).toContain('models = ["fast-coder", "reasoning-model"]');
    expect(lines).toContain('default = "fast-coder"');
    expect(lines).toContain('api_key_env = "FREELLMAPI_API_KEY"');
    expect(lines).toContain('context_window = 131072');
    expect(config.content).not.toContain('freellmapi-test-key');
    expect({ ...env, path: asPosix(env.path) }).toEqual({
      path: '/home/tester/.reasonix/.env',
      format: 'env',
      sensitive: true,
      content: 'FREELLMAPI_API_KEY=freellmapi-test-key\n',
    });
  });

  it('keeps `auto` first in the Reasonix roster when it is the default', () => {
    const liveContext: GenerateContext = {
      ...context,
      models: [{ id: 'auto', name: 'Auto', available: true, context_window: 200_000 }, ...context.models],
    };
    const [config] = tools.find(tool => tool.id === 'reasonix')!.generate(liveContext).files;
    expect(config.content).toContain('default_model = "freellmapi/auto"');
    expect(config.content).toContain('models = ["auto", "fast-coder", "reasoning-model"]');
  });

  it('gives a named Reasonix profile its own provider and leaves the default model alone', () => {
    vi.stubEnv('REASONIX_HOME', '/srv/reasonix');
    const [config, env] = tools.find(tool => tool.id === 'reasonix')!.generate({ ...context, profile: 'Work Box' }).files;
    expect(asPosix(config.path)).toBe('/srv/reasonix/config.toml');
    expect(asPosix(env.path)).toBe('/srv/reasonix/.env');
    expect(config.content).not.toContain('default_model');
    expect(config.content!.split('\n')[0]).toBe('[[providers]]');
    expect(config.content).toContain('name = "freellmapi-work-box"');
    expect(config.content).toContain('display_name = "FreeLLMAPI (Work Box)"');
  });

  it('writes ZCode as a custom provider in ~/.zcode/v2/provider_config.json', () => {
    // ZCode has no env lookup for custom providers — the key has to live in
    // the file, which the writer then protects with 0600 (sensitive: true).
    const [config] = tools.find(tool => tool.id === 'zcode')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/home/tester/.zcode/v2/provider_config.json');
    expect(config.format).toBe('json');
    expect(config.sensitive).toBe(true);
    const value = config.value as {
      schemaVersion: number;
      config: {
        providerConfigRules: { providerRules: {
          providerId: string; providerName: string;
          config: { access: { type: string; apiKey: string }; api: { type: string; baseUrl: string }; personalModelIds: string[] };
        }[] };
        modelConfigRules: {
          providerModelRules: { providerId: string; modelId: string; config: { properties: { contextWindow: number }; optionSpecs: { maxOutputTokens: { max: number; map: string } } } }[];
          manualProviderModelRules: unknown[];
        };
        providerOrder: string[];
        defaultModelSelection: { providerId: string; modelId: string };
      };
    };
    expect(value.schemaVersion).toBe(1);
    const [provider] = value.config.providerConfigRules.providerRules;
    expect(provider.providerId).toBe('freellmapi');
    expect(provider.providerName).toBe('FreeLLMAPI');
    expect(provider.config.access).toEqual({ type: 'api-key', apiKey: 'freellmapi-test-key' });
    expect(provider.config.api).toEqual({ type: 'openai-chat-completions', baseUrl: 'http://localhost:3000/v1' });
    expect(provider.config.personalModelIds).toEqual(['fast-coder', 'reasoning-model']);
    const rules = value.config.modelConfigRules.providerModelRules;
    expect(rules.map(rule => rule.modelId)).toEqual(['fast-coder', 'reasoning-model']);
    expect(rules[0].config.properties.contextWindow).toBe(131072);
    expect(rules[0].config.optionSpecs.maxOutputTokens.map).toBe('{"max_tokens": maxOutputTokens}');
    expect(value.config.modelConfigRules.manualProviderModelRules).toEqual([]);
    expect(value.config.defaultModelSelection).toEqual({ providerId: 'freellmapi', modelId: 'fast-coder' });
    // The rule arrays are merged per provider, never replaced whole.
    expect(config.arrays?.['config.providerConfigRules.providerRules']).toEqual({ ownedBy: { providerId: 'freellmapi' } });
  });

  it('follows ZCODE_PERSONAL_PROVIDER_CONFIG_FILE for ZCode', () => {
    vi.stubEnv('ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', '/srv/zcode/provider_config.json');
    const [config] = tools.find(tool => tool.id === 'zcode')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/srv/zcode/provider_config.json');
  });

  it('gives a named ZCode profile its own provider entry', () => {
    const [config] = tools.find(tool => tool.id === 'zcode')!.generate({ ...context, profile: 'Work Box' }).files;
    const value = config.value as { config: { providerConfigRules: { providerRules: { providerId: string; providerName: string }[] } } };
    const [provider] = value.config.providerConfigRules.providerRules;
    expect(provider.providerId).toBe('freellmapi-work-box');
    expect(provider.providerName).toBe('FreeLLMAPI (Work Box)');
  });

  it('writes Zero as an openai-compatible provider in ~/.config/zero/config.json', () => {
    const [config] = tools.find(tool => tool.id === 'zero')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/home/tester/.config/zero/config.json');
    expect(config.format).toBe('json');
    expect(config.sensitive).toBe(true);
    const value = config.value as {
      activeProvider?: string;
      providers: { name: string; provider: string; baseURL: string; apiKey: string; model: string; description: string }[];
    };
    expect(value.activeProvider).toBe('freellmapi');
    expect(value.providers).toEqual([{
      name: 'freellmapi',
      provider: 'openai-compatible',
      baseURL: 'http://localhost:3000/v1',
      apiKey: 'freellmapi-test-key',
      model: 'fast-coder',
      description: 'FreeLLMAPI',
    }]);
    expect(config.arrays?.providers).toEqual({ ownedBy: { name: 'freellmapi' } });

    const existing = JSON.stringify({
      activeProvider: 'personal',
      providers: [
        { name: 'personal', provider: 'openai', model: 'gpt-4o' },
        { name: 'freellmapi', provider: 'openai-compatible', baseURL: 'http://old/v1', apiKey: 'old', model: 'old' },
      ],
    }, null, 2);
    const merged = JSON.parse(renderFile(config, existing));
    expect(merged.activeProvider).toBe('freellmapi');
    expect(merged.providers).toHaveLength(2);
    expect(merged.providers[0]).toEqual({ name: 'personal', provider: 'openai', model: 'gpt-4o' });
    expect(merged.providers[1].baseURL).toBe('http://localhost:3000/v1');
    expect(renderFile(config, renderFile(config, existing))).toBe(renderFile(config, existing));
  });

  it('follows XDG_CONFIG_HOME and keeps activeProvider untouched for named Zero profiles', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '/srv/xdg');
    const [config] = tools.find(tool => tool.id === 'zero')!.generate({ ...context, profile: 'Work Box' }).files;
    if (process.platform !== 'win32') {
      expect(asPosix(config.path)).toBe('/srv/xdg/zero/config.json');
    }
    const value = config.value as { activeProvider?: string; providers: { name: string; description: string }[] };
    expect(value.activeProvider).toBeUndefined();
    expect(value.providers[0].name).toBe('freellmapi-work-box');
    expect(value.providers[0].description).toBe('FreeLLMAPI (Work Box)');
  });

  it('prints Dyad custom provider values without touching its database (#1913)', () => {
    const tool = tools.find(entry => entry.id === 'dyad')!;
    expect(tool.configType).toBe('guide');
    const generation = tool.generate({ ...context, url: 'http://localhost:3000/' });
    // Dyad's providers live in its SQLite DB and its keys in the OS keychain.
    expect(generation.files).toEqual([]);
    // Dyad appends /models and /chat/completions to the base URL as typed.
    expect(generation.notes).toContain('API Base URL: http://localhost:3000/v1');
    expect(generation.notes.join('\n')).toContain('freellmapi-test-key');
    expect(generation.notes.join('\n')).toContain('Model ID fast-coder');
  });

  it('writes AtomCode account and model tables with a root default_model', () => {
    const [config] = tools.find(tool => tool.id === 'atomcode')!.generate(context).files;
    expect(asPosix(config.path)).toBe('/home/tester/.atomcode/config.toml');
    expect(config.format).toBe('toml');
    expect(config.sensitive).toBe(true);
    const lines = (config.content ?? '').split('\n');
    expect(lines[0]).toBe('default_model = "freellmapi"');
    expect(lines).toContain('[provider_accounts.freellmapi]');
    expect(lines).toContain('provider = "openai"');
    expect(lines).toContain('base_url = "http://localhost:3000/v1"');
    expect(lines).toContain('api_key = "freellmapi-test-key"');
    expect(lines).toContain('[models.freellmapi]');
    expect(lines).toContain('account = "freellmapi"');
    expect(lines).toContain('model = "fast-coder"');
    expect(lines).toContain('context_window = 131072');
    expect(config.content).not.toContain('default_provider');
  });

  it('adds a named AtomCode profile as a second account without claiming default_model', () => {
    const [config] = tools.find(tool => tool.id === 'atomcode')!
      .generate({ ...context, profile: 'Work' }).files;
    const lines = (config.content ?? '').split('\n');
    expect(config.content).not.toContain('default_model');
    expect(lines).toContain('[provider_accounts.freellmapi-work]');
    expect(lines).toContain('[models.freellmapi-work]');
    expect(lines).toContain('account = "freellmapi-work"');
    expect(lines).toContain('model = "fast-coder"');
  });

  it('switches an existing AtomCode default without removing unrelated configuration', () => {
    const [config] = tools.find(tool => tool.id === 'atomcode')!.generate({
      ...context, requestedModelId: 'reasoning-model', url: 'http://localhost:3000/v1',
    }).files;
    const existing = [
      'default_model = "personal"',
      'default_provider = "legacy"',
      '[models.personal]',
      'account = "personal"',
      'model = "keep-model"',
      '[provider_accounts.personal]',
      'provider = "openai"',
      'api_key = "keep-key"',
      '[models.freellmapi]',
      'model = "stale-model"',
      '[provider_accounts.freellmapi]',
      'api_key = "stale-key"',
    ].join('\n');
    const merged = renderFile(config, existing);
    const lines = merged.split('\n');
    const firstTable = lines.findIndex(line => line.startsWith('['));
    expect(lines.slice(0, firstTable)).toContain('default_model = "freellmapi"');
    expect(merged.match(/^default_model =/gm)).toHaveLength(1);
    expect(merged).toContain('default_provider = "legacy"');
    expect(merged).toContain('[models.personal]\naccount = "personal"\nmodel = "keep-model"');
    expect(merged).toContain('[provider_accounts.personal]\nprovider = "openai"\napi_key = "keep-key"');
    expect(merged).toContain('model = "reasoning-model"');
    expect(merged).toContain('context_window = 262144');
    expect(merged).toContain('base_url = "http://localhost:3000/v1"');
    expect(merged).not.toContain('stale-');
    expect(renderFile(config, merged)).toBe(merged);
  });

  it('uses /v1 for every OpenAI-compatible generated base URL', () => {
    for (const tool of tools.filter(entry => entry.protocol.startsWith('OpenAI'))) {
      expect(tool.baseUrlSupport, tool.id).toBe('/v1');
    }
    expect(tools.find(tool => tool.id === 'claude')!.baseUrlSupport).toBe('root');
  });

  it('keeps the dashboard metadata export in sync with the tool catalog', () => {
    const expected = tools.map(({ generate: _generate, ...tool }) => tool);
    const packageMetadata = JSON.parse(fs.readFileSync(
      path.resolve(import.meta.dirname, '../tools.json'),
      'utf8',
    ));
    const dashboardMetadata = JSON.parse(fs.readFileSync(
      path.resolve(import.meta.dirname, '../../client/src/data/agent-tools.json'),
      'utf8',
    ));
    expect(packageMetadata).toEqual(expected);
    expect(dashboardMetadata).toEqual(expected);
  });
});
