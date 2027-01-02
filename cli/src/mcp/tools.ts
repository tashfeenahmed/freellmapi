import type { ApplyResult } from '../config-files.js';
import { tools as agents } from '../tools.js';
import type { ToolDefinition } from '../types.js';
import {
  callRouterTool, DEFAULT_URLS, findGateway, GatewayError, needsAccount, pollLink, startLink, type AgentLink,
} from './gateway.js';
import { SUGGESTED_PROVIDERS } from './providers.js';
import { canonicalRoot, forgetGatewayKey, loadState, saveGatewayKey, updateState } from './state.js';
import { INSTALLER_URL, type InstallJob, type System } from './system.js';

// The setup MCP's tools. Each one returns plain data plus a `next_step` in
// words, because the reader is an agent guiding a person. Three rules hold
// throughout: no key ever passes through the conversation, nothing is installed
// or rewritten without `confirm`, and Premium comes up once.

export interface SetupOptions {
  url: string; profile: string; model?: string; dryRun: boolean;
}

export interface McpOptions {
  /** Set only when the user chose a router (--url or FREELLMAPI_URL). */
  url?: string;
  apiKey?: string;
  applySetup(command: string, options: SetupOptions, apiKey: string, warn?: (message: string) => void):
  Promise<{ tool: ToolDefinition; files: ApplyResult[]; notes: string[] }>;
}

export interface Deps extends McpOptions {
  system: System;
  fetchImpl?: typeof fetch;
  /** How long setup_status waits for the user to approve a link. */
  approvalWaitMs?: number;
  installWaitMs?: number;
  pollMs?: number;
}

export interface Tool {
  title: string;
  description: string;
  inputSchema: { type: 'object'; additionalProperties: false; properties: Record<string, unknown>; required?: string[] };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint?: boolean; openWorldHint: boolean };
  run(args: Record<string, unknown>): Promise<unknown>;
}

const CATALOG_META_URL = 'https://api.freellmapi.co/v1/meta';
const PRICING_URL = 'https://freellmapi.co/pricing?utm_source=mcp&utm_medium=setup_mcp&utm_campaign=premium';
const DOCS_URL = 'https://freellmapi.co/mcp';
const RELEASES_URL = 'https://github.com/tashfeenahmed/freellmapi/releases/latest';
const MS_STORE_URL = 'https://apps.microsoft.com/detail/9PBN6G8K2B7F';
/** Enough keys that one provider's limit does not stop the user. */
const GOOD_KEY_COUNT = 3;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

// The dashboard's sign-in is stored per hostname, and people open it as
// localhost, so 127.0.0.1 would show them a sign-in form they already passed.
const browserRoot = (root: string) => root.replace('//127.0.0.1', '//localhost');

