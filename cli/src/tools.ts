import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseJsonc } from 'jsonc-parser';
import { clientNotes, detectChatGptClient } from './detect.js';
import { chosenContextWindow, contextWindowOf, tokenCount } from './models.js';
import type {
  CatalogModel,
  GenerateContext,
  Generation,
  ToolDefinition,
  GeneratedFile,
} from './types.js';

function rootUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function v1Url(url: string): string {
  return `${rootUrl(url)}/v1`;
}

function primaryModel(models: CatalogModel[], requestedId?: string, requested?: CatalogModel): CatalogModel {
  // An explicit --model wins over every heuristic below. It is validated
  // against the UNFILTERED catalog before we get here, so an id absent from
  // `models` (the available-only roster) is a real, registered model that is
  // merely out of quota right now — pin it anyway rather than silently writing
  // a different model into the user's config.
  if (requestedId) return models.find(model => model.id === requestedId) ?? requested ?? { id: requestedId };
  // `auto` — the router picking the best model per request — is the whole
  // point of the gateway and the right default for a generated config. Never
  // fall back to `fusion` (multi-model fan-out) by accident.
  return models.find(model => model.id === 'auto')
    ?? models.find(model => model.id !== 'fusion' && model.available !== false)
    ?? models.find(model => model.id !== 'fusion')
    ?? { id: 'auto', name: 'Auto', context_window: 128_000 };
}

function catalogModels(models: CatalogModel[]): CatalogModel[] {
  const available = models.filter(model => model.id !== 'auto' && model.available !== false);
  if (available.length) return available;
  const nonAuto = models.filter(model => model.id !== 'auto');
  return nonAuto.length ? nonAuto : [primaryModel(models)];
}

function contextWindow(model: CatalogModel): number {
  return contextWindowOf(model) ?? 128_000;
}

function outputLimit(model: CatalogModel): number {
  return Math.min(8192, contextWindow(model));
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function claude(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId, ctx.requestedModel);
  const window = chosenContextWindow(model, ctx.contextWindow) ?? contextWindow(model);
  // #2122, #2087: `auto` advertises the window most of the pool holds, so a
  // pool with a few 1M models still compacts near 105k. Say so, and how to
  // opt into the larger window, instead of leaving the number unexplained.
  const max = tokenCount(model.max_context_window);
  const larger = max !== undefined && max > window ? max : undefined;
  const directory = ctx.profile === 'default'
    ? path.join(ctx.homeDir, '.claude')
    : path.join(ctx.homeDir, '.claude', 'profiles', ctx.profile);
  return {
    files: [{
      path: path.join(directory, 'settings.json'),
      format: 'json',
      sensitive: true,
      value: {
        env: {
          ANTHROPIC_BASE_URL: rootUrl(ctx.url),
          ANTHROPIC_AUTH_TOKEN: ctx.apiKey,
          ANTHROPIC_MODEL: model.id,
          ANTHROPIC_DEFAULT_OPUS_MODEL: model.id,
          ANTHROPIC_DEFAULT_SONNET_MODEL: model.id,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id,
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window),
          CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
          // #2011: the routed models are not Anthropic's, so auto mode's
          // server-side review cannot run behind this gateway. Anthropic's
          // documented setting for that case: Claude Code checks actions with
          // its own classifier requests (sent here, to the free pool) and
          // skips the "isn't eligible" notice.
          CLAUDE_CODE_AUTO_MODE_SERVER: '0',
        },
      },
    }],
    notes: [
      ctx.profile === 'default'
        ? 'Claude Code will read this configuration automatically.'
        : `Launch with CLAUDE_CONFIG_DIR=${directory} claude`,
      `Claude Code context window: ${window} tokens.`
        + (larger
          ? ` Your largest tool-capable model takes ${larger}; add --context-window max to use it`
            + ` (prompts above ${window} then go only to those larger models).`
          : ''),
      'For zero-persistence credentials, prefer: freellmapi launch',
    ],
  };
}

function codex(ctx: GenerateContext): Generation {
  const codexHome = ctx.codexHome ? path.resolve(ctx.codexHome) : path.join(ctx.homeDir, '.codex');
  const envPath = path.join(codexHome, '.env');
  const model = primaryModel(ctx.models, ctx.requestedModelId, ctx.requestedModel);
  const compact = Math.max(16_000, Math.floor(contextWindow(model) * 0.9));
  const providerTable = [
    '[model_providers.freellmapi]',
    'name = "FreeLLMAPI"',
    `base_url = ${JSON.stringify(v1Url(ctx.url))}`,
    'wire_api = "responses"',
    'env_key = "FREELLMAPI_API_KEY"',
    'requires_openai_auth = false',
  ];
  // Codex reads exactly one file, ~/.codex/config.toml. Named profiles are
  // `[profiles.NAME]` tables in that same file, selected with
  // `codex --profile NAME`; separate per-profile files are never read.
  const content = ctx.profile === 'default'
    ? [
      '# freellmapi:start',
      `model = ${JSON.stringify(model.id)}`,
      'model_provider = "freellmapi"',
      `model_context_window = ${contextWindow(model)}`,
      `model_auto_compact_token_limit = ${compact}`,
      'tool_output_token_limit = 20000',
      '',
      ...providerTable,
      '# freellmapi:end',
      '',
    ]
    : [
      '# freellmapi:start',
      ...providerTable,
      '',
      `[profiles.${/^[A-Za-z0-9_-]+$/.test(ctx.profile) ? ctx.profile : JSON.stringify(ctx.profile)}]`,
      `model = ${JSON.stringify(model.id)}`,
      'model_provider = "freellmapi"',
      '# freellmapi:end',
      '',
    ];
  return {
    files: [{
      path: path.join(codexHome, 'config.toml'),
      format: 'toml',
      content: content.join('\n'),
    },
    // `env_key` makes Codex fail with "Missing environment variable:
    // `FREELLMAPI_API_KEY`" whenever the variable is not exported — always the
    // case for the ChatGPT/Codex desktop app and IDE extensions, which never see
    // shell exports. Codex loads $CODEX_HOME/.env (~/.codex/.env) at startup
    // before resolving `env_key`, so the key lives there, out of config.toml.
    {
      path: envPath,
      format: 'env',
      sensitive: true,
      content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
    }],
    notes: [
      ...clientNotes(ctx.detectedClient ?? detectChatGptClient()),
      `The key is stored in ${envPath} (file mode 0600). Codex loads it at startup; config.toml only names it via env_key.`,
      ...(ctx.profile === 'default'
        ? []
        : [`Activate this profile with: codex --profile ${ctx.profile}`]),
      `Selected ${model.id} with a ${contextWindow(model)} token context window.`,
      'To go back to your earlier Codex settings: npx freellmapi setup-codex --undo',
    ],
  };
}

function cline(ctx: GenerateContext): Generation {
  // Keep Cline on the router's dynamic chain by default so an exhausted
  // provider/model can fail over instead of leaving Cline pinned to it.
  const model = ctx.requestedModelId
    ? primaryModel(ctx.models, ctx.requestedModelId)
    : ctx.models.find(entry => entry.id === 'auto') ?? { id: 'auto', name: 'Auto', context_window: 128_000 };
  // Cline registers any non-built-in `settings.provider` id in providers.json
  // as a new custom provider, so a named profile becomes a second provider
  // beside the built-in `openai-compatible` one rather than replacing it.
  const provider = ctx.profile === 'default'
    ? 'openai-compatible'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  return {
    files: [{
      path: path.join(ctx.homeDir, '.cline', 'data', 'settings', 'providers.json'),
      format: 'json',
      sensitive: true,
      value: {
        version: 1,
        // Only the default profile moves the pointer; a named profile is an
        // extra entry in the provider picker.
        ...(ctx.profile === 'default' ? { lastUsedProvider: provider } : {}),
        providers: {
          [provider]: {
            settings: {
              provider,
              protocol: 'openai-chat',
              client: 'openai-compatible',
              model: model.id,
              baseUrl: v1Url(ctx.url),
              apiKey: ctx.apiKey,
              contextWindow: contextWindow(model),
              capabilities: ['streaming', 'tools'],
            },
            // The field is required by Cline's persisted schema. Keeping it
            // deterministic makes repeated setup runs idempotent.
            updatedAt: '2026-07-27T00:00:00.000Z',
            tokenSource: 'manual',
          },
        },
      },
    }],
    notes: [
      ctx.profile === 'default'
        ? 'Cline will use the generated OpenAI Compatible provider immediately.'
        : `Added the ${provider} custom provider. Pick it in Cline's provider picker. Your current provider stays the default.`,
    ],
  };
}

