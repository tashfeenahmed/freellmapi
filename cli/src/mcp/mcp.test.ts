import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applySetup } from '../index.js';
import { SUGGESTED_PROVIDERS } from './providers.js';
import { createHandler, serve } from './server.js';
import { canonicalRoot, loadState, saveGatewayKey, statePath } from './state.js';
import { readDockerInstall, type System } from './system.js';

const KEY = 'freellmapi-secret-unified-key';

// A router small enough to read: the endpoints the MCP uses, with switches.
interface FakeRouter {
  root: string;
  close(): void;
  requests: Array<{ path: string; auth?: string; body: any }>;
  linkStatus: 'pending' | 'approved' | 'denied';
  hasLinks: boolean;
  mcpOn: boolean;
  tier: string | null;
  providers: Record<string, { keys: Record<string, number>; active_cooldowns: number; available_models: number; key_optional?: boolean }>;
  models: Array<{ id: string; name: string; context_window: number; available: boolean; platforms: string[]; supports_tools: boolean }>;
  routedVia: string;
}

async function fakeRouter(): Promise<FakeRouter> {
  const router = {
    requests: [], linkStatus: 'pending', hasLinks: true, mcpOn: true, tier: 'monthly', providers: {}, models: [], routedVia: 'google/gemini',
  } as unknown as FakeRouter;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const url = req.url ?? '';
    router.requests.push({ path: url, auth: req.headers.authorization, body });
    const json = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (url === '/livez') return json(200, { status: 'ok', version: '1', uptime_s: 1 });
    if (url === '/api/auth/status') return json(200, { needsSetup: false });
    if (url.startsWith('/v1/models')) {
      if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, {});
      return json(200, { data: [{ id: 'auto', context_window: 128_000 }, { id: 'gemini', context_window: 1_000_000 }] });
    }
    if (url === '/api/agent-link/start' && router.hasLinks) return json(201, { id: 'link-1', secret: 'link-secret', code: 'ABCD-2345', expiresInSec: 600 });
    if (url === '/api/agent-link/poll') return json(200, router.linkStatus === 'approved' ? { status: 'approved', apiKey: KEY } : { status: router.linkStatus });
    if (url === '/mcp') {
      if (!router.mcpOn) return json(403, { error: { message: 'off' } });
      if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: { message: 'Invalid API key' } });
      const { name, arguments: args } = body.params;
      const reply = (value: unknown, isError = false) => json(200, { result: { content: [{ type: 'text', text: isError ? value : JSON.stringify(value) }], isError } });
      if (name === 'healthcheck') return reply({ available_models: router.models.length, catalog: { tier: router.tier } });
      if (name === 'provider_health') return reply(router.providers);
      if (name === 'list_models') return reply({ models: router.models });
      if (name === 'ask_freellmapi') {
        if (args.model === 'nope') return reply('FreeLLMAPI inference failed (404): model nope not found', true);
        return reply({ answer: 'I am ready.', model: args.model, routed_via: router.routedVia });
      }
      return reply({ called: name });
    }
    json(404, { error: { message: 'not found' } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  router.root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  router.close = () => server.close();
  return router;
}

let home: string;
let router: FakeRouter;
let opened: string[];
let system: System;
const provider = (n = 1, status = 'healthy', models = 3) => ({ keys: { [status]: n }, active_cooldowns: 0, available_models: models });
const model = (id: string, ...platforms: string[]) => ({ id, name: id, context_window: 1000, available: true, platforms, supports_tools: true });

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-mcp-'));
  router = await fakeRouter();
  opened = [];
  system = {
    platform: 'linux', homeDir: home,
    openUrl: async url => { opened.push(url); return true; },
    containerEngine: async () => 'docker',
    portInUse: async () => false,
    dockerInstall: () => undefined,
    startInstaller: vi.fn(async port => ({ state: 'done' as const, url: `http://127.0.0.1:${port}`, log: [] })),
  };
});
afterEach(() => { router.close(); fs.rmSync(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });

// The catalog service is public; tests must not call it.
const fetchImpl: typeof fetch = (input, init) => (String(input).startsWith('https://api.freellmapi.co')
  ? Promise.resolve(new Response(JSON.stringify({ lead: { newModels: 327 } })))
  : fetch(input, init));

function connect(options: { url?: string; apiKey?: string } = {}) {
  const handle = createHandler({ url: router.root, applySetup, system, fetchImpl, approvalWaitMs: 30, installWaitMs: 30, pollMs: 5, ...options });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply: any = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const text: string = reply.result.content[0].text;
    return { text, error: reply.result.isError === true, data: reply.result.isError ? undefined : JSON.parse(text) };
  };
  return { handle, call };
}

