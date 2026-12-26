import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gatewayRoot } from '../keys.js';

// What the setup MCP remembers between sessions: which router it is linked to,
// that router's unified key, and whether Premium was already mentioned. One
// file, readable only by its owner, like the agent configs `setup-*` writes.

export interface McpState {
  /** The router used last, tried first next time. */
  url?: string;
  /** Unified key per router, so a key is only ever sent to its own router. */
  keys?: Record<string, string>;
  premiumMentioned?: boolean;
}

/** One spelling per router, so a key saved for localhost is found for 127.0.0.1. */
export function canonicalRoot(url: string): string {
  return gatewayRoot(url).replace(/^(https?:\/\/)localhost(?=:|\/|$)/i, '$1127.0.0.1');
}

export function statePath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.freellmapi', 'mcp.json');
}

export function loadState(homeDir?: string): McpState {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(statePath(homeDir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as McpState : {};
  } catch {
    return {};
  }
}

export function updateState(change: (state: McpState) => void, homeDir?: string): string {
  const file = statePath(homeDir);
  const state = loadState(homeDir);
  change(state);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Written next to the target and renamed, so a crash cannot leave half a file.
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return file;
}

export function saveGatewayKey(url: string, apiKey: string, homeDir?: string): string {
  const root = canonicalRoot(url);
  return updateState(state => {
    state.url = root;
    state.keys = { ...state.keys, [root]: apiKey };
  }, homeDir);
}

export function forgetGatewayKey(url: string, homeDir?: string): void {
  updateState(state => { if (state.keys) delete state.keys[canonicalRoot(url)]; }, homeDir);
}