function continueDev(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // The entry name is what mergeContinueYaml matches on re-runs, so the
  // default keeps the unquoted literal existing installs were written with;
  // a named profile's display name can carry any character and is quoted.
  const entryName = ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`;
  const entryNameYaml = ctx.profile === 'default' ? entryName : yamlString(entryName);
  return {
    files: [{
      path: path.join(ctx.homeDir, '.continue', 'config.yaml'),
      format: 'yaml',
      content: [
        '# freellmapi:start',
        `name: ${entryNameYaml}`,
        'version: 1.0.0',
        'schema: v1',
        'models:',
        `  - name: ${entryNameYaml}`,
        '    provider: openai',
        `    model: ${yamlString(model.id)}`,
        `    apiBase: ${yamlString(v1Url(ctx.url))}`,
        '    apiKey: ${{ secrets.FREELLMAPI_API_KEY }}',
        '    capabilities:',
        '      - tool_use',
        '    defaultCompletionOptions:',
        `      contextLength: ${contextWindow(model)}`,
        '# freellmapi:end',
        '',
      ].join('\n'),
    },
    // `${{ secrets.NAME }}` is resolved, in order, from the process
    // environment, ~/.continue/.env, <cwd>/.continue/.env and <cwd>/.env
    // before Continue's Hub is consulted. The IDE extensions cannot see the
    // shell environment, so ~/.continue/.env is the one place that serves the
    // CLI and the extensions alike — and it keeps the raw key out of the YAML.
    {
      path: path.join(ctx.homeDir, '.continue', '.env'),
      format: 'env',
      sensitive: true,
      content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
    }],
    notes: [
      'The key is in ~/.continue/.env (read by the Continue CLI and the IDE extensions); config.yaml references it as a secret.',
      'One-shot check with the CLI (npm install -g @continuedev/cli): cn -p "Say hello"',
    ],
  };
}

function aider(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // Aider reads exactly one config file and has no entry concept, so a named
  // profile gets its own file, read instead of (never in addition to) the
  // default ~/.aider.conf.yml via `aider --config <file>`.
  const configFile = ctx.profile === 'default'
    ? path.join(ctx.homeDir, '.aider.conf.yml')
    : path.join(
      ctx.homeDir,
      `.aider.${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}.conf.yml`,
    );
  return {
    files: [{
      path: configFile,
      format: 'yaml',
      sensitive: true,
      content: [
        '# freellmapi:start',
        `openai-api-base: ${yamlString(v1Url(ctx.url))}`,
        `openai-api-key: ${yamlString(ctx.apiKey)}`,
        `model: ${yamlString(`openai/${model.id}`)}`,
        '# freellmapi:end',
        '',
      ].join('\n'),
    }],
    notes: [
      ctx.profile === 'default'
        ? `Environment-only alternative: OPENAI_API_BASE=${v1Url(ctx.url)} OPENAI_API_KEY=… aider --model openai/${model.id}`
        : `Start Aider with: aider --config ${configFile}. For that run it is read instead of ~/.aider.conf.yml, so the default setup does not change.`,
    ],
  };
}

// OpenCode resolves `provider/model` refs only against the ids a provider
// declares, so the default model has to be in the `models` map — `auto`, the
// usual default, is filtered out of the plain catalog roster, so it goes back
// at the front. And a provider entry alone is inert: without a top-level
// `model` OpenCode keeps whatever it used before (or nothing on a fresh
// install), so the generated config names the default too.
//
// The key goes into OpenCode's own credential store, auth.json under its data
// dir (`$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` — on Windows
// too), keyed by the provider id. It used to travel as `{env:FREELLMAPI_API_KEY}`
// in the config, which only works when the process making the request inherits
// that variable: a PowerShell `$env:` lasts one window, and the OpenCode desktop
// app never sees a shell export at all. Worse, the unset placeholder resolves to
// an empty `apiKey` that overrides a key the user stored with `/connect`, so the
// gateway answered "Invalid API key" with a perfectly valid key on hand. The
// config therefore carries no `apiKey`, and an explicit `undefined` retires the
// placeholder an earlier run wrote. The config dir follows XDG_CONFIG_HOME the
// same way, since that is where OpenCode reads it from.
//
// OpenCode 2.4 moved its credentials into its own database and no longer reads
// auth.json for a custom provider such as ours, so a key there alone left every
// request on "Invalid API key" (field report, Dec 2026). The key therefore also
// goes into provider.freellmapi.options.apiKey as a literal value: every
// OpenCode version reads that field, and a literal key (unlike the old env
// placeholder) never resolves to empty. auth.json is still written for older
// versions and for `/connect`. Because the config now holds the key, it is
// written as a sensitive file (0600).
// OpenCode merges several config files, and a `provider.freellmapi.options`
// key in any of them beats the auth.json key written below: a global
// opencode.jsonc or config.json, or a project opencode.json in the folder
// OpenCode starts in ("Launch in terminal" starts it in the home folder). A key
// typed there by hand earlier (often the fla_ licence key) or an old
// `{env:FREELLMAPI_API_KEY}` placeholder kept every request on "Invalid API
// key" while Connect reported success. So Connect also clears our provider's
// apiKey and baseURL from each of those files that sets them; a file that
// does not exist or does not mention them is left alone.
//
// OpenCode 2.x adds a second format for the same thing, `providers.<id>` with
// the key and URL under `settings`, and still reads the old one. Both count.
const OPENCODE_FORMATS = [['provider', 'options'], ['providers', 'settings']] as const;

function readOpencodeConfig(file: string): Record<string, any> | null {
  try {
    return existsSync(file) ? (parseJsonc(readFileSync(file, 'utf8')) as any) ?? null : null;
  } catch {
    return null;
  }
}

/** The key and URL a config file sets for our provider, per format. */
function opencodeOverrides(file: string, providerId: string) {
  const config = readOpencodeConfig(file);
  return OPENCODE_FORMATS.flatMap(([root, section]) => {
    const values = config?.[root]?.[providerId]?.[section];
    return values && typeof values === 'object' && ('apiKey' in values || 'baseURL' in values)
      ? [{ root, section, apiKey: values.apiKey as unknown, baseURL: values.baseURL as unknown }]
      : [];
  });
}

function clearOpencodeOverrides(file: string, providerId: string): GeneratedFile[] {
  const found = opencodeOverrides(file, providerId);
  if (found.length === 0) return [];
  return [{
    path: file,
    format: 'json',
    value: Object.fromEntries(found.map(({ root, section }) => (
      [root, { [providerId]: { [section]: { apiKey: undefined, baseURL: undefined } } }]
    ))),
  }];
}

function globalOpencodeFiles(configHome: string, homeDir: string): string[] {
  return [
    path.join(configHome, 'opencode', 'opencode.jsonc'),
    path.join(configHome, 'opencode', 'config.json'),
    path.join(homeDir, 'opencode.json'),
    path.join(homeDir, 'opencode.jsonc'),
    path.join(homeDir, '.opencode', 'opencode.json'),
    path.join(homeDir, '.opencode', 'opencode.jsonc'),
  ];
}

/** The project configs OpenCode reads when it starts in `cwd`: that folder and
 *  every folder above it. */
function projectOpencodeFiles(cwd: string): string[] {
  const files: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const base of [dir, path.join(dir, '.opencode')]) {
      files.push(path.join(base, 'opencode.json'), path.join(base, 'opencode.jsonc'));
    }
    if (path.dirname(dir) === dir) return files;
  }
}

function opencode(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // A provider id is referenced by every `<provider>/<model>` ref and by
  // session state, so a named profile becomes a second provider beside the
  // default one rather than replacing it.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(ctx.homeDir, '.config');
  const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(ctx.homeDir, '.local', 'share');
  const roster = catalogModels(ctx.models);
  const modelEntries = Object.fromEntries(
    [model, ...roster.filter(entry => entry.id !== model.id)].map(entry => [entry.id, {
      name: entry.name ?? entry.id,
      limit: { context: contextWindow(entry), output: outputLimit(entry) },
    }]),
  );
  const configFile = path.join(configHome, 'opencode', 'opencode.json');
  // Inside one file a `providers.<id>` entry replaces `provider.<id>`, so when
  // the user has one it gets the same key, URL and models.
  const hasNewFormat = Boolean(readOpencodeConfig(configFile)?.providers?.[provider]);
  const globalFiles = globalOpencodeFiles(configHome, ctx.homeDir);
  // A project file may be shared with a team, so only a licence key, which can
  // never work there, is taken out. Any other key or URL is named in a note.
  const projectFiles = ctx.cwd
    ? projectOpencodeFiles(ctx.cwd).filter(file => file !== configFile && !globalFiles.includes(file))
    : [];
  const licenceKeyFiles = projectFiles.filter(file => (
    opencodeOverrides(file, provider).some(({ apiKey }) => typeof apiKey === 'string' && /^\s*fla_/i.test(apiKey))
  ));
  const otherProjectFiles = projectFiles.filter(file => !licenceKeyFiles.includes(file)
    && opencodeOverrides(file, provider).some(({ apiKey, baseURL }) => (
      (apiKey !== undefined && apiKey !== ctx.apiKey) || (baseURL !== undefined && baseURL !== v1Url(ctx.url))
    )));
  return {
    files: [
      {
        path: configFile,
        format: 'json',
        value: {
          $schema: 'https://opencode.ai/config.json',
          ...(ctx.profile === 'default' ? { model: `${provider}/${model.id}` } : {}),
          ...(hasNewFormat ? {
            providers: {
              [provider]: {
                package: '@ai-sdk/openai-compatible',
                settings: { baseURL: v1Url(ctx.url), apiKey: ctx.apiKey },
                models: modelEntries,
              },
            },
          } : {}),
          provider: {
            [provider]: {
              npm: '@ai-sdk/openai-compatible',
              name: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
              options: {
                baseURL: v1Url(ctx.url),
                apiKey: ctx.apiKey,
              },
              models: modelEntries,
            },
          },
        },
        sensitive: true,
      },
      {
        path: path.join(dataHome, 'opencode', 'auth.json'),
        format: 'json',
        sensitive: true,
        value: {
          [provider]: { type: 'api', key: ctx.apiKey },
        },
      },
      ...globalFiles.flatMap(file => clearOpencodeOverrides(file, provider)),
      ...licenceKeyFiles.flatMap(file => clearOpencodeOverrides(file, provider)),
    ],
    notes: [
      'The key is stored in OpenCode\'s config and auth.json, so it works with old and new OpenCode versions (CLI or desktop app) and needs no environment variable.',
      ...licenceKeyFiles.map(file => `Took the licence key (fla_...) out of ${file}. It is not an API key, and it replaced the right key in that folder.`),
      ...otherProjectFiles.map(file => `${file} has its own key or URL for ${provider}, and OpenCode uses that one in this folder. If OpenCode says "Invalid API key", remove the ${provider} entry from that file.`),
      `If you start OpenCode inside a project folder that has its own opencode.json with a ${provider} entry, remove that entry or run this command in that folder: it overrides this setup.`,
      ctx.profile === 'default'
        ? `freellmapi/${model.id} is now the default model.`
        : `Added ${provider}/${model.id}. The default model is unchanged. Pick it with /models, or run: opencode run -m ${provider}/${model.id} "Say hello"`,
    ],
  };
}

function goose(ctx: GenerateContext): Generation {
  const dir = process.env.GOOSE_PATH_ROOT && path.isAbsolute(process.env.GOOSE_PATH_ROOT)
    ? path.join(process.env.GOOSE_PATH_ROOT, 'config')
    : process.platform === 'win32'
      ? path.join(process.env.APPDATA || path.join(ctx.homeDir, 'AppData', 'Roaming'), 'Block', 'goose', 'config')
      : path.join(ctx.homeDir, '.config', 'goose');
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // A named profile is a second custom-provider file beside the default one;
  // the config.yaml selection block is only written for the default.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  // GOOSE_MODEL names the default, so it belongs in the provider's list too;
  // `auto` is filtered out of the plain roster and goes back at the front.
  const roster = catalogModels(ctx.models);
  const models = [model, ...roster.filter(entry => entry.id !== model.id)].map(entry => ({
    name: entry.id,
    context_limit: contextWindow(entry),
  }));
  return {
    files: [
      {
        path: path.join(
          dir,
          'custom_providers',
          `${provider}.json`,
        ),
        format: 'json',
        value: {
          name: provider,
          engine: 'openai',
          display_name: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
          description: 'FreeLLMAPI OpenAI-compatible gateway',
          api_key_env: 'FREELLMAPI_API_KEY',
          base_url: v1Url(ctx.url),
          models,
          supports_streaming: true,
          requires_auth: true,
          dynamic_models: false,
          preserves_thinking: true,
        },
      },
      ...(ctx.profile === 'default' ? [{
        path: path.join(dir, 'config.yaml'),
        format: 'yaml' as const,
        content: [
          '# freellmapi:start',
          'GOOSE_PROVIDER: freellmapi',
          `GOOSE_MODEL: ${yamlString(model.id)}`,
          '# freellmapi:end',
          '',
        ].join('\n'),
      }] : []),
    ],
    notes: [
      ctx.profile === 'default'
        ? 'Export FREELLMAPI_API_KEY before starting Goose.'
        : `Added the ${provider} provider. The default provider is unchanged. Pick it with goose configure, or set GOOSE_PROVIDER=${provider}. Export FREELLMAPI_API_KEY before starting Goose.`,
    ],
  };
}

function qwen(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const dir = path.join(ctx.homeDir, '.qwen');
  // Qwen Code looks the selected model up in the provider list and, finding
  // nothing, silently falls back to the FIRST listed model — with `auto`
  // filtered out of the roster that was `fusion`, a multi-model fan-out. The
  // default goes first so the lookup always succeeds. A named profile is a
  // second provider key beside `openai`; the default model and auth type are
  // only claimed for the default profile.
  //
  // Each provider holds a plain list of models. Only Qwen Code 0.19.0 wrapped
  // that list as `{ protocol, models }`; every later version ignores a wrapped
  // list in a settings.json it has already opened (`$version: 4`). A provider
  // id of our own also needs its protocol named in `providerProtocol`.
  const provider = ctx.profile === 'default'
    ? 'openai'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const models = [model, ...roster.filter(entry => entry.id !== model.id)].map(entry => ({
    id: entry.id,
    name: entry.name ?? entry.id,
    envKey: 'FREELLMAPI_API_KEY',
    baseUrl: v1Url(ctx.url),
    generationConfig: {
      contextWindowSize: contextWindow(entry),
    },
  }));
  return {
    files: [
      {
        path: path.join(dir, 'settings.json'),
        format: 'json',
        value: {
          ...(ctx.profile === 'default' ? { model: { name: model.id } } : {}),
          modelProviders: {
            [provider]: models,
          },
          ...(ctx.profile === 'default'
            ? { security: { auth: { selectedType: 'openai' } } }
            : { providerProtocol: { [provider]: 'openai' } }),
        },
        // `openai` is shared with the user's own OpenAI-compatible models.
        arrays: {
          [`modelProviders.${provider}`]: { ownedBy: { envKey: 'FREELLMAPI_API_KEY' }, oldKey: 'models' },
        },
      },
      {
        path: path.join(dir, '.env'),
        format: 'env',
        sensitive: true,
        content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
      },
    ],
    notes: [
      ctx.profile === 'default'
        ? `Native Gemini mode is also available at ${rootUrl(ctx.url)}/v1beta with GEMINI_API_KEY.`
        : `Added the ${provider} provider. The default model is unchanged. Pick its models with /model in Qwen Code.`,
    ],
  };
}

// Roo Code imports a settings file named by `roo-cline.autoImportSettingsPath`
// and makes that file's `currentApiConfigName` the active profile. The VS Code
// extension can use an `openai`-type profile (Roo's "OpenAI Compatible"), but
// the Roo CLI only starts with a provider from its own short list and then
// forces `apiProvider: openrouter` plus the --model onto whatever profile is
// CURRENT — so the CLI is served by a separate import file whose current
// profile is an `openrouter`-type one with the base URL overridden. The two
// stores never meet: the extension reads VS Code settings, the CLI reads
// ~/.vscode-mock/global-storage/global-state.json.
function roo(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // Profile names in Roo are permanent (autoImportSettingsPath points at a
  // file whose currentApiConfigName is activated), so a named profile gets
  // its own suffixed pair of import files beside the default ones.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const importPath = path.join(ctx.homeDir, '.roo', `${provider}.json`);
  const cliImportPath = path.join(ctx.homeDir, '.roo', `${provider}-cli.json`);
  const cliProfile = {
    apiProvider: 'openrouter',
    openRouterBaseUrl: v1Url(ctx.url),
    openRouterApiKey: ctx.apiKey,
    openRouterModelId: model.id,
  };
  return {
    files: [
      {
        path: importPath,
        format: 'json',
        sensitive: true,
        value: {
          providerProfiles: {
            // Roo's import schema requires currentApiConfigName, and an import
            // always activates it. A named profile still never touches the
            // default import files: it has its own pair beside them.
            currentApiConfigName: provider,
            apiConfigs: {
              [provider]: {
                apiProvider: 'openai',
                openAiBaseUrl: v1Url(ctx.url),
                openAiApiKey: ctx.apiKey,
                openAiModelId: model.id,
                openAiStreamingEnabled: true,
                openAiCustomModelInfo: {
                  contextWindow: contextWindow(model),
                  maxTokens: outputLimit(model),
                  supportsPromptCache: false,
                },
              },
              [`${provider}-cli`]: cliProfile,
            },
          },
          globalSettings: {},
        },
      },
      {
        path: cliImportPath,
        format: 'json',
        sensitive: true,
        value: {
          providerProfiles: {
            currentApiConfigName: `${provider}-cli`,
            apiConfigs: { [`${provider}-cli`]: cliProfile },
          },
          globalSettings: {},
        },
      },
      // The CLI's own defaults file. `provider` is honoured (it guards against
      // the CLI defaulting to Roo Cloud when a Roo token exists); `model` is
      // shadowed in Roo CLI 0.1.x by the -m flag's built-in default, so -m is
      // still needed on the command line until Roo fixes that. A named run
      // leaves the model alone so the default setup keeps pointing where it
      // pointed (the merge keeps keys a previous run wrote).
      {
        path: path.join(ctx.homeDir, '.roo', 'cli-settings.json'),
        format: 'json',
        value: {
          provider: 'openrouter',
          ...(ctx.profile === 'default' ? { model: model.id } : {}),
        },
      },
    ],
    notes: [
      `VS Code: add "roo-cline.autoImportSettingsPath": "${importPath}" to settings.json and reload (or Roo Settings → Import); the ${provider} profile becomes current.`,
      `Roo CLI: merge {"roo-cline.autoImportSettingsPath": "${cliImportPath}"} into ~/.vscode-mock/global-storage/global-state.json (create it if missing), then:`,
      `  export OPENROUTER_API_KEY=<unified-key>   # the CLI refuses to start without it, even with the key in the profile`,
      `  roo -m ${model.id} "Say hello"            # -m is required: the CLI's built-in default model shadows cli-settings.json`,
    ],
  };
}