describe('protocol', () => {
  it('negotiates a version, describes itself and lists closed tool schemas', async () => {
    const { handle } = connect();
    const init: any = await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } } });
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(init.result.instructions).toContain('setup_status');
    const unknown: any = await handle({ id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    expect(unknown.result.protocolVersion).toBe('2025-11-25');

    const { result }: any = await handle({ id: 2, method: 'tools/list' });
    expect(result.tools.map((tool: any) => tool.name)).toEqual([
      'setup_status', 'install_router', 'link_router', 'suggest_providers', 'add_provider_key', 'test_router', 'connect_agent',
      'premium_info', 'ask_freellmapi', 'list_models', 'quota_outlook', 'usage_summary',
    ]);
    for (const tool of result.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(tool.inputSchema.properties).some(name => /key|^token|secret|password/i.test(name))).toBe(false);
    }
  });

  it('keeps the Claude Desktop extension manifest aligned with the MCP server', async () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../../mcpb/manifest.json', import.meta.url), 'utf8'));
    const { handle } = connect();
    const { result }: any = await handle({ id: 1, method: 'tools/list' });

    expect(manifest.manifest_version).toBe('0.3');
    expect(manifest.server.mcp_config.command).toBe('node');
    expect(manifest.server.mcp_config.args).toEqual(['${__dirname}/server/index.js']);
    expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(result.tools.map((tool: any) => tool.name));
    expect(manifest.user_config).toBeUndefined();
  });

  it('answers per line, survives bad input and stays quiet on notifications', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const done = serve({ url: router.root, applySetup, system }, input, output);
    input.end('{"jsonrpc":"2.0","method":"notifications/initialized"}\nnot json\n{"jsonrpc":"2.0","id":7,"method":"ping"}\n{"jsonrpc":"2.0","id":8,"method":"nope"}\n');
    await done;
    output.end();
    const lines = (await text(output)).trim().split('\n').map(line => JSON.parse(line));
    expect(lines.map(line => [line.id, line.error?.code])).toEqual([[null, -32700], [7, undefined], [8, -32601]]);
  });

  it('refuses unknown arguments without repeating their value', async () => {
    const { text, error } = await connect().call('add_provider_key', { platform: 'groq', key: 'gsk_live_secret' });
    expect(error).toBe(true);
    expect(text).toContain('Unknown argument: key');
    expect(text).not.toContain('gsk_live_secret');
    expect(opened).toEqual([]);
  });
});

describe('finding and installing', () => {
  it('says to install when nothing runs, and installs only with confirm', async () => {
    router.close();
    // No url given, so the defaults are tried; keep them away from a real router.
    const offline: typeof fetch = async () => { throw new TypeError('fetch failed'); };
    const handle = createHandler({ applySetup, system, fetchImpl: offline, installWaitMs: 10, pollMs: 5 });
    const call = async (name: string, args = {}) => JSON.parse(((await handle({ id: 1, method: 'tools/call', params: { name, arguments: args } })) as any).result.content[0].text);
    expect((await call('setup_status')).next_step).toContain('install_router');
    expect((await call('install_router')).recommended).toBe('docker');
    expect((await call('install_router', { method: 'docker' })).will_do.join(' ')).toContain('http://127.0.0.1:3001');
    expect(system.startInstaller).not.toHaveBeenCalled();
    await call('install_router', { method: 'docker', port: 3005, confirm: true });
    expect(system.startInstaller).toHaveBeenCalledExactlyOnceWith(3005, '127.0.0.1');
  });

  it.each([
    ['missing', 'not installed'],
    ['not_running', 'not running'],
  ] as const)('explains Docker being %s', async (engine, words) => {
    router.close();
    system.containerEngine = async () => engine;
    const { text, error } = await connect().call('install_router', { method: 'docker', confirm: true });
    expect(error).toBe(true);
    expect(text).toContain(words);
    expect(system.startInstaller).not.toHaveBeenCalled();
  });

  it('does not install over another program on the port', async () => {
    router.close();
    system.portInUse = async () => true;
    expect((await connect().call('install_router', { method: 'docker', confirm: true })).text).toContain('port 3001');
    expect(system.startInstaller).not.toHaveBeenCalled();
  });
});

