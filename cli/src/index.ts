#!/usr/bin/env node
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import spawn from 'cross-spawn';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { applyGeneratedFiles, printDryRunDiff, type ApplyResult } from './config-files.js';
import { detectChatGptClient } from './detect.js';
import { getTool, tools } from './tools.js';
import { credentialSyncNote, nodeSqliteOpener, opencodeDbPath, syncOpencodeCredential } from './opencode-credential.js';
import { codexHomeDir, undoCodexSetup } from './undo-codex.js';
import { parseContextWindow, resolveLaunchModel, type ResolvedModel } from './models.js';
import { DOCTOR_TOOLS, diagnose, exitCodeFor, formatReport, type ToolReport } from './doctor.js';
import { gatewayRoot, keysHelp, runKeys, type KeyCommandOptions } from './keys.js';
import { saveGatewayKey } from './mcp/state.js';
import { runStatus, statusHelp } from './status.js';
import { modelsHelp, runModels } from './dashboard-models.js';
import { runSettings, settingsHelp } from './dashboard-settings.js';
import { runTestSample, testSampleHelp } from './test-sample.js';
import { analyticsHelp, runRequests, runUsage } from './analytics.js';
import type { CatalogModel, ContextWindowChoice, GenerateContext, ToolDefinition } from './types.js';

interface CliOptions extends KeyCommandOptions {
  /** `setup-codex --undo`. */
  undo?: boolean;
  apiKey?: string;
  profile: string;
  model?: string;
  contextWindow?: ContextWindowChoice;
  json: boolean;
  range?: string;
  top?: string;
  limit?: string;
  requestStatus?: string;
  kind?: string;
  platform?: string;
  enabledFilter?: boolean;
  all?: boolean;
  count?: string;
  pace?: string;
  seed?: string;
  /** First option this CLI does not own. The launch commands forward it to
   *  the agent with the other extra arguments; every other command rejects it. */
  unknownOption?: string;
}

/** Commands that start an agent and forward extra arguments to it (#2180). */
const LAUNCH_COMMANDS = new Set(['launch', 'launch-codex']);

/** The arguments this CLI reads itself: everything before a bare `--`. */
function ownArgs(argv: string[]): string[] {
  const end = argv.indexOf('--');
  return end < 0 ? argv : argv.slice(0, end);
}

// Commands that authenticate with the dashboard session token.
const DASHBOARD_COMMANDS = ['keys', 'models', 'settings', 'test-sample', 'status', 'usage', 'requests'];
const REPORT_FLAGS = ['--range', '--top', '--limit', '--status'];
const MODEL_FLAGS = ['--kind', '--enabled', '--disabled'];
const SAMPLE_FLAGS = ['--all', '-n', '--pace', '--seed'];

function rootUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function validateProfile(profile: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)
    || profile === '.'
    || profile === '..'
  ) {
    throw new Error(
      '--profile must use only letters, numbers, dots, underscores, or hyphens',
    );
  }
  return profile;
}

function parseTimeout(value: string): number {
  const ms = Number(value);
  // Rejected rather than clamped: a typo'd `--timeout 5s` parsing to NaN and
  // silently becoming the default is the kind of quiet no-op this command is
  // supposed to be immune to.
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`--timeout must be a positive number of milliseconds, got '${value}'`);
  }
  return ms;
}