function kilo(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // A named profile is a second provider beside the built-in
  // `openai-compatible` one; the default model ref is only claimed for the
  // default profile.
  const provider = ctx.profile === 'default'
    ? 'openai-compatible'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  // Kilo refuses to start (`Model not found: openai-compatible/auto`) unless
  // the selected model is in the provider's map, so the default goes first.
  const roster = catalogModels(ctx.models);
  const models = Object.fromEntries([model, ...roster.filter(entry => entry.id !== model.id)].map(entry => [
    entry.id,
    {
      name: entry.name ?? entry.id,
      tool_call: true,
      limit: {
        context: contextWindow(entry),
        output: outputLimit(entry),
      },
    },
  ]));
  return {
    files: [{
      path: path.join(ctx.homeDir, '.config', 'kilo', 'kilo.jsonc'),
      format: 'json',
      value: {
        $schema: 'https://app.kilo.ai/config.json',
        ...(ctx.profile === 'default' ? { model: `${provider}/${model.id}` } : {}),
        provider: {
          [provider]: {
            // Kilo resolves a custom provider id (anything outside its own
            // catalog) through the AI SDK package named here.
            ...(ctx.profile === 'default' ? {} : { npm: '@ai-sdk/openai-compatible' }),
            options: {
              apiKey: '{env:FREELLMAPI_API_KEY}',
              baseURL: v1Url(ctx.url),
            },
            models,
          },
        },
      },
    }],
    notes: [
      'Export FREELLMAPI_API_KEY before starting Kilo; global config is trusted for {env:…} expansion.',
      ctx.profile === 'default'
        ? `One-shot check: kilo run "Say hello" — openai-compatible/${model.id} is the default model.`
        : `Added ${provider}/${model.id}. The default model is unchanged. Try it with: kilo run -m ${provider}/${model.id} "Say hello"`,
    ],
  };
}