export function createTools(deps: Deps, clientName: () => string): Record<string, Tool> {
  const { system, fetchImpl = fetch, approvalWaitMs = 40_000, installWaitMs = 25_000, pollMs = 2_000 } = deps;
  const home = system.homeDir;
  let link: { root: string; request: AgentLink } | undefined;
  let job: InstallJob | undefined;

  const chosenUrl = deps.url ? canonicalRoot(deps.url) : undefined;

  async function findRouter(): Promise<string | undefined> {
    if (chosenUrl) return findGateway([chosenUrl], fetchImpl);
    const saved = loadState(home).url;
    return findGateway([...(saved ? [saved] : []), ...(job ? [job.url] : []), ...DEFAULT_URLS], fetchImpl);
  }

  const keyFor = (root: string): string | undefined => deps.apiKey ?? loadState(home).keys?.[root];

  async function requireRouter(): Promise<string> {
    const root = await findRouter();
    if (!root) throw new Error(`No running FreeLLMAPI router found${chosenUrl ? ` at ${chosenUrl}` : ''}. Call setup_status for the next step.`);
    return root;
  }

  async function requireLinked(): Promise<{ root: string; apiKey: string }> {
    const root = await requireRouter();
    const apiKey = keyFor(root);
    if (!apiKey) throw new Error('This agent is not linked to the router yet. Call link_router.');
    return { root, apiKey };
  }

  async function router(name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    const { root, apiKey } = await requireLinked();
    try {
      return await callRouterTool(root, apiKey, name, args, { timeoutMs, fetchImpl });
    } catch (error) {
      // A saved key the router refuses is dead (it was regenerated). A key from
      // the environment is the user's to change.
      if (error instanceof GatewayError && error.reason === 'bad_key' && !deps.apiKey) forgetGatewayKey(root, home);
      throw error;
    }
  }

  /** Move a pending link along, waiting a while for the user to answer. */
  async function settleLink(root: string, waitMs: number): Promise<string | undefined> {
    if (!link || link.root !== root) return undefined;
    const until = Date.now() + waitMs;
    for (;;) {
      const answer = await pollLink(root, link.request, fetchImpl);
      if (answer.status === 'approved' && answer.apiKey) {
        saveGatewayKey(root, answer.apiKey, home);
        link = undefined;
        return 'approved';
      }
      if (answer.status !== 'pending') { link = undefined; return answer.status; }
      if (Date.now() + pollMs > until) return 'pending';
      await sleep(pollMs);
    }
  }

  async function premiumFacts() {
    let ahead: number | undefined;
    try {
      const response = await fetchImpl(CATALOG_META_URL, { signal: AbortSignal.timeout(4_000) });
      const count = (await response.json() as { lead?: { newModels?: unknown } }).lead?.newModels;
      if (response.ok && typeof count === 'number' && Number.isSafeInteger(count) && count > 0) ahead = count;
    } catch { /* The rest still holds without today's number. */ }
    return {
      what_it_does: 'Keeps this router\'s model catalog live: new free models, changed limits and provider fixes arrive the same day. The free catalog gets each new model about 30 days later.',
      ...(ahead ? { live_models_not_in_the_free_catalog_yet: ahead } : {}),
      what_stays_the_same: 'Requests still use the user\'s own provider keys and the providers\' free limits.',
      price: '$19 a year, or $49 once. Current offers are on the pricing page.',
      link: PRICING_URL,
    };
  }

  async function status(): Promise<unknown> {
    if (job?.state === 'running') {
      const until = Date.now() + installWaitMs;
      while (job.state === 'running' && Date.now() < until) await sleep(Math.min(pollMs, 1_000));
    }
    const install = job && { state: job.state, ...(job.state === 'done' ? {} : { log: job.log }) };
    const root = await findRouter();
    if (!root) {
      return {
        router: { found: false, ...(chosenUrl ? { looked_at: chosenUrl } : {}) },
        ...(install ? { install } : {}),
        next_step: job?.state === 'running'
          ? 'The installer is still running. Call setup_status again.'
          : job?.state === 'failed'
            ? 'The installer failed. Read install.log, fix the cause with the user, then call install_router again.'
            : chosenUrl
              ? `Nothing answers at ${chosenUrl}, the address in this MCP server's settings. Ask the user to start that router or correct the address.`
              : 'FreeLLMAPI is not running on this computer. Ask the user whether it is already installed: if so, ask them to start it. If not, call install_router.',
      };
    }

    const base = { router: { found: true, url: root, dashboard: browserRoot(root) }, ...(install ? { install } : {}) };
    const answer = await settleLink(root, approvalWaitMs);
    if (answer === 'pending' && link) {
      return {
        ...base, linked: false, link_code: link.request.code,
        next_step: 'Still waiting for the user to approve in the browser. Remind them of the code, then call setup_status again.',
      };
    }
    if (answer === 'denied') {
      return { ...base, linked: false, next_step: 'The user denied the link. Ask whether they want to continue before calling link_router again.' };
    }
    if (!keyFor(root)) {
      return { ...base, linked: false, next_step: 'Call link_router to connect this agent to the router.' };
    }

    let health: any;
    let providers: Record<string, { keys: Record<string, number>; active_cooldowns: number; available_models: number; key_optional?: boolean }>;
    try {
      [health, providers] = await Promise.all([router('healthcheck'), router('provider_health')]);
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      return { ...base, linked: false, problem: error.message, next_step: 'Fix the problem above, then call setup_status again.' };
    }
    const rows = Object.entries(providers).filter(([, row]) => Object.keys(row.keys).length > 0);
    const usable = rows.filter(([, row]) => row.available_models > 0 && Object.entries(row.keys).some(([state, n]) => n > 0 && state !== 'invalid' && state !== 'error'));
    // Only the user's own keys count towards a finished setup: a new install
    // already has a few shared providers that need none.
    const own = usable.filter(([, row]) => !row.key_optional);
    const broken = rows.filter(([, row]) => (row.keys.invalid ?? 0) > 0).map(([platform]) => platform);
    const tier = health?.catalog?.tier;
    return {
      ...base,
      linked: true,
      ...(tier === 'live' || tier === 'monthly' ? { catalog: tier === 'live' ? 'premium' : 'free' } : {}),
      available_models: health?.available_models ?? 0,
      providers: Object.fromEntries(rows.filter(([platform, row]) => row.available_models > 0 || broken.includes(platform)).map(([platform, row]) => [platform, { keys: row.keys, models: row.available_models, ...(row.key_optional ? { needs_no_key: true } : {}) }])),
      ...(broken.length ? { rejected_keys: broken } : {}),
      next_step: broken.length
        ? `The provider rejected the key for: ${broken.join(', ')}. Ask the user to replace it with add_provider_key.`
        : own.length === 0
          ? `The user has not added a provider key yet. ${usable.length ? 'A few shared models already answer, but the better ones need a key. ' : ''}Call suggest_providers and help them add the first one.`
          : own.length < GOOD_KEY_COUNT
            ? `The user has keys for ${own.length} provider${own.length === 1 ? '' : 's'}. Call test_router if that is not done yet. Then offer to add more with suggest_providers: with ${GOOD_KEY_COUNT} or more, requests keep going when one provider reaches its limit.`
            : 'Setup is complete. Call test_router if that is not done yet. ask_freellmapi sends work to the free models. connect_agent can make them the main model of a coding agent, only if the user asks.',
    };
  }

  async function installRouter(args: Record<string, unknown>): Promise<unknown> {
    const running = await findRouter();
    // Running the Docker installer again is also how a Docker install updates.
    const installed = args.method === 'docker' ? system.dockerInstall() : undefined;
    if (running && running !== `http://127.0.0.1:${installed?.port}`) {
      return { already_running: running, next_step: 'FreeLLMAPI is already running. Call setup_status.' };
    }
    if (job?.state === 'running') return { install: { state: 'running', log: job.log }, next_step: 'The installer is already running. Call setup_status.' };

    const windows = system.platform === 'win32';
    if (args.method === 'desktop') {
      if (system.platform !== 'win32' && system.platform !== 'darwin' && system.platform !== 'linux') throw new Error('There is no desktop app for this system. Use method "docker".');
      const url = windows ? MS_STORE_URL : RELEASES_URL;
      if (args.confirm !== true) {
        return { will_do: `Open ${url} in the browser. The user downloads and installs the app.`, next_step: 'Ask the user, then call again with confirm: true.' };
      }
      const opened = await system.openUrl(url);
      return {
        opened_in_browser: opened,
        url,
        next_step: `${opened ? 'The download page is open.' : `Ask the user to open ${url}.`} ${system.platform === 'darwin' ? 'On a Mac with an M-series chip the file is macos-arm64.dmg; on an Intel Mac, macos-x64.dmg. ' : ''}Ask the user to install and start the app, then call setup_status.`,
      };
    }

    const engine = await system.containerEngine();
    if (args.method !== 'docker') {
      const recommended = engine === 'docker' || engine === 'podman' ? 'docker' : 'desktop';
      return {
        container_engine: engine,
        options: {
          desktop: 'An app with a tray icon. Needs no Docker and no account. The user downloads and installs it.',
          docker: 'Runs in the background as a container, also on a server. This tool can install it. Needs Docker or Podman running.',
        },
        recommended,
        next_step: `Ask the user which they prefer (suggest "${recommended}"), then call install_router with that method.`,
      };
    }
    if (engine === 'missing') throw new Error('Docker is not installed. Use method "desktop", or ask the user to install Docker (https://docs.docker.com/get-docker/) first.');
    if (engine === 'not_running') throw new Error('Docker is installed but not running. Ask the user to start it, or use method "desktop".');

    const port = installed ? installed.port : typeof args.port === 'number' && Number.isInteger(args.port) && args.port >= 1024 && args.port <= 65535 ? args.port : 3001;
    if (!running && await system.portInUse(port)) throw new Error(`Another program uses port ${port}. Call again with a different port, for example ${port + 1}.`);
    if (args.confirm !== true) {
      return {
        will_do: installed ? [
          `Download the installer from ${INSTALLER_URL} and run it.`,
          `It updates the existing Docker install on port ${port} to the newest version. Settings, keys and history stay. Requests fail for a few seconds while it restarts.`,
        ] : [
          `Download the installer from ${INSTALLER_URL} and run it.`,
          'It creates the folder freellmapi in the home folder, with a settings file and a new encryption key.',
          `It downloads the image ghcr.io/tashfeenahmed/freellmapi and starts it on http://127.0.0.1:${port}, reachable only from this computer.`,
        ],
        next_step: 'Tell the user what will happen. If they agree, call again with confirm: true and the same port.',
      };
    }
    job = await system.startInstaller(port, installed?.hostBind ?? '127.0.0.1');
    return { install: { state: job.state }, next_step: 'The installer is running; the download can take a few minutes. Call setup_status, which waits for it.' };
  }

  async function linkRouter(): Promise<unknown> {
    const root = await requireRouter();
    const byHand = `The user can link by hand instead, in their own terminal: npx freellmapi mcp-login --url ${root}   It asks for the unified API key (dashboard, Keys, API key tab) without showing it. Do not ask for the key in the chat.`;
    const request = await startLink(root, clientName(), fetchImpl);
    if (!request) {
      return { linked: false, problem: 'This router is an older version that cannot approve links.', next_step: `Suggest an update: with Docker, call install_router with method "docker"; the desktop app updates from its tray menu. ${byHand}` };
    }
    link = { root, request };
    const newAccount = await needsAccount(root, fetchImpl).catch(() => false);
    const url = `${browserRoot(root)}/connect?request=${encodeURIComponent(request.id)}`;
    const opened = await system.openUrl(url);
    return {
      code: request.code,
      approve_url: url,
      opened_in_browser: opened,
      expires_in_minutes: Math.round(request.expiresInSec / 60),
      next_step: [
        opened ? 'A dashboard page is open in the browser.' : `Ask the user to open ${url}.`,
        newAccount ? 'It first asks them to create the dashboard account: they choose an email and password there, not here.' : '',
        `Tell them now: check that the page shows the code ${request.code}, then click Approve. After telling them, call setup_status, which waits for the answer.`,
      ].filter(Boolean).join(' '),
    };
  }

  async function suggestProviders(): Promise<unknown> {
    const configured = await router('provider_health') as Record<string, { keys: Record<string, number> }>;
    return {
      providers: SUGGESTED_PROVIDERS.map(provider => ({
        ...provider,
        has_key: Object.keys(configured[provider.platform]?.keys ?? {}).length > 0,
      })),
      others: `${browserRoot(await requireRouter())}/keys lists every provider.`,
      next_step: 'Suggest the first one or two without a key and say what each needs. The user signs up themselves. For each, call add_provider_key, wait until they say it is saved, then test_router with that provider.',
    };
  }

  async function addProviderKey(args: Record<string, unknown>): Promise<unknown> {
    const platform = text(args.platform)?.toLowerCase();
    if (!platform || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(platform)) throw new Error('platform must be a provider id such as "google" or "groq".');
    const root = await requireRouter();
    const url = `${browserRoot(root)}/keys?add=${encodeURIComponent(platform)}`;
    const known = SUGGESTED_PROVIDERS.find(provider => provider.platform === platform);
    const opened = await system.openUrl(url);
    return {
      opened_in_browser: opened,
      keys_page: url,
      ...(known ? { get_the_key_at: known.url, note: known.note } : {}),
      next_step: `${opened ? 'The dashboard is open at its Add key form.' : `Ask the user to open ${url}.`} Ask them to create a key${known ? ` at ${known.url}` : ''}, paste it into that form and save. They must not paste it into this chat. When they say it is saved, call test_router with provider "${platform}".`,
    };
  }

  async function testRouter(args: Record<string, unknown>): Promise<unknown> {
    const provider = text(args.provider)?.toLowerCase();
    let model = 'auto';
    if (provider) {
      const { models } = await router('list_models') as { models: Array<{ id: string; platforms: string[]; supports_tools: boolean }> };
      const own = models.filter(entry => entry.platforms.includes(provider));
      if (!own.length) {
        const health = await router('provider_health') as Record<string, { keys: Record<string, number> }>;
        const keys = health[provider]?.keys;
        return {
          ok: false,
          problem: keys ? `A key for ${provider} is saved (${Object.entries(keys).map(([state, n]) => `${n} ${state}`).join(', ')}), but none of its chat models can be used now.` : `No key for ${provider} is saved.`,
          next_step: keys ? 'Ask the user to check that key on the Keys page.' : `Call add_provider_key with platform "${provider}".`,
        };
      }
      // A model only this provider serves cannot be answered by another one.
      const rank = (entry: typeof own[number]) => (entry.platforms.length === 1 ? 0 : 2) + (entry.supports_tools ? 0 : 1);
      model = own.sort((a, b) => rank(a) - rank(b))[0].id;
    }
    let reply: any;
    try {
      reply = await router('ask_freellmapi', { prompt: 'Reply with one short sentence that says you are ready.', model, timeout_ms: 45_000 }, 50_000);
    } catch (error) {
      if (error instanceof GatewayError && error.reason !== 'failed') throw error;
      return {
        ok: false, model, problem: error instanceof Error ? error.message : String(error),
        next_step: provider ? `Ask the user to check the ${provider} key on the Keys page, or try another provider.` : 'Call setup_status to see the provider keys.',
      };
    }
    const answeredBy = String(reply.routed_via ?? '');
    const other = provider && answeredBy && !answeredBy.startsWith(`${provider}/`);
    const result: Record<string, unknown> = {
      ok: true, answer: reply.answer, model: reply.model, answered_by: answeredBy || null,
      ...(other ? { note: `Another provider answered, so the ${provider} key is not confirmed yet.` } : {}),
      next_step: 'Tell the user it works and which provider answered. Then call setup_status to see what is left.',
    };
    // Once ever, after something worked, and never to someone who has Premium.
    if (!loadState(home).premiumMentioned) {
      const health = await router('healthcheck').catch(() => undefined);
      if (health?.catalog?.tier === 'monthly') {
        result.about_premium = await premiumFacts();
        result.next_step = 'Tell the user it works and which provider answered. In the same message, tell them once, in one or two sentences, about the optional Premium: use about_premium and include the link. Do not bring it up again unless they ask. Then call setup_status to see what is left.';
        updateState(state => { state.premiumMentioned = true; }, home);
      }
    }
    return result;
  }

  async function connectAgent(args: Record<string, unknown>): Promise<unknown> {
    const id = text(args.agent)?.toLowerCase();
    const agent = agents.find(entry => entry.id === id);
    if (!agent) {
      return { agents: Object.fromEntries(agents.map(entry => [entry.id, entry.name])), next_step: 'Ask the user which agent, then call connect_agent with its id.' };
    }
    const { root, apiKey } = await requireLinked();
    const profile = text(args.profile) ?? 'default';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile) || profile.includes('..')) throw new Error('profile must use only letters, numbers, dots, underscores, or hyphens.');
    const confirmed = args.confirm === true;
    const warnings: string[] = [];
    const { files, notes } = await deps.applySetup(
      agent.command, { url: root, profile, model: text(args.model), dryRun: !confirmed }, apiKey, message => warnings.push(message.trim()),
    );
    // Notes for agents set up by hand print the key; file contents can hold the
    // user's other secrets. Neither belongs in a conversation.
    const clean = (value: string) => value.split(apiKey).join('<unified API key: copy it from the dashboard, Keys, API key tab>');
    const changed = files.filter(file => file.changed);
    return {
      agent: agent.name,
      ...(files.length ? {
        [confirmed ? 'changed_files' : 'would_change']: changed.map(file => ({ path: file.path, ...(file.backupPath ? { backup: file.backupPath } : {}), ...(!file.previous && !confirmed ? { new_file: true } : {}) })),
      } : {}),
      ...(warnings.length ? { warnings: warnings.map(clean) } : {}),
      notes: notes.map(clean),
      next_step: !files.length
        ? `${agent.name} is set up by hand. Go through the notes with the user.`
        : !changed.length
          ? `${agent.name} already uses this router.`
          : confirmed
            ? `Done. New ${agent.name} sessions use FreeLLMAPI. The backups restore the old settings.`
            : `This makes FreeLLMAPI the main model source of ${agent.name}, so free models answer instead of its current ones. Existing settings are kept and backed up. Tell the user, and call again with confirm: true only if they agree.`,
    };
  }

  async function askModel(args: Record<string, unknown>): Promise<unknown> {
    try {
      const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : 300_000;
      return await router('ask_freellmapi', args, timeout + 10_000);
    } catch (error) {
      if (error instanceof GatewayError && text(args.model) && /model/i.test(error.message) && /unknown|not found|no such|does not exist|isn't|not (?:a |in )/i.test(error.message)) {
        throw new Error(`${error.message}\nUse list_models to see what this router has. If the model is very new, premium_info explains when new models arrive.`);
      }
      throw error;
    }
  }

  async function listModels(args: Record<string, unknown>): Promise<unknown> {
    const search = text(args.search)?.toLowerCase();
    const provider = text(args.provider)?.toLowerCase();
    const limit = typeof args.limit === 'number' && args.limit >= 1 ? Math.floor(args.limit) : 50;
    const data = await router('list_models', { available_only: args.available_only !== false }) as {
      models: Array<{ id: string; name: string; context_window: number | null; available: boolean; platforms: string[]; supports_tools: boolean }>;
    };
    const matches = data.models.filter(model =>
      (!provider || model.platforms.includes(provider))
      && (!search || `${model.id} ${model.name}`.toLowerCase().includes(search)));
    return {
      total: matches.length,
      models: matches.slice(0, limit).map(({ id, name, context_window, available, platforms, supports_tools }) => ({ id, name, context_window, available, providers: platforms, supports_tools })),
      ...(matches.length > limit ? { note: `Showing ${limit} of ${matches.length}. Use search or provider to narrow it down.` } : {}),
      ...(matches.length === 0 && search ? { note: 'No match. With available_only: false, models without a provider key are included. If the model is very new, premium_info explains when new models arrive.' } : {}),
    };
  }

  const none = { type: 'object', additionalProperties: false, properties: {} } as const;
  const confirm = { type: 'boolean', description: 'true only after the user agreed to what the call without it described.' };

  return {
    setup_status: {
      title: 'Check FreeLLMAPI setup',
      description: 'Start here, and call it after each step. Shows whether the FreeLLMAPI router runs, whether this agent is linked, which providers have keys, and the next step. Waits up to 40 seconds for a pending approval or installation.',
      inputSchema: none,
      annotations: READ_ONLY,
      run: status,
    },
    install_router: {
      title: 'Install FreeLLMAPI',
      description: 'Install the FreeLLMAPI router on this computer. Without a method it checks the computer and recommends one. Without confirm it only says what it would do. Method "docker" on an existing Docker install updates it.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          method: { type: 'string', enum: ['desktop', 'docker'] },
          port: { type: 'integer', minimum: 1024, maximum: 65535, description: 'Docker only. Default 3001.' },
          confirm,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      run: installRouter,
    },
    link_router: {
      title: 'Link this agent to FreeLLMAPI',
      description: 'Connect this agent to the running router. Opens a dashboard page where the user compares a code and approves. The key goes straight to this MCP server and never appears in the conversation.',
      inputSchema: none,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: linkRouter,
    },
    suggest_providers: {
      title: 'Suggest free providers',
      description: 'Good free providers to start with, where to get each key, what the sign-up needs, and which ones already have a key.',
      inputSchema: none,
      annotations: READ_ONLY,
      run: suggestProviders,
    },
    add_provider_key: {
      title: 'Add a provider key',
      description: 'Open the dashboard form where the user pastes a key for one provider. Never ask for or accept a provider key in the conversation; this tool has no field for it.',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['platform'],
        properties: { platform: { type: 'string', description: 'Provider id, for example "google", "groq" or "openrouter".' } },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: addProviderKey,
    },
    test_router: {
      title: 'Test FreeLLMAPI',
      description: 'Send one short request through the router and report which provider answered. With provider, tests that provider\'s key. Uses one free request.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { provider: { type: 'string', description: 'Provider id to test. Omit to let the router choose.' } },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      run: testRouter,
    },
    connect_agent: {
      title: 'Use FreeLLMAPI as an agent\'s main model',
      description: 'Change a coding agent\'s settings so that FreeLLMAPI\'s free models answer in it instead of its current ones. Not needed for ask_freellmapi. Use only when the user asks for it. Without confirm it only lists the files it would change. Backs up every file. Omit agent to list the supported ones.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          agent: { type: 'string', enum: agents.map(agent => agent.id) },
          model: { type: 'string', description: 'Pin one model. Omit for auto, which lets the router choose.' },
          profile: { type: 'string', description: 'Write a separate named profile instead of the default one.' },
          confirm,
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      run: connectAgent,
    },
    premium_info: {
      title: 'About FreeLLMAPI Premium',
      description: 'What Premium adds, how far the free catalog is behind today, the price and the link. Use when the user asks about Premium, newer models, or a model that list_models does not have.',
      inputSchema: none,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      run: async () => {
        const root = await findRouter();
        const health = root && keyFor(root) ? await router('healthcheck').catch(() => undefined) : undefined;
        const premium = health?.catalog?.tier === 'live';
        return {
          ...(premium ? { this_router_has_premium: true } : {}),
          ...await premiumFacts(),
          ...(premium ? {} : { after_buying: `The user enters the license key on the dashboard's Premium page${root ? `: ${browserRoot(root)}/premium` : ''}. They pay and enter the key themselves.` }),
          note: 'The names of models that are only in the live catalog are not public. Do not promise that a certain model is in it.',
        };
      },
    },
    ask_freellmapi: {
      title: 'Ask a free model',
      description: 'Send a task to a model through FreeLLMAPI and return its answer. Use when the user wants a free or different model to do something, or a second opinion. For a named model, use only the exact id returned by list_models. The model sees only the prompt you send, not this conversation or any files.',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['prompt'],
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 400_000, description: 'The complete task, with everything the model needs to know.' },
          system: { type: 'string', minLength: 1, maxLength: 50_000 },
          model: { type: 'string', minLength: 1, maxLength: 256, description: 'Model id from list_models. Omit to let the router choose.' },
          temperature: { type: 'number', minimum: 0, maximum: 2 },
          max_tokens: { type: 'integer', minimum: 1, maximum: 32_768 },
          reasoning_effort: { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high'], description: 'Reasoning effort, for models that support it. Omit for the provider default.' },
          timeout_ms: { type: 'integer', minimum: 1_000, maximum: 300_000 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      run: askModel,
    },
    list_models: {
      title: 'List free models',
      description: 'Current model ids in this router catalog, with context window, providers and tool support. Search a model name (for example Nemotron, GPT or Luna) and optionally filter by provider; use an exact returned id with ask_freellmapi. Do not infer model ids or provider support from a name.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          search: { type: 'string', description: 'Part of a model name or id.' },
          provider: { type: 'string', description: 'Provider id.' },
          available_only: { type: 'boolean', default: true, description: 'false also lists models that need a key first.' },
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        },
      },
      annotations: READ_ONLY,
      run: listModels,
    },
    quota_outlook: {
      title: 'Forecast free quota',
      description: 'How much of the free limits is left and which providers may run out soon. Useful before a long task.',
      inputSchema: none,
      annotations: READ_ONLY,
      run: () => router('quota_outlook'),
    },
    usage_summary: {
      title: 'Summarize usage',
      description: 'Requests, tokens, success rate and top models for a recent period.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { range: { type: 'string', enum: ['24h', '7d', '30d'], default: '24h' } } },
      annotations: READ_ONLY,
      run: args => router('usage_summary', args),
    },
  };
}

export const INSTRUCTIONS = `FreeLLMAPI is a router that runs on the user's computer and pools inference from many LLM providers behind one key. This server sets it up and then sends work to it.

To set it up, call setup_status and follow its next_step, one step at a time, until it says setup is complete. Explain each step to the user in a sentence before you do it. The user does the sign-ups, passwords and payments.

Never ask for an API key, password or license key in the conversation. Keys go into the dashboard, which these tools open.

For a named model or provider, search list_models and use only an exact model id it returns. If there is no match, say so; do not guess an alias or promise that a model is currently available. Omit the model to let the router choose. A ChatGPT subscription does not grant free OpenAI API usage; do not claim otherwise.

Once linked, ask_freellmapi sends a task to FreeLLMAPI. It does not change which model you are or replace the model configured in Claude Desktop. Docs: ${DOCS_URL}`;