export function parseArgs(argv: string[]): { command?: string; options: CliOptions } {
  const options: CliOptions = {
    url: process.env.FREELLMAPI_URL || 'http://localhost:3001',
    apiKey: process.env.FREELLMAPI_API_KEY,
    token: process.env.FREELLMAPI_DASHBOARD_TOKEN,
    profile: 'default',
    dryRun: false,
    json: false,
    args: [],
  };
  let command: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      // Everything after a bare `--` is an argument, never one of our options,
      // so `launch -- --model x` hands `--model x` to the agent.
      options.args.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-') && !command) {
      command = arg;
      continue;
    }
    if (!arg.startsWith('-')) {
      // Collected rather than rejected here so the parser stays generic; the
      // dispatcher rejects extras for commands that take none, which keeps
      // `setup-claude typo` an error instead of a silently ignored word.
      // The launch commands forward them to the agent.
      options.args.push(arg);
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    // The report flags belong to the dashboard reports; for the launch commands
    // they stay unknown options and reach the agent (`codex exec --json`).
    if (arg === '--json' && !LAUNCH_COMMANDS.has(command ?? '')) {
      options.json = true;
      continue;
    }
    if (arg === '--all' && !LAUNCH_COMMANDS.has(command ?? '')) {
      options.all = true;
      continue;
    }
    // Like the report flags, these stay with the launched agent.
    if ((arg === '--enabled' || arg === '--disabled') && !LAUNCH_COMMANDS.has(command ?? '')) {
      const wanted = arg === '--enabled';
      if (options.enabledFilter !== undefined && options.enabledFilter !== wanted) {
        throw new Error('--enabled and --disabled cannot be combined');
      }
      options.enabledFilter = wanted;
      continue;
    }
    // Only setup-codex has one; elsewhere it stays an unknown option, which the
    // launch commands forward to the agent.
    if (arg === '--undo' && command === 'setup-codex') {
      options.undo = true;
      continue;
    }
    const equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const inline = equals < 0 ? undefined : arg.slice(equals + 1);
    const value = inline ?? argv[index + 1];
    if (
      flag === '--url' || flag === '--api-key' || flag === '--profile'
      || flag === '--model' || flag === '--timeout' || flag === '--context-window'
      || flag === '--token' || flag === '--key' || flag === '--id'
      || (!LAUNCH_COMMANDS.has(command ?? '')
        && (flag === '--kind' || flag === '--platform'
          || flag === '-n' || flag === '--pace' || flag === '--seed'
          || flag === '--range' || flag === '--top' || flag === '--limit' || flag === '--status'))
    ) {
      if (inline === undefined) index += 1;
      if (!value || (inline === undefined && value.startsWith('-'))) {
        throw new Error(`${flag} requires a value`);
      }
      if (flag === '--url') options.url = value;
      else if (flag === '--api-key') options.apiKey = value;
      else if (flag === '--profile') options.profile = validateProfile(value);
      else if (flag === '--timeout') options.timeoutMs = parseTimeout(value);
      else if (flag === '--context-window') options.contextWindow = parseContextWindow(value);
      else if (flag === '--token') options.token = value;
      else if (flag === '--key') options.key = value;
      else if (flag === '--kind') options.kind = value;
      else if (flag === '--platform') options.platform = value;
      else if (flag === '-n') options.count = value;
      else if (flag === '--pace') options.pace = value;
      else if (flag === '--seed') options.seed = value;
      else if (flag === '--range') options.range = value;
      else if (flag === '--top') options.top = value;
      else if (flag === '--limit') options.limit = value;
      else if (flag === '--status') options.requestStatus = value;
      else if (flag === '--id') {
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
          throw new Error('--id must be a positive integer');
        }
        options.keyId = Number(value);
      }
      else options.model = value;
      continue;
    }
    if (arg !== '--help' && arg !== '-h') {
      // Kept in order with the positionals so the launch commands can forward
      // `--sandbox workspace-write` as written; main() rejects it elsewhere.
      options.unknownOption ??= arg;
      options.args.push(arg);
    }
  }
  return { command, options };
}

async function readStdin(): Promise<string> {
  // A stdin that is not a TTY but never sends anything (an inherited pipe, or
  // Git Bash/mintty on Windows, where the console is a pipe) would wait here
  // with no output. Say what is happening once input is late; piped keys
  // arrive well before this fires.
  const hint = setTimeout(() => {
    process.stderr.write(
      'Waiting for the provider key on stdin (input is not hidden). End it with Ctrl+D (Ctrl+Z, Enter on Windows), '
      + 'or pass --key / FREELLMAPI_PROVIDER_KEY instead.\n',
    );
  }, 1000);
  hint.unref?.();
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  } finally {
    clearTimeout(hint);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  // A key is one line. Several lines means something else was piped in (an
  // .env file, say); refuse rather than store it as the key.
  if (/[\r\n]/.test(text)) throw new Error('stdin had more than one line; pipe only the provider key');
  return text;
}