// Crush picks its provider by the top-level `models.large` / `models.small`
// selection, and with neither set it auto-detects from whatever credentials
// are on the machine (an AWS profile, ANTHROPIC_API_KEY, a Charm login) — a
// provider entry alone never gets used. Both slots are pointed at the chosen
// model, which therefore has to be in the provider's list; `auto` is filtered
// out of the plain roster, so it goes back at the front.
function crush(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // A named profile is a second provider entry; the large/small selection is
  // only claimed for the default profile.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const models = [model, ...roster.filter(entry => entry.id !== model.id)].map(entry => ({
    id: entry.id,
    name: entry.name ?? entry.id,
    cost_per_1m_in: 0,
    cost_per_1m_out: 0,
    cost_per_1m_in_cached: 0,
    cost_per_1m_out_cached: 0,
    context_window: contextWindow(entry),
    default_max_tokens: outputLimit(entry),
    can_reason: false,
    supports_attachments: false,
  }));
  return {
    files: [{
      path: path.join(ctx.homeDir, '.config', 'crush', 'crush.json'),
      format: 'json',
      value: {
        $schema: 'https://charm.land/crush.json',
        ...(ctx.profile === 'default'
          ? {
            models: {
              large: { provider: 'freellmapi', model: model.id },
              small: { provider: 'freellmapi', model: model.id },
            },
          }
          : {}),
        providers: {
          [provider]: {
            name: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
            type: 'openai-compat',
            base_url: v1Url(ctx.url),
            api_key: '$FREELLMAPI_API_KEY',
            models,
          },
        },
      },
    }],
    notes: [
      'Export FREELLMAPI_API_KEY before starting Crush.',
      ctx.profile === 'default'
        ? `freellmapi/${model.id} is now the large and small model.`
        : `Added the ${provider} provider. The large and small models are unchanged. Pick ${provider}/${model.id} in Crush's Switch Model dialog.`,
    ],
  };
}