describe('updating a Docker install', () => {
  it('keeps the port and network setting it already has', async () => {
    const port = Number(new URL(router.root).port);
    system.dockerInstall = () => ({ port, hostBind: '0.0.0.0' });
    const { call } = connect();
    expect((await call('install_router', { method: 'docker', port: 4000 })).data.will_do[1]).toContain(`port ${port}`);
    await call('install_router', { method: 'docker', port: 4000, confirm: true });
    expect(system.startInstaller).toHaveBeenCalledExactlyOnceWith(port, '0.0.0.0');
  });

  it('does not add a second router next to another kind of install', async () => {
    const { data } = await connect().call('install_router', { method: 'docker', confirm: true });
    expect(data.already_running).toBe(router.root);
    expect(system.startInstaller).not.toHaveBeenCalled();
  });

  it('reads the settings the installer wrote', () => {
    expect(readDockerInstall(home)).toBeUndefined();
    fs.writeFileSync(path.join(home, '.env'), 'ENCRYPTION_KEY=x\nPORT=3009\nHOST_BIND=0.0.0.0\n');
    expect(readDockerInstall(home)).toEqual({ port: 3009, hostBind: '0.0.0.0' });
  });
});

describe('linking', () => {
  it('shows the code, saves the approved key privately and never returns it', async () => {
    const { call } = connect();
    expect((await call('setup_status')).data.next_step).toContain('link_router');
    const link = await call('link_router');
    expect(link.data.code).toBe('ABCD-2345');
    expect(opened).toEqual([`${router.root.replace('127.0.0.1', 'localhost')}/connect?request=link-1`]);
    expect(link.text).not.toContain('link-secret');

    const waiting = await call('setup_status');
    expect(waiting.data).toMatchObject({ linked: false, link_code: 'ABCD-2345' });

    router.linkStatus = 'approved';
    const linked = await call('setup_status');
    expect(linked.data.linked).toBe(true);
    expect(linked.text).not.toContain(KEY);
    expect(loadState(home).keys).toEqual({ [router.root]: KEY });
    if (process.platform !== 'win32') expect(fs.statSync(statePath(home)).mode & 0o777).toBe(0o600);
  });

  it('stops when the user denies', async () => {
    const { call } = connect();
    await call('link_router');
    router.linkStatus = 'denied';
    expect((await call('setup_status')).data.next_step).toContain('denied');
    expect(loadState(home).keys).toBeUndefined();
  });

  it('points an older router to an update or mcp-login', async () => {
    router.hasLinks = false;
    const { data } = await connect().call('link_router');
    expect(data.linked).toBe(false);
    expect(data.next_step).toContain('mcp-login --url');
    expect(opened).toEqual([]);
  });

  it('forgets a saved key the router refuses, but only sends keys to their own router', async () => {
    saveGatewayKey('http://localhost:9999', KEY, home);
    saveGatewayKey(router.root, 'old-key', home);
    const { data } = await connect().call('setup_status');
    expect(data).toMatchObject({ linked: false });
    expect(data.problem).toContain('link_router');
    expect(loadState(home).keys).toEqual({ 'http://127.0.0.1:9999': KEY });
    expect(router.requests.some(request => request.auth?.includes(KEY))).toBe(false);
  });

  it('explains a router whose MCP server is off', async () => {
    router.mcpOn = false;
    expect((await connect({ apiKey: KEY }).call('setup_status')).data.problem).toContain('MCP server is off');
  });
});