// A provider key may come from FREELLMAPI_PROVIDER_KEY or piped stdin, so scripts
// never put it in argv.
async function promptForKey(provider = false): Promise<string> {
  if (provider) {
    const supplied = process.env.FREELLMAPI_PROVIDER_KEY?.trim() || (process.stdin.isTTY ? '' : await readStdin());
    if (supplied) return supplied;
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      provider
        ? 'No provider key supplied. Pass --key, set FREELLMAPI_PROVIDER_KEY, pipe it on stdin, or use an interactive terminal for hidden input.'
        : 'No API key supplied. Pass --api-key or set FREELLMAPI_API_KEY.',
    );
  }
  // Imported lazily, not statically: `node:readline/promises` only exists on
  // Node >=17.4, and a static import of it crashes the whole CLI at load time
  // on older runtimes (#1283) — `npx freellmapi --help` died with
  // ERR_UNKNOWN_BUILTIN_MODULE before main() or the engines check could say
  // anything useful. Deferring it means only the interactive key prompt needs
  // a modern Node; every other command degrades to the readable error below.
  const readline = (await import('node:readline/promises')).default;
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stderr.write(chunk);
      callback();
    },
  });
  const rl = readline.createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const controller = new AbortController();
  const cancel = (): void => { controller.abort(); };
  rl.on('SIGINT', cancel);
  rl.on('close', cancel);
  try {
    const answer = rl.question(provider ? 'Provider API key: ' : 'FreeLLMAPI unified API key: ', {
      signal: controller.signal,
    });
    muted = true;
    const value = (await answer).trim();
    muted = false;
    process.stderr.write('\n');
    if (!value) throw new Error('An API key is required');
    return value;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('Key entry cancelled');
    throw error;
  } finally {
    muted = false;
    rl.off('SIGINT', cancel);
    rl.off('close', cancel);
    rl.close();
  }
}