// DeepSeek Harness (dsh) reads one YAML settings document, $DSH_HOME/settings.yaml
// (default ~/.dsh). Every provider is a route under `llm-pi-ai.providers`;
// a route pi-ai's installed catalog does not ship must spell out `api`,
// `baseURL`, and a non-empty `models` list, which is exactly what a gateway
// with a per-user live catalog is. The key travels through `apiKeyEnv`:
// DSH loads $DSH_HOME/.env as its user environment layer, so writing the key
// there (0600) makes the route work on the next request without an export.
// No `compat` switches: the gateway already maps `developer` → `system` and
// honours `max_completion_tokens`, the two things pi-ai sends to an endpoint
// it cannot recognize.
function dsh(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // DSH_HOME relocates the whole harness home; nothing else about the
  // layout changes, so honour it the way dsh itself does.
  const home = process.env.DSH_HOME?.trim() || path.join(ctx.homeDir, '.dsh');
  // A route id is permanent in DSH (sessions, defaults, and credential refs
  // name it) and must be lowercase; a named profile becomes a second route
  // beside the default one rather than replacing it.
  const route = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const entries = [model, ...roster.filter(entry => entry.id !== model.id)]
    .map(entry => ({
      id: entry.id,
      name: entry.name ?? entry.id,
      contextWindow: contextWindow(entry),
      maxTokens: outputLimit(entry),
    }));
  const settings = {
    'llm-pi-ai': {
      providers: {
        [route]: {
          displayName: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
          apiKeyEnv: 'FREELLMAPI_API_KEY',
          api: 'openai-completions',
          baseURL: v1Url(ctx.url),
          models: entries,
        },
      },
    },
    // The default model is only claimed for the default profile; a
    // named route is an extra option in the picker, not a takeover.
    // A previous default's `reasoningEffort` must go with it: DSH
    // refuses a request naming a level the selected model cannot
    // take, and a hand-declared model declares none.
    ...(ctx.profile === 'default'
      ? {
        'agent-default-model': {
          provider: route,
          model: model.id,
          reasoningEffort: undefined,
        },
      }
      : {}),
  };
  // Current DSH applies this home-level Cordis patch to every profile before
  // its first request. Older releases read settings.yaml. Once DSH migrates
  // that file, recreating it would re-import it over the user's next profile.
  const legacy = path.join(home, 'settings.yaml');
  const includeLegacy = existsSync(legacy) || !existsSync(legacy + '.imported');
  return {
    files: [
      ...(includeLegacy ? [{ path: legacy, format: 'yaml' as const, value: settings }] : []),
      {
        path: path.join(home, '.env'),
        format: 'env',
        sensitive: true,
        content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
      },
      { path: path.join(home, 'cordis.patch.yml'), format: 'yaml-entries', value: settings },
    ],
    notes: [
      `Start DeepSeek Harness with: npx @deepseek-ai/dsh web — ${route}/${model.id} is ${ctx.profile === 'default' ? 'the default model' : 'in the model picker'}.`,
      'One-shot check: npx @deepseek-ai/dsh --profile headless "Say hello"',
      'New sessions use the selected model. Restart a running profile if hot reload is disabled.',
      `Models are declared text-only; give a vision model \`input: [text, image]\` under ${route}.models in settings.yaml to send it images.`,
    ],
  };
}

// MiMo Code is an OpenCode derivative, so the config is the same shape as the
// OpenCode one above: a custom `provider` entry backed by the AI SDK's
// openai-compatible package, with credentials as `options.apiKey` /
// `options.baseURL` (mimo.xiaomi.com/mimocode/models-provider). Two things
// differ from OpenCode and both matter:
//   * the file lives in MiMo's own global config directory. That is
//     `$XDG_CONFIG_HOME/mimocode` (`~/.config/mimocode` on macOS and Linux),
//     relocated wholesale to `$MIMOCODE_HOME/config` when that is set. The
//     directory accepts `config.json`, `mimocode.json` and `mimocode.jsonc`
//     and merges them in that order, so writing `config.json` — the first and
//     weakest layer — leaves a hand-written `mimocode.json` in charge.
//   * `provider.<id>.models.<id>.limit` requires BOTH `context` and `output`
//     in MiMo's schema, the same as OpenCode's (https://opencode.ai/config.json).
// There is no MIMOCODE_API_KEY or MIMOCODE_BASE_URL: MiMo's environment
// variables locate resources and toggle features, they are not a fallback for
// config fields. The key travels through the config file's own `{env:VAR}`
// substitution instead, which keeps it off disk.
function mimo(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const configDir = process.env.MIMOCODE_HOME?.trim()
    ? path.join(process.env.MIMOCODE_HOME.trim(), 'config')
    : path.join(
      process.env.XDG_CONFIG_HOME?.trim() || path.join(ctx.homeDir, '.config'),
      'mimocode',
    );
  // The default model is named as `<provider>/<id>`, so it has to exist in the
  // provider's own `models` map — `auto`, the usual default, is filtered out
  // of the plain catalog roster, so put the chosen model back at the front.
  // A named profile becomes a second provider beside the default one; the
  // top-level default model is only claimed for the default profile.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const modelEntries = Object.fromEntries(
    [model, ...roster.filter(entry => entry.id !== model.id)].map(entry => [entry.id, {
      name: entry.name ?? entry.id,
      limit: { context: contextWindow(entry), output: outputLimit(entry) },
    }]),
  );
  return {
    files: [{
      path: path.join(configDir, 'config.json'),
      format: 'json',
      value: {
        $schema: 'https://mimo.xiaomi.com/mimocode/config.json',
        provider: {
          [provider]: {
            npm: '@ai-sdk/openai-compatible',
            name: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
            options: {
              baseURL: v1Url(ctx.url),
              apiKey: '{env:FREELLMAPI_API_KEY}',
            },
            models: modelEntries,
          },
        },
        ...(ctx.profile === 'default' ? { model: `${provider}/${model.id}` } : {}),
      },
    }],
    notes: [
      'Install MiMo Code with: curl -fsSL https://mimo.xiaomi.com/install | bash',
      'Export FREELLMAPI_API_KEY before starting MiMo Code.',
      ctx.profile === 'default'
        ? `Start it with \`mimo\` — ${provider}/${model.id} is the default model.`
        : `Added ${provider}/${model.id}. The default model is unchanged. Pick it with /model, or run: mimo run -m ${provider}/${model.id} "Say hello"`,
      'One-shot check: mimo run "Say hello"',
    ],
  };
}

// OpenClaw reads one JSON5 document, $OPENCLAW_CONFIG_PATH (default
// ~/.openclaw/openclaw.json, the state dir being relocatable through
// OPENCLAW_STATE_DIR / OPENCLAW_HOME). Every model endpoint is an entry under
// `models.providers`, and a provider its bundled catalog does not know must
// spell out `baseUrl`, `api` and a non-empty `models` list — exactly what a
// gateway with a per-user live catalog is. `api: openai-completions` is the
// adapter for a /v1/chat/completions backend; OpenClaw already strips the
// developer role and attribution headers for a custom origin, so no `compat`
// switches are needed. The key travels as `${FREELLMAPI_API_KEY}`, OpenClaw's
// own env substitution, and the value lands in $OPENCLAW_STATE_DIR/.env (0600),
// the global env file OpenClaw loads on its own — so the route works with
// nothing exported. The default model is `freellmapi/<id>` under
// `agents.defaults.model.primary`; the patch keeps any `fallbacks` already
// declared beside it.
function openclawStateDir(homeDir: string): string {
  return process.env.OPENCLAW_STATE_DIR?.trim()
    || path.join(process.env.OPENCLAW_HOME?.trim() || homeDir, '.openclaw');
}

