import fs from 'node:fs';
import path from 'node:path';
import {
  applyGeneratedFiles,
  tomlBlocks,
  tomlKey,
  tomlStatements,
  tomlTableHeader,
  type ApplyResult,
} from './config-files.js';
import type { GeneratedFile } from './types.js';

// Taking FreeLLMAPI back out of Codex's settings (#2554).
//
// ~/.codex/config.toml is shared: the Codex CLI, its editor extensions and the
// ChatGPT desktop app all read it. Restoring the backup file whole would throw
// away what they wrote there since (trusted projects, MCP servers), so this
// removes only what setup-codex writes and puts back the values it replaced.

/** The top-level keys setup-codex sets. */
const OWNED_KEYS = new Set([
  'model', 'model_provider', 'model_context_window', 'model_auto_compact_token_limit', 'tool_output_token_limit',
]);
const PROVIDER_TABLE = 'model_providers.freellmapi';

const isMarker = (line: string): boolean => /^[ \t]*# freellmapi:(?:start|end)[ \t]*$/.test(line);
const selectsUs = (statements: string[][]): boolean => statements.some(statement =>
  tomlKey(statement[0]) === 'model_provider' && /=\s*(?:"freellmapi"|'freellmapi')/.test(statement[0]));

export function codexHomeDir(homeDir: string, codexHome?: string): string {
  return codexHome ? path.resolve(codexHome) : path.join(homeDir, '.codex');
}

/** Whether these settings still name FreeLLMAPI anywhere. */
export function codexUsesFreellmapi(config: string): boolean {
  const [root, ...tables] = tomlBlocks(config.split(/\r?\n/));
  return selectsUs(tomlStatements(root)) || tables.some(block => tomlTableHeader(block[0]) === PROVIDER_TABLE);
}

/** `config` without FreeLLMAPI, with the values from `original` (the settings
 *  as they were before setup) put back where setup had replaced them. */
export function removeCodexSetup(config: string, original = ''): string {
  const lines = config.split(/\r?\n/);
  const [root, ...tables] = tomlBlocks(lines);
  const ours = selectsUs(tomlStatements(root));

  let marked = false;
  const kept: string[] = [];
  for (const statement of tomlStatements(root)) {
    if (isMarker(statement[0])) {
      marked = /:start/.test(statement[0]);
      continue;
    }
    const key = tomlKey(statement[0]);
    // Someone who has since picked another provider keeps their own choice of
    // model; the token limits inside our block still go.
    const drop = key !== undefined && OWNED_KEYS.has(key)
      && (ours || (marked && key !== 'model' && key !== 'model_provider'));
    if (!drop) kept.push(...statement);
  }

  const present = new Set(tomlStatements(kept).map(statement => tomlKey(statement[0])));
  const [originalRoot] = tomlBlocks(original.split(/\r?\n/));
  const restored = tomlStatements(originalRoot).filter(statement => {
    const key = tomlKey(statement[0]);
    return key !== undefined && OWNED_KEYS.has(key) && !present.has(key);
  }).flat();

  const keptTables: string[] = [];
  for (const block of tables) {
    const name = tomlTableHeader(block[0]) ?? '';
    const body = block.filter(line => !isMarker(line));
    if (name === PROVIDER_TABLE || name.startsWith(`${PROVIDER_TABLE}.`)) {
      // Comments after a blank line at the end of our table introduce the next one.
      let end = body.length;
      while (end > 1 && /^\s*(?:#|$)/.test(body[end - 1])) end -= 1;
      keptTables.push(...body.slice(end));
      continue;
    }
    // A named profile from `setup-codex --profile` only works with our provider.
    if (name.startsWith('profiles.') && selectsUs(tomlStatements(body.slice(1)))) continue;
    keptTables.push(...body);
  }

  const text = [[...restored, ...kept], keptTables]
    .map(part => part.join('\n').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean)
    .join('\n\n');
  return text ? `${text}\n` : '';
}

/** The newest backup from before FreeLLMAPI was set up, if one is left. */
function originalConfig(configPath: string): string {
  const prefix = `${path.basename(configPath)}.backup-`;
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(configPath)).filter(name => name.startsWith(prefix));
  } catch {
    return '';
  }
  // The name carries an ISO timestamp, so the name order is the time order.
  for (const name of names.sort().reverse()) {
    try {
      const text = fs.readFileSync(path.join(path.dirname(configPath), name), 'utf8');
      if (!codexUsesFreellmapi(text)) return text;
    } catch {
      // Unreadable backup: an older one may still do.
    }
  }
  return '';
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export function isCodexConnected(codexHome: string): boolean {
  return codexUsesFreellmapi(read(path.join(codexHome, 'config.toml')));
}

/** Undo setup-codex. Returns the files it looked at; `changed` is false for all
 *  of them when there was nothing to undo. */
export function undoCodexSetup(codexHome: string, dryRun: boolean): ApplyResult[] {
  const configPath = path.join(codexHome, 'config.toml');
  const envPath = path.join(codexHome, '.env');
  const config = read(configPath);
  const env = read(envPath);
  const files: GeneratedFile[] = [];
  if (codexUsesFreellmapi(config)) {
    files.push({ path: configPath, format: 'text', content: removeCodexSetup(config, originalConfig(configPath)) });
  }
  if (/^FREELLMAPI_API_KEY=/m.test(env)) {
    files.push({
      path: envPath,
      format: 'text',
      sensitive: true,
      // A backup would only keep the key around.
      backup: false,
      content: env.replace(/^FREELLMAPI_API_KEY=.*(?:\r?\n|$)/gm, ''),
    });
  }
  return applyGeneratedFiles(files, dryRun);
}