async function catalog(url: string, apiKey: string, availableOnly = true): Promise<CatalogModel[]> {
  let response: Response;
  try {
    response = await fetch(`${rootUrl(url)}/v1/models${availableOnly ? '?available=true' : ''}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : undefined;
    const reason = cause ?? (error instanceof Error ? error.message : String(error));
    throw new Error(
      `Could not reach the FreeLLMAPI gateway at ${rootUrl(url)} (${reason}). `
      + 'Check that the server is running, or point the CLI at it with --url or FREELLMAPI_URL.',
    );
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new Error(`Catalog request failed (HTTP ${response.status}): ${detail}`);
  }
  const body = await response.json() as { data?: CatalogModel[] };
  const models = body.data ?? [];
  if (!models.length) throw new Error('The live catalog returned no models');
  return models;
}

export interface Catalogs {
  available: CatalogModel[];
  full: CatalogModel[];
  /** Why the unfiltered fetch failed. Set means `full` is really the FILTERED
   *  roster, so "unknown model" and "out of quota" can no longer be told
   *  apart — the exact ambiguity this pair of fetches exists to remove. */
  degradedReason?: string;
}

/**
 * The available-only roster plus the unfiltered one.
 *
 * Only the unfiltered roster can distinguish "no such model" from "that model
 * exists but is out of quota right now", and reporting the second as the first
 * turns a rate limit into a spurious typo error. The unfiltered fetch is
 * best-effort: an older gateway that ignores the parameter, or any failure,
 * degrades to the filtered roster rather than blocking a launch — but it
 * RECORDS that it degraded, so the degradation can be reported instead of
 * silently reinstating the ambiguity.
 */
export async function catalogs(url: string, apiKey: string): Promise<Catalogs> {
  const available = await catalog(url, apiKey);
  try {
    return { available, full: await catalog(url, apiKey, false) };
  } catch (error) {
    return {
      available,
      full: available,
      degradedReason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Resolve a pinned `--model` ONCE, and say out loud anything that makes the
 * verdict less than certain.
 *
 * One resolution feeding both the id that gets pinned and the warning the user
 * reads, so the two can never disagree. Returns undefined when nothing was
 * pinned — the launcher then picks from the filtered roster, where there is no
 * ambiguity to lose and so nothing to warn about.
 */
export function resolvePinnedModel(
  requested: string | undefined,
  rosters: Catalogs,
  warn: (message: string) => void = message => process.stderr.write(message),
): ResolvedModel | undefined {
  if (!requested) return undefined;

  // Reported, never silent: degrading to the filtered roster is exactly the
  // state in which an out-of-quota model gets called a typo, so the user has
  // to be told which roster the verdict below came from.
  if (rosters.degradedReason) {
    warn(
      `freellmapi: could not fetch the unfiltered model catalog (${rosters.degradedReason}). `
      + `Checking '${requested}' against the available-only roster instead — a model that `
      + 'exists but is out of quota may be reported as unknown.\n',
    );
  }

  const resolved = resolveLaunchModel(requested, rosters.available, rosters.full);
  // A pinned model that is registered but not servable right now is a launch we
  // should still make — the router may recover it mid-session — but never one
  // we should make silently.
  if (resolved.unavailable) {
    warn(
      `freellmapi: '${resolved.id}' is registered but not currently available `
      + '(out of quota, cooling down, or its key is disabled). Launching anyway.\n',
    );
  }
  return resolved;
}

function help(): string {
  return [
    'FreeLLMAPI coding-agent setup and provider key management',
    '',
    'Usage:',
    '  freellmapi <command> [--url URL] [--api-key KEY] [--profile NAME] [--model ID] [--dry-run]',
    '',
    'Commands:',
    ...tools.map(tool => `  ${tool.command.padEnd(17)} ${tool.name}`),
    '  doctor [tool…]    Check whether a tool\'s requests actually reach this gateway',
    '                    (--timeout MS raises the probe wait on a slow link)',
    '  launch            Run Claude Code with credentials injected into the child environment',
    '                    (setup-claude and launch take --context-window max|TOKENS)',
    '  launch-codex      Run Codex CLI with provider overrides and injected credentials',
    '                    (both launch commands pass other arguments to the agent;',
    '                    put them after -- to pass a flag this CLI also uses, e.g. --model)',
    '  list              List supported coding agents',
    '  mcp               Run the setup MCP server: your agent installs, links and tests FreeLLMAPI',
    '  mcp-login         Save the unified API key for the MCP server (remote or older routers)',
    '  keys              Add, list, remove, test, enable, or disable provider keys (keys --help)',
    '  models            List models of any kind, enable or disable them (models --help)',
    '  settings          Read or change router settings (settings --help)',
    '  test-sample       Live-test a random sample of enabled chat models (test-sample --help)',
    '  status            Gateway reachability, version, keys per platform, enabled models per kind',
    '  usage             Request totals and per-provider split (--range, --top, --json)',
    '  requests          Recent request log (--range, --status, --limit, --json)',
    '',
    'Environment:',
    '  FREELLMAPI_URL, FREELLMAPI_API_KEY, FREELLMAPI_DASHBOARD_TOKEN (keys, models, settings, test-sample, status, usage, requests)',
  ].join('\n');
}

export interface SetupResult {
  tool: ToolDefinition;
  files: ApplyResult[];
  notes: string[];
}

/** Everything `setup-*` does except printing, so the MCP server (whose stdout
 *  is the protocol) can run it too. */
export async function applySetup(
  command: string,
  options: Pick<CliOptions, 'url' | 'profile' | 'model' | 'dryRun' | 'contextWindow'>,
  apiKey: string,
  warn?: (message: string) => void,
): Promise<SetupResult> {
  const tool = getTool(command.replace(/^setup-/, ''));
  if (!tool) throw new Error(`Unknown setup command '${command}'`);
  const rosters = await catalogs(options.url, apiKey);
  // --model was parsed but never reached the generators, so `setup-x --model y`
  // silently wrote whatever primaryModel() preferred. Validate it against the
  // unfiltered catalog (so an out-of-quota model is not reported as a typo)
  // and thread it through.
  const requestedModelId = resolvePinnedModel(options.model, rosters, warn)?.id;
  const context: GenerateContext = {
    url: rootUrl(options.url),
    apiKey,
    profile: options.profile,
    models: rosters.available,
    homeDir: os.homedir(),
    cwd: process.cwd(),
    requestedModelId,
    requestedModel: rosters.full.find(model => model.id === requestedModelId) ?? (requestedModelId
      // `auto:fast` is served but not listed; `auto` has the window that fits it.
      ? { ...rosters.full.find(model => model.id === 'auto'), id: requestedModelId }
      : undefined),
    contextWindow: options.contextWindow,
    detectedClient: detectChatGptClient(),
    codexHome: process.env.CODEX_HOME || undefined,
  };
  const generation = tool.generate(context);
  if (generation.files.length === 0) return { tool, files: [], notes: generation.notes };

  const files = applyGeneratedFiles(generation.files, options.dryRun);
  const notes = [...generation.notes];
  if (tool.id === 'opencode' && !options.dryRun) {
    // A named profile is its own provider id; its run must not rewrite the
    // default provider's stored key.
    const providerId = options.profile === 'default'
      ? 'freellmapi'
      : `freellmapi-${options.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
    const note = credentialSyncNote(syncOpencodeCredential(
      opencodeDbPath(context.homeDir),
      apiKey,
      await nodeSqliteOpener(),
      providerId,
    ));
    if (note) notes.unshift(note);
  }
  return { tool, files, notes };
}

async function setup(command: string, options: CliOptions): Promise<void> {
  if (!getTool(command.replace(/^setup-/, ''))) throw new Error(`Unknown setup command '${command}'`);
  const apiKey = options.apiKey ?? await promptForKey();
  const { files, notes } = await applySetup(command, options, apiKey);
  if (files.length === 0) {
    for (const note of notes) process.stdout.write(`${note}\n`);
    return;
  }
  for (const result of files) {
    if (options.dryRun && result.changed) {
      process.stdout.write(`${printDryRunDiff(result)}\n`);
    } else if (result.changed) {
      process.stdout.write(`Updated ${result.path}\n`);
      if (result.backupPath) process.stdout.write(`Backup: ${result.backupPath}\n`);
    } else {
      process.stdout.write(`Unchanged ${result.path}\n`);
    }
  }
  for (const note of notes) process.stdout.write(`\n${note}\n`);
}

/** `setup-codex --undo`. Needs no gateway and no key: it must still work after
 *  FreeLLMAPI itself has been uninstalled. */
function undoCodex(options: CliOptions): number {
  const files = undoCodexSetup(codexHomeDir(os.homedir(), process.env.CODEX_HOME || undefined), options.dryRun);
  if (!files.some(file => file.changed)) {
    process.stdout.write('Codex does not use FreeLLMAPI. Nothing to undo.\n');
    return 0;
  }
  for (const result of files) {
    if (options.dryRun) {
      // The key file is not shown: its lines are the key.
      process.stdout.write(path.basename(result.path) === '.env' ? `Would update ${result.path}\n` : `${printDryRunDiff(result)}\n`);
      continue;
    }
    process.stdout.write(`Updated ${result.path}\n`);
    if (result.backupPath) process.stdout.write(`Backup: ${result.backupPath}\n`);
  }
  if (!options.dryRun) process.stdout.write('\nCodex no longer uses FreeLLMAPI. Restart Codex and the ChatGPT desktop app if they are open.\n');
  return 0;
}

/** Save the unified key for the MCP server, typed in the user's own terminal.
 *  The way in for routers on another computer or too old to approve a link. */
async function mcpLogin(options: CliOptions): Promise<number> {
  const root = gatewayRoot(options.url);
  const apiKey = options.apiKey ?? await promptForKey();
  await catalog(root, apiKey, false);
  const file = saveGatewayKey(root, apiKey);
  process.stdout.write(`Linked to ${root}. The key is saved in ${file}, readable only by you.\n`);
  return 0;
}

// Runs an interactive child with inherited stdio. SIGINT is ignored in the
// wrapper (the foreground child receives it from the terminal and decides
// what to do), SIGTERM is forwarded, and the child's exit code is returned.
function runChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const child = spawn(command, args, { stdio: 'inherit', env });
  const ignoreSigint = (): void => {};
  const forwardSigterm = (): void => { child.kill('SIGTERM'); };
  process.on('SIGINT', ignoreSigint);
  process.on('SIGTERM', forwardSigterm);
  const cleanup = (): void => {
    process.off('SIGINT', ignoreSigint);
    process.off('SIGTERM', forwardSigterm);
  };
  return new Promise<number>((resolve, reject) => {
    child.once('error', error => {
      cleanup();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      if (code !== null) resolve(code);
      else if (signal) resolve(128 + (os.constants.signals[signal] ?? 0));
      else resolve(1);
    });
  });
}

// `--profile` selects a CLAUDE_CONFIG_DIR generated by setup-claude and is
// never a model id; `--model` picks the model explicitly.
export function claudeLaunchEnv(
  options: CliOptions,
  apiKey: string,
  models: CatalogModel[],
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  fullCatalog: CatalogModel[] = models,
): NodeJS.ProcessEnv {
  const resolved = resolveLaunchModel(options.model, models, fullCatalog, options.contextWindow);
  const selected = resolved.id;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  // Never leak the user's real Anthropic credentials to the gateway.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  if (options.profile !== 'default') {
    const directory = path.join(homeDir, '.claude', 'profiles', options.profile);
    if (!fs.existsSync(directory)) {
      throw new Error(
        `Claude profile '${options.profile}' has no configuration directory at ${directory}. `
        + `Create it with: freellmapi setup-claude --profile ${options.profile}`,
      );
    }
    env.CLAUDE_CONFIG_DIR = directory;
  }
  Object.assign(env, {
    ANTHROPIC_BASE_URL: rootUrl(options.url),
    ANTHROPIC_AUTH_TOKEN: apiKey,
    ANTHROPIC_MODEL: selected,
    ANTHROPIC_DEFAULT_OPUS_MODEL: selected,
    ANTHROPIC_DEFAULT_SONNET_MODEL: selected,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: selected,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
  });
  // #2011: auto mode's server-side review cannot run behind this gateway (the
  // routed models are not Anthropic's). Anthropic documents
  // CLAUDE_CODE_AUTO_MODE_SERVER=0 for that case: Claude Code checks actions
  // with its own classifier requests through the gateway and does not show
  // the "isn't eligible" notice. An explicit value in the caller's shell wins.
  if (env.CLAUDE_CODE_AUTO_MODE_SERVER === undefined || env.CLAUDE_CODE_AUTO_MODE_SERVER === '') {
    env.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
  }
  // Only pin the compaction window when the catalog actually published one.
  // The old `?? 128_000` invented a number for every model with no stated
  // window, and a wrong window is worse than none: too high and Claude Code
  // compacts after the gateway has already rejected the request, too low and
  // it compacts a conversation that still fits. Absent, Claude Code applies
  // its own default.
  if (resolved.contextWindow !== undefined) {
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(resolved.contextWindow);
  } else {
    delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  }
  return env;
}