function openclaw(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const stateDir = openclawStateDir(ctx.homeDir);
  const configPath = process.env.OPENCLAW_CONFIG_PATH?.trim()
    || path.join(stateDir, 'openclaw.json');
  // A provider id is referenced by every model ref (`<provider>/<model>`) and
  // by session state, so it is permanent; a named profile becomes a second
  // provider beside the default one rather than replacing it.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const entries = [model, ...roster.filter(entry => entry.id !== model.id)]
    .map(entry => ({
      id: entry.id,
      name: entry.name ?? entry.id,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: contextWindow(entry),
      maxTokens: outputLimit(entry),
    }));
  return {
    files: [
      {
        path: configPath,
        format: 'json',
        value: {
          ...(ctx.profile === 'default'
            ? { agents: { defaults: { model: { primary: `${provider}/${model.id}` } } } }
            : {}),
          models: {
            providers: {
              [provider]: {
                baseUrl: v1Url(ctx.url),
                apiKey: '${FREELLMAPI_API_KEY}',
                api: 'openai-completions',
                // OpenClaw attaches its own `openclaw/<version>` identity only
                // to endpoints it recognises; a custom origin gets the bare
                // openai-node SDK user agent, which the gateway's analytics
                // would file under "openai-sdk". A static provider header
                // (verified to reach chat requests) names the client instead.
                headers: { 'User-Agent': 'openclaw' },
                models: entries,
              },
            },
          },
        },
      },
      {
        path: path.join(stateDir, '.env'),
        format: 'env',
        sensitive: true,
        content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
      },
    ],
    notes: [
      'Install OpenClaw with: npm install -g openclaw@latest --allow-scripts=openclaw',
      `Try it without the gateway daemon: openclaw agent exec --model ${provider}/${model.id} "Say hello"`,
      ctx.profile === 'default'
        ? `${provider}/${model.id} is the default model; a running \`openclaw gateway\` needs a restart to pick the change up.`
        : `${provider}/${model.id} is in the model picker; the default model is unchanged.`,
      `Models are declared text-only; give a vision model \`input: ["text", "image"]\` under models.providers.${provider} to send it images.`,
    ],
  };
}

// Hermes Agent (Nous Research) reads one YAML document, $HERMES_HOME/config.yaml
// (default ~/.hermes), and treats it as the single source of truth for the
// endpoint: OPENAI_BASE_URL is deliberately ignored for anything but
// api.openai.com, and OPENAI_API_KEY is only sent to OpenAI hosts. So the
// gateway goes into the `model` block as `provider: custom` with `base_url`,
// and the key travels as `api_key: "${FREELLMAPI_API_KEY}"` — Hermes's own
// substitution — with the value in $HERMES_HOME/.env (0600), the file Hermes
// loads on its own, so nothing needs exporting. A fresh install ships
// `model: ""` (a "not configured" sentinel); replacing it with the mapping is
// exactly what `hermes setup` would do, and it is what lets a headless first
// run skip the wizard. A named profile becomes an entry in the `providers`
// dict instead — picked with `/model custom:<name>:<model>` — leaving the
// default model alone.
function hermes(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const home = process.env.HERMES_HOME?.trim() || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(ctx.homeDir, 'AppData', 'Local'), 'hermes')
    : path.join(ctx.homeDir, '.hermes'));
  const provider = `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  // Hermes only identifies itself to hosts it knows; a custom endpoint gets the
  // bare openai-python user agent. `default_headers` is its documented way to
  // override that, and it is what lets the gateway's analytics name the client.
  const headers = { 'User-Agent': 'hermes-agent' };
  const value: Record<string, unknown> = ctx.profile === 'default'
    ? {
      model: {
        provider: 'custom',
        default: model.id,
        base_url: v1Url(ctx.url),
        api_key: '${FREELLMAPI_API_KEY}',
        api_mode: 'chat_completions',
        context_length: contextWindow(model),
        default_headers: headers,
        // The wizard strips these when it writes api_key; a leftover would
        // point the key lookup at a variable this route never sets.
        key_env: undefined,
        api_key_env: undefined,
      },
    }
    : {
      providers: {
        [provider]: {
          name: `FreeLLMAPI (${ctx.profile})`,
          api: v1Url(ctx.url),
          api_key: '${FREELLMAPI_API_KEY}',
          transport: 'chat_completions',
          default_model: model.id,
          context_length: contextWindow(model),
          extra_headers: headers,
        },
      },
    };
  return {
    files: [
      { path: path.join(home, 'config.yaml'), format: 'yaml', value },
      {
        path: path.join(home, '.env'),
        format: 'env',
        sensitive: true,
        content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
      },
    ],
    notes: [
      'Install Hermes Agent with: curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --skip-setup',
      ctx.profile === 'default'
        ? `Try it with: hermes -z "Say hello" — custom/${model.id} is the default model.`
        : `Pick it inside a chat with: /model custom:${provider}:${model.id} — the default model is unchanged.`,
      'A running `hermes gateway` (Telegram, Discord, …) needs a restart to pick the change up.',
    ],
  };
}

// Pi (pi.dev, @earendil-works/pi-coding-agent) keeps user configuration in its
// agent directory, $PI_CODING_AGENT_DIR (default ~/.pi/agent). An endpoint Pi
// does not ship is a provider entry in models.json — `baseUrl`, `api` and the
// `models` it serves — and `api: openai-completions` is the adapter for a
// /v1/chat/completions backend. Pi does not load a .env file of its own, so the
// key is written literally (the file is created 0600); its `$NAME` form would
// need the variable exported in every shell that starts Pi. A provider entry
// alone only adds models to `/model`: the startup choice is `defaultProvider`
// plus `defaultModel` in settings.json, which a named profile leaves alone.
function piAgentDir(homeDir: string): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir, '.pi', 'agent');
}

function pi(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const dir = piAgentDir(ctx.homeDir);
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const entries = [model, ...roster.filter(entry => entry.id !== model.id)]
    .map(entry => ({
      id: entry.id,
      name: entry.name ?? entry.id,
      // The gateway picks the upstream per request, so no model can promise a
      // thinking API; Pi then sends no reasoning effort at all.
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: contextWindow(entry),
      maxTokens: outputLimit(entry),
    }));
  const files: Generation['files'] = [{
    path: path.join(dir, 'models.json'),
    format: 'json',
    sensitive: true,
    value: {
      providers: {
        [provider]: {
          name: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
          baseUrl: v1Url(ctx.url),
          api: 'openai-completions',
          apiKey: ctx.apiKey,
          // Pi names itself only to a few hosts it knows; a custom endpoint gets
          // the bare openai-node SDK user agent, which the gateway's analytics
          // would file under "openai-sdk". This is the UA Pi already sends to
          // Cloudflare, so analytics can name the client.
          headers: { 'User-Agent': 'pi-coding-agent' },
          models: entries,
        },
      },
    },
  }];
  if (ctx.profile === 'default') {
    files.push({
      path: path.join(dir, 'settings.json'),
      format: 'json',
      value: { defaultProvider: provider, defaultModel: model.id },
    });
  }
  return {
    files,
    notes: [
      'Install Pi with: npm install -g @earendil-works/pi-coding-agent (or curl -fsSL https://pi.dev/install.sh | sh)',
      ctx.profile === 'default'
        ? `Try it with: pi -p "Say hello" — ${provider}/${model.id} is the default model.`
        : `Try it with: pi --model ${provider}/${model.id} -p "Say hello" — the default model is unchanged.`,
      'Every catalog model is in /model; a running Pi session picks the change up when /model is opened.',
      `Models are declared text-only; give a vision model \`input: ["text", "image"]\` under providers.${provider} in models.json to send it images.`,
    ],
  };
}