describe('providers and tests', () => {
  it('walks from no key, to one, to done', async () => {
    const { call } = connect({ apiKey: KEY });
    expect((await call('setup_status')).data.next_step).toContain('suggest_providers');
    // What a new install looks like: shared providers on, no key of the user's.
    const shared = { ovh: { ...provider(), key_optional: true }, kilo: { ...provider(), key_optional: true }, aihorde: { ...provider(), key_optional: true } };
    router.providers = shared;
    expect((await call('setup_status')).data.next_step).toMatch(/not added a provider key yet.*suggest_providers/);
    router.providers = { ...shared, google: provider() };
    expect((await call('setup_status')).data.next_step).toContain('keys for 1 provider.');
    router.providers = { google: provider(), groq: provider(1, 'unknown'), cohere: provider() };
    expect((await call('setup_status')).data.next_step).toContain('Setup is complete');
    router.providers.groq = provider(1, 'invalid');
    expect((await call('setup_status')).data).toMatchObject({ rejected_keys: ['groq'] });
  });

  it('suggests providers the dashboard knows, with the same links', async () => {
    router.providers = { google: provider() };
    const { data } = await connect({ apiKey: KEY }).call('suggest_providers');
    expect(data.providers.filter((entry: any) => entry.has_key).map((entry: any) => entry.platform)).toEqual(['google']);
    const dashboard = fs.readFileSync(fileURLToPath(new URL('../../../client/src/components/keys/shared.tsx', import.meta.url)), 'utf8');
    for (const { platform, url } of SUGGESTED_PROVIDERS) {
      expect(dashboard).toMatch(new RegExp(`value: '${platform}', label: '[^']+', url: '${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
    }
  });

  it('opens the Add key form for one provider', async () => {
    const { data } = await connect().call('add_provider_key', { platform: 'groq' });
    expect(opened[0]).toMatch(/\/keys\?add=groq$/);
    expect(data.get_the_key_at).toBe('https://console.groq.com/keys');
    expect((await connect().call('add_provider_key', { platform: '../x' })).error).toBe(true);
  });

  it('tests one provider with a model only it serves', async () => {
    router.providers = { groq: provider() };
    router.models = [model('shared', 'groq', 'google'), model('only-groq', 'groq')];
    router.routedVia = 'groq/only-groq';
    const { call } = connect({ apiKey: KEY });
    expect((await call('test_router', { provider: 'groq' })).data).toMatchObject({ ok: true, model: 'only-groq' });
    router.routedVia = 'google/gemini';
    expect((await call('test_router', { provider: 'groq' })).data.note).toContain('not confirmed');
    expect((await call('test_router', { provider: 'cohere' })).data).toMatchObject({ ok: false });
  });

  it('filters the model list', async () => {
    router.models = [model('gemini-flash', 'google'), model('llama', 'groq'), model('qwen', 'groq')];
    const { call } = connect({ apiKey: KEY });
    expect((await call('list_models', { provider: 'groq', limit: 1 })).data).toMatchObject({ total: 2, models: [{ id: 'llama' }] });
    expect((await call('list_models', { search: 'GEMINI' })).data.models).toHaveLength(1);
  });
});

describe('Premium', () => {
  it('comes up once, after a request worked', async () => {
    router.providers = { google: provider() };
    const { call } = connect({ apiKey: KEY });
    expect((await call('setup_status')).text).not.toMatch(/\$19/);
    const first = await call('test_router');
    expect(first.data.about_premium).toMatchObject({ live_models_not_in_the_free_catalog_yet: 327 });
    expect(first.data.about_premium.link).toContain('utm_source=mcp');
    expect(first.data.next_step).toContain('Premium');
    const second = await call('test_router');
    expect(second.data.about_premium).toBeUndefined();
    expect(second.data.next_step).not.toContain('Premium');
    // A new session remembers.
    expect((await connect({ apiKey: KEY }).call('test_router')).data.about_premium).toBeUndefined();
  });

  it.each(['live', null])('is not mentioned when the catalog tier is %s', async tier => {
    router.tier = tier;
    expect((await connect({ apiKey: KEY }).call('test_router')).data.about_premium).toBeUndefined();
    expect(loadState(home).premiumMentioned).toBeUndefined();
  });

  it('is explained on request, and offered where a model is missing', async () => {
    const { call } = connect({ apiKey: KEY });
    expect((await call('premium_info')).data.what_stays_the_same).toContain('free limits');
    router.tier = 'live';
    expect((await call('premium_info')).data).toMatchObject({ this_router_has_premium: true });
    expect((await call('ask_freellmapi', { prompt: 'x', model: 'nope' })).text).toContain('premium_info');
  });
});

describe('ask_freellmapi', () => {
  it('offers reasoning_effort and passes it on to the router', async () => {
    const { handle, call } = connect({ apiKey: KEY });
    const { result }: any = await handle({ id: 2, method: 'tools/list' });
    const ask = result.tools.find((tool: any) => tool.name === 'ask_freellmapi');
    expect(ask.inputSchema.properties.reasoning_effort.enum).toEqual(['none', 'minimal', 'low', 'medium', 'high']);

    await call('ask_freellmapi', { prompt: 'x', reasoning_effort: 'low' });
    const sent = router.requests.filter(request => request.body?.params?.name === 'ask_freellmapi');
    expect(sent.map(request => request.body.params.arguments)).toEqual([{ prompt: 'x', reasoning_effort: 'low' }]);
    expect(sent[0]).toMatchObject({
      path: '/mcp',
      auth: `Bearer ${KEY}`,
      body: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'ask_freellmapi' } },
    });
  });
});

describe('connect_agent', () => {
  it('previews without writing or showing file contents, then writes with a backup', async () => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const settings = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, JSON.stringify({ env: { OTHER_SECRET: 'do-not-show' } }));
    const { call } = connect({ apiKey: KEY });

    const preview = await call('connect_agent', { agent: 'claude' });
    expect(preview.data.would_change).toEqual([{ path: settings }]);
    expect(preview.text).not.toMatch(new RegExp(`do-not-show|${KEY}`));
    expect(fs.readFileSync(settings, 'utf8')).not.toContain('ANTHROPIC_BASE_URL');

    const applied = await call('connect_agent', { agent: 'claude', confirm: true });
    expect(applied.text).not.toMatch(new RegExp(`do-not-show|${KEY}`));
    const written = JSON.parse(fs.readFileSync(settings, 'utf8'));
    expect(written.env).toMatchObject({ OTHER_SECRET: 'do-not-show', ANTHROPIC_BASE_URL: router.root });
    expect(fs.existsSync(applied.data.changed_files[0].backup)).toBe(true);
  });

  it('hides the key in instructions for agents set up by hand', async () => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    for (const agent of ['generic', 'cursor', 'dyad']) {
      const { text, error } = await connect({ apiKey: KEY }).call('connect_agent', { agent });
      expect(error).toBe(false);
      expect(text).not.toContain(KEY);
    }
  });
});

it('treats localhost and 127.0.0.1 as one router', () => {
  expect(canonicalRoot('http://localhost:3001/v1/')).toBe('http://127.0.0.1:3001');
  expect(canonicalRoot('http://localhost.example:3001')).toBe('http://localhost.example:3001');
});

describe('release files', () => {
  const read = (file: string) => fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

  it('keeps the MCP registry entry in step with the package', () => {
    const pkg = JSON.parse(read('../../package.json'));
    const entry = JSON.parse(read('../../server.json'));
    expect(entry.name).toBe(pkg.mcpName);
    expect([entry.version, entry.packages[0].version]).toEqual([pkg.version, pkg.version]);
    expect(entry.packages[0].identifier).toBe(pkg.name);
    expect(entry.description.length).toBeLessThanOrEqual(100);
  });

  it('only calls tools the router has', () => {
    const server = read('../../../server/src/routes/mcp.ts');
    const used = [...read('./tools.ts').matchAll(/router\('([a-z_]+)'/g)].map(match => match[1]);
    expect(new Set(used).size).toBeGreaterThan(4);
    for (const name of used) expect(server).toMatch(new RegExp(`^  ${name}: \\{`, 'm'));
  });
});