const CLAUDE_ROUTING_NOTE = 'Claude names in the model picker are routing labels. The gateway may select a different model. Check the request log or the response model to see which one answered.\n';

async function launchClaude(options: CliOptions): Promise<number> {
  const apiKey = options.apiKey ?? await promptForKey();
  const rosters = await catalogs(options.url, apiKey);
  // Resolved here for the warning; claudeLaunchEnv resolves again to build the
  // environment. Both are pure calls over the same two rosters, so they cannot
  // reach different verdicts — keeping claudeLaunchEnv a side-effect-free env
  // builder is worth more than eliding the second call.
  resolvePinnedModel(options.model, rosters);
  const env = claudeLaunchEnv(
    options, apiKey, rosters.available, process.env, os.homedir(), rosters.full,
  );
  process.stderr.write(CLAUDE_ROUTING_NOTE);
  return runChild('claude', options.args, env);
}

export function codexArgs(url: string, selected: string): string[] {
  return [
    '-c', 'model_provider="freellmapi"',
    '-c', `model=${JSON.stringify(selected)}`,
    '-c', 'model_providers.freellmapi.name="FreeLLMAPI"',
    '-c', `model_providers.freellmapi.base_url=${JSON.stringify(`${rootUrl(url)}/v1`)}`,
    '-c', 'model_providers.freellmapi.wire_api="responses"',
    '-c', 'model_providers.freellmapi.env_key="FREELLMAPI_API_KEY"',
    '-c', 'model_providers.freellmapi.requires_openai_auth=false',
  ];
}