// Reasonix (reasonix.io, esengine/DeepSeek-Reasonix) reads one global TOML
// document, <Reasonix home>/config.toml — ~/.reasonix, %APPDATA%\reasonix on
// Windows, or $REASONIX_HOME when set. Every endpoint is a `[[providers]]`
// entry; `kind = "openai"` posts to `<base_url>/chat/completions`, and a
// `models` list exposes the whole catalog under one connection. The entry only
// names its key variable (`api_key_env`); Reasonix keeps the value in the .env
// beside config.toml (0600) and reads it on its own, so nothing needs
// exporting. `default_model` is `provider/model`. Reasonix already sends
// `User-Agent: Reasonix/<version>` to every endpoint, so no header is needed.
function reasonixHome(homeDir: string): string {
  if (process.env.REASONIX_HOME?.trim()) return process.env.REASONIX_HOME.trim();
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming'), 'reasonix');
  }
  return path.join(homeDir, '.reasonix');
}

function reasonix(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const home = reasonixHome(ctx.homeDir);
  // A provider name is what every `provider/model` ref and saved session points
  // at, so a named profile becomes a second entry rather than replacing it.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const roster = catalogModels(ctx.models);
  const models = [model, ...roster.filter(entry => entry.id !== model.id)].map(entry => entry.id);
  return {
    files: [
      {
        path: path.join(home, 'config.toml'),
        format: 'toml',
        content: [
          ...(ctx.profile === 'default' ? [`default_model = ${JSON.stringify(`${provider}/${model.id}`)}`, ''] : []),
          '[[providers]]',
          `name = ${JSON.stringify(provider)}`,
          `display_name = ${JSON.stringify(ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`)}`,
          'kind = "openai"',
          `base_url = ${JSON.stringify(v1Url(ctx.url))}`,
          `models = [${models.map(id => JSON.stringify(id)).join(', ')}]`,
          `default = ${JSON.stringify(model.id)}`,
          'api_key_env = "FREELLMAPI_API_KEY"',
          `context_window = ${contextWindow(model)}`,
          // Without a price Reasonix bills unknown models at a guessed rate;
          // the gateway's models are free.
          'price = { cache_hit = 0, input = 0, output = 0, currency = "$" }',
        ].join('\n'),
      },
      {
        path: path.join(home, '.env'),
        format: 'env',
        sensitive: true,
        content: `FREELLMAPI_API_KEY=${ctx.apiKey}\n`,
      },
    ],
    notes: [
      'Install Reasonix with: npm install -g reasonix (or brew install esengine/reasonix/reasonix)',
      ctx.profile === 'default'
        ? `Try it with: reasonix -p "Say hello" — ${provider}/${model.id} is the default model.`
        : `Try it with: reasonix --model ${provider}/${model.id} -p "Say hello" — the default model is unchanged.`,
      `Every catalog model is in /model as ${provider}/<id>; other [[providers]] entries in config.toml are kept.`,
      `Reasonix Studio lists only the providers in [desktop].provider_access when that list is set; add "${provider}" there, or under Settings → Model → Access.`,
    ],
  };
}

// ZCode (zcode.z.ai, Z.ai's coding agent). The Desktop app and the CLI share
// one provider registry, ~/.zcode/v2/provider_config.json (underscore), which
// ZCODE_PERSONAL_PROVIDER_CONFIG_FILE can relocate. A custom provider is an
// entry in config.providerConfigRules.providerRules with an `api-key` access
// block and an `openai-chat-completions` endpoint; each model gets a "smart"
// rule in modelConfigRules.providerModelRules that pins only its context and
// output limits. Those are arrays, so the merge replaces only the entries this
// provider owns and keeps every other provider and rule. ZCode has no
// environment-variable lookup for a custom provider's key, so the key lives in
// the file, which the writer keeps at 0600. Live checked against the ZCode
// runtime 0.16.9 (zcode-app-cli 3.15.3): ~/.zcode/v2/config.json and
// ~/.zcode/cli/config.json are legacy files it reads once, for migration.
function zcodeProviderFile(homeDir: string): string {
  const override = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim();
  if (override && path.isAbsolute(override)) return override;
  return path.join(homeDir, '.zcode', 'v2', 'provider_config.json');
}

function zcode(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  // Like every other generator, a named profile is a second provider entry so
  // both routes coexist in ZCode's model picker.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const ids = [model, ...catalogModels(ctx.models).filter(entry => entry.id !== model.id)];
  return {
    files: [{
      path: zcodeProviderFile(ctx.homeDir),
      format: 'json',
      sensitive: true,
      arrays: {
        'config.providerConfigRules.providerRules': { ownedBy: { providerId: provider } },
        'config.modelConfigRules.providerModelRules': { ownedBy: { providerId: provider } },
        'config.modelConfigRules.manualProviderModelRules': { ownedBy: { providerId: provider } },
        'config.providerOrder': { union: true },
      },
      value: {
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [{
              providerId: provider,
              templateId: null,
              providerName: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
              enabled: true,
              config: {
                group: 'standard-personal',
                access: { type: 'api-key', apiKey: ctx.apiKey },
                api: { type: 'openai-chat-completions', baseUrl: v1Url(ctx.url) },
                personalModelIds: ids.map(entry => entry.id),
                modelOrder: ids.map(entry => entry.id),
                visibility: 'visible',
              },
            }],
          },
          modelConfigRules: {
            providerModelRules: ids.map(entry => ({
              providerId: provider,
              modelId: entry.id,
              config: {
                enabled: true,
                properties: { contextWindow: contextWindow(entry) },
                optionSpecs: {
                  maxOutputTokens: { max: outputLimit(entry), map: '{"max_tokens": maxOutputTokens}' },
                },
              },
            })),
            // Present but empty: ZCode expects both rule arrays, and the merge
            // drops any manual rule this provider had so a model never sits in both.
            manualProviderModelRules: [],
          },
          providerOrder: [provider],
          defaultModelSelection: { providerId: provider, modelId: model.id },
        },
      },
    }],
    notes: [
      'Install ZCode from https://zcode.z.ai (or the community terminal client: npm i -g zcode-app-cli).',
      'Quit ZCode Desktop before running this so it does not save its in-memory registry over the file.',
      `${provider}/${model.id} is now the default model; pick another under ${provider} in the model picker (or /model in the CLI). Other providers are kept.`,
      'The API key lives in the provider file (written 0600): ZCode has no env lookup for custom providers.',
    ],
  };
}

// Zero (Twigpine/zero, `@twigpine/zero`). On macOS and Linux Zero deliberately
// stores user config under `$XDG_CONFIG_HOME/zero/config.json` (falling back to
// `~/.config/zero/config.json`); on Windows it uses Go's `os.UserConfigDir()`
// (`%APPDATA%\zero\config.json`). Inline `apiKey` values are accepted directly
// and migrated into Zero's encrypted credential store on startup; the writer
// keeps the file at 0600 until then.
function zeroConfigFile(homeDir: string): string {
  const configDir = process.platform === 'win32'
    ? (process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config'));
  return path.join(configDir, 'zero', 'config.json');
}

function zero(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  const value: Record<string, unknown> = {
    ...(ctx.profile === 'default' ? { activeProvider: provider } : {}),
    providers: [{
      name: provider,
      provider: 'openai-compatible',
      baseURL: v1Url(ctx.url),
      apiKey: ctx.apiKey,
      model: model.id,
      description: ctx.profile === 'default' ? 'FreeLLMAPI' : `FreeLLMAPI (${ctx.profile})`,
    }],
  };
  return {
    files: [{
      path: zeroConfigFile(ctx.homeDir),
      format: 'json',
      sensitive: true,
      arrays: {
        providers: { ownedBy: { name: provider } },
      },
      value,
    }],
    notes: [
      'Install Zero with: npm install -g @twigpine/zero',
      ctx.profile === 'default'
        ? `${provider} (${model.id}) is now the active provider; other providers are kept.`
        : `Added ${provider} (${model.id}); pick it with /provider in Zero. Existing providers and activeProvider are kept.`,
      'Zero reads ~/.config/zero/config.json (%APPDATA%\\zero\\config.json on Windows); inline keys are written 0600 and migrated to Zero\'s credential store on startup.',
    ],
  };
}

function cursor(_ctx: GenerateContext): Generation {
  return {
    files: [],
    notes: [
      'Cursor sends model traffic through its cloud service, so localhost is not reachable from Cursor.',
      `Expose the gateway through a trusted HTTPS tunnel, then open Cursor Settings → Models, enable Override OpenAI Base URL, and enter <public-url>/v1.`,
      'Cursor only documents custom keys for standard chat models; custom base-URL overrides may not support Responses-based or built-in models.',
      'The override affects Cursor globally while enabled, so disable it before switching back to built-in providers.',
      'Use a separately revocable URL token if the client cannot set an Authorization header.',
    ],
  };
}

// Dyad keeps custom providers in its internal SQLite database and encrypts the
// provider key with the OS keychain (Electron safeStorage), so there is no
// stable file to write: print the exact values for its "Add custom provider"
// form instead. Dyad calls `<API Base URL>/models` and
// `<API Base URL>/chat/completions`, so the URL must end in /v1.
function dyad(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  return {
    files: [],
    notes: [
      'In Dyad open Settings → AI Providers → Add custom provider and enter:',
      'Provider ID: freellmapi',
      'Display Name: FreeLLMAPI',
      `API Base URL: ${v1Url(ctx.url)}`,
      `Open the FreeLLMAPI provider, choose Setup API Key, and paste: ${ctx.apiKey || '<unified-key>'}`,
      `Under Models choose Add Custom Model with Model ID ${model.id} (or Import Models to pick from the live list).`,
      'Max Output Tokens and Context Window can stay empty. Then pick the model in the chat model picker.',
    ],
  };
}

function atomcode(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  const configDir = path.join(ctx.homeDir, '.atomcode');
  // default_model takes precedence over legacy default_provider settings.
  // Keep the selector above tables so mergeToml writes it at the root. A
  // named profile is a second account/model pair beside the default one; the
  // default_model selection is only claimed for the default profile.
  const provider = ctx.profile === 'default'
    ? 'freellmapi'
    : `freellmapi-${ctx.profile.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
  return {
    files: [{
      path: path.join(configDir, 'config.toml'),
      format: 'toml',
      sensitive: true,
      content: [
        ...(ctx.profile === 'default' ? [`default_model = "${provider}"`, ''] : []),
        `[provider_accounts.${provider}]`,
        'provider = "openai"',
        `base_url = ${JSON.stringify(v1Url(ctx.url))}`,
        `api_key = ${JSON.stringify(ctx.apiKey)}`,
        '',
        `[models.${provider}]`,
        `account = "${provider}"`,
        `model = ${JSON.stringify(model.id)}`,
        `context_window = ${contextWindow(model)}`,
      ].join('\n'),
    }],
    notes: [
      'AtomCode reads ~/.atomcode/config.toml; unrelated accounts, models and legacy providers are kept.',
      ctx.profile === 'default'
        ? `default_model now points at [models.${provider}] with ${model.id} via [provider_accounts.${provider}].`
        : `Added [models.${provider}] with ${model.id}. default_model is unchanged. To use it, set default_model = "${provider}".`,
      'Point base_url at the unified /v1 endpoint; api_key is the unified key shown on the Agents page.',
      'One-shot check: atomcode -p "Say hello" (telemetry is on by default: atomcode telemetry disable).',
    ],
  };
}

function generic(ctx: GenerateContext): Generation {
  const model = primaryModel(ctx.models, ctx.requestedModelId);
  return {
    files: [],
    notes: [
      `OPENAI_BASE_URL=${v1Url(ctx.url)}`,
      `OPENAI_API_KEY=${ctx.apiKey || '<unified-key>'}`,
      `OPENAI_MODEL=${model.id}`,
      `curl ${v1Url(ctx.url)}/chat/completions -H "Authorization: Bearer $OPENAI_API_KEY" -H "Content-Type: application/json" -d '{"model":"${model.id}","messages":[{"role":"user","content":"Hello"}]}'`,
    ],
  };
}

const metadata = [
  ['claude', 'Claude Code', 'code', 'file', 'Anthropic Messages', 'root', 'setup-claude', 'https://docs.anthropic.com/en/docs/claude-code', claude],
  ['codex', 'Codex CLI', 'code', 'file', 'OpenAI Responses', '/v1', 'setup-codex', 'https://developers.openai.com/codex', codex],
  ['cline', 'Cline', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-cline', 'https://docs.cline.bot', cline],
  ['continue', 'Continue', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-continue', 'https://docs.continue.dev', continueDev],
  ['aider', 'Aider', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-aider', 'https://aider.chat/docs', aider],
  ['opencode', 'OpenCode', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-opencode', 'https://opencode.ai/docs', opencode],
  ['goose', 'Goose', 'agent', 'file', 'OpenAI Chat', '/v1', 'setup-goose', 'https://block.github.io/goose', goose],
  ['qwen', 'Qwen Code', 'code', 'file', 'OpenAI or Gemini', '/v1', 'setup-qwen', 'https://qwenlm.github.io/qwen-code-docs', qwen],
  ['roo', 'Roo Code', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-roo', 'https://docs.roocode.com', roo],
  ['kilo', 'Kilo Code', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-kilo', 'https://kilocode.ai/docs', kilo],
  ['crush', 'Crush', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-crush', 'https://github.com/charmbracelet/crush', crush],
  ['dsh', 'DeepSeek Harness', 'agent', 'file', 'OpenAI Chat', '/v1', 'setup-dsh', 'https://github.com/deepseek-ai/deepseek-harness', dsh],
  ['mimo', 'MiMo Code', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-mimo', 'https://mimo.xiaomi.com/mimocode', mimo],
  ['atomcode', 'AtomCode', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-atomcode', 'https://atomcode.atomgit.com/docs/en/', atomcode],
  ['openclaw', 'OpenClaw', 'agent', 'file', 'OpenAI Chat', '/v1', 'setup-openclaw', 'https://docs.openclaw.ai/gateway/config-tools/custom-providers', openclaw],
  ['hermes', 'Hermes Agent', 'agent', 'file', 'OpenAI Chat', '/v1', 'setup-hermes', 'https://hermes-agent.nousresearch.com/docs/', hermes],
  ['pi', 'Pi', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-pi', 'https://pi.dev/docs/latest/models', pi],
  ['reasonix', 'Reasonix', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-reasonix', 'https://github.com/esengine/DeepSeek-Reasonix/blob/studio/docs/CLI.md#configure-providers', reasonix],
  ['zcode', 'ZCode', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-zcode', 'https://zcode.z.ai/en/docs/configuration', zcode],
  ['zero', 'Zero', 'code', 'file', 'OpenAI Chat', '/v1', 'setup-zero', 'https://github.com/Twigpine/zero', zero],
  ['dyad', 'Dyad', 'code', 'guide', 'OpenAI Chat', '/v1', 'setup-dyad', 'https://www.dyad.sh/docs', dyad],
  ['cursor', 'Cursor', 'code', 'guide', 'OpenAI Chat', '/v1', 'setup-cursor', 'https://docs.cursor.com', cursor],
  ['generic', 'Generic OpenAI client', 'agent', 'guide', 'OpenAI Chat', '/v1', 'setup-generic', 'https://github.com/tashfeenahmed/freellmapi', generic],
] as const;

export const tools: ToolDefinition[] = metadata.map(([
  id,
  name,
  category,
  configType,
  protocol,
  baseUrlSupport,
  command,
  docsUrl,
  generate,
]) => ({
  id,
  name,
  category,
  configType,
  protocol,
  baseUrlSupport,
  command,
  docsUrl,
  generate,
}));

export function getTool(id: string): ToolDefinition | undefined {
  return tools.find(tool => tool.id === id);
}