async function launchCodex(options: CliOptions): Promise<number> {
  const apiKey = options.apiKey ?? await promptForKey();
  const rosters = await catalogs(options.url, apiKey);
  const selected = (
    resolvePinnedModel(options.model, rosters)
    ?? resolveLaunchModel(undefined, rosters.available, rosters.full)
  ).id;
  const env = { ...process.env, FREELLMAPI_API_KEY: apiKey };
  // The provider overrides first, then the user's arguments exactly as given.
  const args = [...codexArgs(options.url, selected), ...options.args];
  return runChild('codex', args, env);
}

async function runDoctor(options: CliOptions): Promise<number> {
  const requested = options.args.length ? options.args : DOCTOR_TOOLS;
  const reports: ToolReport[] = [];
  for (const tool of requested) {
    reports.push(await diagnose(tool, {
      expectedUrl: rootUrl(options.url),
      timeoutMs: options.timeoutMs,
    }));
  }
  for (const report of reports) process.stdout.write(`${formatReport(report)}\n`);
  // Nonzero when anything is not routed, so this is usable as a precondition
  // in a script rather than only readable by eye.
  return exitCodeFor(reports);
}

function commandHelp(command: string | undefined): string {
  if (command === 'keys') return keysHelp();
  if (command === 'models') return modelsHelp();
  if (command === 'settings') return settingsHelp();
  if (command === 'test-sample') return testSampleHelp();
  if (command === 'status') return statusHelp();
  if (command === 'usage' || command === 'requests') return analyticsHelp(command);
  return help();
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { command, options } = parseArgs(argv);
  const own = ownArgs(argv);
  if (!command || command === 'help' || own.includes('--help') || own.includes('-h')) {
    process.stdout.write(`${commandHelp(command)}\n`);
    return 0;
  }
  // Only the launch commands accept options this CLI does not know: they pass
  // them to the agent (#2180). Everywhere else a typo stays an error.
  const launching = LAUNCH_COMMANDS.has(command);
  for (const arg of own) {
    const flag = arg.split('=', 1)[0];
    if (command !== 'keys' && ['--key', '--id'].includes(flag)) {
      throw new Error(`${flag} is only supported by keys`);
    }
    // Only Claude Code's window is written from it; anywhere else it would be
    // a silent no-op.
    if (flag === '--context-window' && command !== 'setup-claude' && command !== 'launch') {
      throw new Error('--context-window is only supported by setup-claude and launch');
    }
    if (!DASHBOARD_COMMANDS.includes(command) && flag === '--token') {
      throw new Error('--token is only supported by keys, models, settings, test-sample, status, usage, and requests');
    }
    if (flag === '--json' && !launching && !['models', 'status', 'usage', 'requests'].includes(command)) {
      throw new Error('--json is only supported by models, status, usage, and requests');
    }
    if (!['status', 'usage', 'requests'].includes(command) && !launching && REPORT_FLAGS.includes(flag)) {
      throw new Error(`${flag} is only supported by status, usage, and requests`);
    }
    if (command !== 'models' && !launching && MODEL_FLAGS.includes(flag)) throw new Error(`${flag} is only supported by models`);
    if (command !== 'models' && !launching && command !== 'test-sample' && flag === '--platform') {
      throw new Error('--platform is only supported by models and test-sample');
    }
    if (command !== 'test-sample' && !launching && SAMPLE_FLAGS.includes(flag)) throw new Error(`${flag} is only supported by test-sample`);
    if (DASHBOARD_COMMANDS.includes(command) && ['--api-key', '--profile', '--model'].includes(flag)) {
      throw new Error(`${flag} is not supported by ${command}; use ${command} --help for available options`);
    }
  }
  if (!launching && options.unknownOption) {
    throw new Error(`Unknown option: ${options.unknownOption}`);
  }
  if (command === 'keys') return runKeys(options, () => promptForKey(true));
  if (command === 'models') return runModels(options);
  if (command === 'settings') return runSettings(options);
  if (command === 'test-sample') return runTestSample(options);
  if (command === 'status') return runStatus(options);
  if (command === 'usage') return runUsage(options);
  if (command === 'requests') return runRequests(options);
  // `doctor` and `keys` take positional arguments, and the launch commands
  // forward them. Every other one rejects them here, BEFORE dispatch —
  // checking after the setup-* branch would let `setup-claude typo` run with
  // the stray word silently ignored, where it used to be an error.
  if (command !== 'doctor' && !launching && options.args.length) {
    throw new Error(`Unknown option: ${options.args[0]}`);
  }
  if (command === 'list') {
    for (const tool of tools) {
      process.stdout.write(`${tool.id}\t${tool.protocol}\t${tool.baseUrlSupport}\n`);
    }
    return 0;
  }
  if (options.undo) return undoCodex(options);
  if (command.startsWith('setup-')) {
    await setup(command, options);
    if (command === 'setup-claude') process.stderr.write(CLAUDE_ROUTING_NOTE);
    return 0;
  }
  if (command === 'doctor') return runDoctor(options);
  if (command === 'mcp-login') return mcpLogin(options);
  if (command === 'mcp') {
    // Loaded only here: no other command needs it.
    const { runMcpServer } = await import('./mcp/server.js');
    await runMcpServer({
      // Only a URL the user gave; the default is a guess the server makes itself.
      url: own.some(arg => arg.split('=', 1)[0] === '--url') || process.env.FREELLMAPI_URL ? options.url : undefined,
      apiKey: options.apiKey,
      applySetup,
    });
    // A tool may still hold a request open; the client has already left.
    process.exit(0);
  }
  if (command === 'launch') return launchClaude(options);
  if (command === 'launch-codex') return launchCodex(options);
  throw new Error(`Unknown command '${command}'\n\n${help()}`);
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Minimum Node major this CLI actually runs on: `AbortSignal.timeout`
 *  (17.3), global `fetch` (18), `node:readline/promises` (17.4) — rounded to
 *  the package's engines floor of 20. npm treats `engines` as a warning by
 *  default (and npm 6, still common on Windows boxes hitting #1283, ignores it
 *  for `npx`), so without this check an unsupported runtime gets a stack
 *  trace instead of a sentence. Returns null when the runtime is fine. */
export function unsupportedNodeVersion(
  version: string | undefined = process.versions.node,
  major: number | undefined = Number(version?.split('.')[0]),
): string | null {
  if (!version || !Number.isFinite(major)) return null; // Non-Node runtimes: don't guess.
  if (major >= 20) return null;
  return `freellmapi requires Node.js 20 or newer (found ${version}). Install one from https://nodejs.org and re-run.`;
}

if (isDirectExecution()) {
  const unsupported = unsupportedNodeVersion();
  if (unsupported) {
    process.stderr.write(`freellmapi: ${unsupported}\n`);
    process.exitCode = 1;
  } else {
    main().then(
      code => { process.exitCode = code; },
      error => {
        process.stderr.write(`freellmapi: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      },
    );
  }
}
