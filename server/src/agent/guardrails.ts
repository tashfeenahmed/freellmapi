// Guardrails for agent sessions: hard limits the model cannot talk its way
// past, whatever the prompt says and whether or not commands run without
// asking. Everything here is a pure function so the runtime, the routes and
// the tests share one definition.

/** Per-project guardrail settings, stored as JSON in the settings table. */
export interface GuardrailSettings {
  /** Extra paths the file tools may never write, as gitignore-style globs (`test/`, `*.lock`). */
  protectedPaths: string[];
  /** Extra commands that are always refused, matched as words in the command (`docker`, `terraform apply`). */
  blockedCommands: string[];
  /** Command that proves the work is done (`npm test`); empty picks one the project has used before. */
  verifyCommand: string;
  /** Run the verify command when the agent says it is done after changing files. */
  checkedFinish: boolean;
  /** Prompt tokens one turn may use before it pauses; 0 turns the limit off. */
  turnTokenBudget: number;
}

export const DEFAULT_TURN_TOKEN_BUDGET = 1_000_000;

export const DEFAULT_GUARDRAILS: GuardrailSettings = {
  protectedPaths: [],
  blockedCommands: [],
  verifyCommand: '',
  checkedFinish: true,
  turnTokenBudget: DEFAULT_TURN_TOKEN_BUDGET,
};

/** Paths no session may write with the file tools: git internals, secrets, keys. */
export const BUILT_IN_PROTECTED_PATHS = ['.git/', '.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*'];

/** Environment-file names that are templates, safe to edit. */
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/i;

const MAX_LIST = 50;
const MAX_ITEM = 200;

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, MAX_ITEM);
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_LIST) break;
  }
  return out;
}

/** Settings from stored JSON, with anything missing or malformed replaced by the default. */
export function parseGuardrails(raw: string | null | undefined): GuardrailSettings {
  let data: Record<string, unknown> = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    // fall back to defaults
  }
  const budget = Number(data.turnTokenBudget);
  return {
    protectedPaths: cleanList(data.protectedPaths),
    blockedCommands: cleanList(data.blockedCommands),
    verifyCommand: typeof data.verifyCommand === 'string' ? data.verifyCommand.trim().slice(0, 500) : '',
    checkedFinish: typeof data.checkedFinish === 'boolean' ? data.checkedFinish : DEFAULT_GUARDRAILS.checkedFinish,
    turnTokenBudget: Number.isFinite(budget) && budget >= 0 ? Math.floor(budget) : DEFAULT_TURN_TOKEN_BUDGET,
  };
}

// ── Protected paths ───────────────────────────────────────────────────────────

function globSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches any number of folders, including none.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

/**
 * Whether `relPath` (relative to the worktree) matches a gitignore-style
 * pattern: a pattern without a slash matches the file or folder name at any
 * depth, one ending in `/` covers everything below that folder, and one with
 * a slash is anchored at the root.
 */
export function matchesPathPattern(relPath: string, pattern: string): boolean {
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const p = fold(pattern.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
  const rel = fold(relPath.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!p || !rel) return false;
  const dirOnly = p.endsWith('/');
  const body = p.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!body) return false;
  const anchored = p.startsWith('/') || body.includes('/');
  const re = new RegExp(`^${anchored ? '' : '(?:.*/)?'}${globSource(body)}${dirOnly ? '/.*' : '(?:/.*)?'}$`);
  return re.test(rel);
}

/** The pattern that protects `relPath`, or null when the file tools may write it. */
export function protectedBy(relPath: string, extra: string[]): string | null {
  const name = relPath.replace(/\\/g, '/').split('/').pop() ?? '';
  for (const pattern of [...BUILT_IN_PROTECTED_PATHS, ...extra]) {
    if (!matchesPathPattern(relPath, pattern)) continue;
    if ((pattern === '.env.*' || pattern === '.env') && ENV_TEMPLATE.test(name)) continue;
    return pattern;
  }
  return null;
}

// ── Blocked commands ──────────────────────────────────────────────────────────

interface BlockRule {
  /** A short example of what the rule refuses, for the settings dialog. */
  label: string;
  pattern: RegExp;
  reason: string;
}

/** Commands refused in every session: they reach past the worktree or cannot be undone. */
export const BUILT_IN_BLOCKS: BlockRule[] = [
  { label: 'git push', pattern: /\bgit\s+push\b/i, reason: 'it publishes commits to a remote' },
  { label: 'git reset --hard', pattern: /\bgit\s+reset\s+(?:\S+\s+)*--hard\b/i, reason: 'it throws away uncommitted work' },
  { label: 'git clean -f', pattern: /\bgit\s+clean\b[^|;&]*\s-[a-z]*f/i, reason: 'it deletes untracked files' },
  { label: 'git worktree', pattern: /\bgit\s+worktree\b/i, reason: 'the app manages worktrees itself' },
  { label: 'git config --global', pattern: /\bgit\s+config\s+(?:\S+\s+)*--(?:global|system)\b/i, reason: 'it changes git settings outside this repository' },
  { label: 'git checkout main', pattern: /\bgit\s+(?:checkout|switch)\s+(?:-\S+\s+)*(?:main|master)(?:\s|$)/i, reason: 'it moves the session off its own branch' },
  {
    label: 'curl … | sh',
    pattern: /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|pwsh|powershell|iex|invoke-expression|python3?|node)\b/i,
    reason: 'it runs a downloaded script',
  },
  { label: 'rm -r outside the worktree', pattern: /\brm\s+(?:-\S+\s+)*-\S*[rR]\S*\s+(?:-\S+\s+)*(?:\/|~|\$HOME|\.\.)(?:[\s/]|$)/, reason: 'it deletes files outside the worktree' },
  { label: 'rm -r *', pattern: /\brm\s+(?:-\S+\s+)*-\S*[rR]\S*\s+(?:-\S+\s+)*\*(?:\s|$)/, reason: 'it deletes everything in the folder' },
  {
    label: 'Remove-Item outside the worktree',
    pattern: /\b(?:remove-item|rd|rmdir|del)\b[^|;&]*\s(?:[a-z]:[\\/]?|~|\.\.|\$env:\w+)(?:[\s\\/]|$)/i,
    reason: 'it deletes files outside the worktree',
  },
  { label: 'npm publish, cargo publish', pattern: /\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/i, reason: 'it publishes a package' },
  { label: 'shutdown, mkfs, diskpart', pattern: /\b(?:shutdown|reboot|halt|poweroff|mkfs(?:\.\w+)?|diskpart|format-volume)\b/i, reason: 'it affects the whole computer' },
  { label: 'format C:', pattern: /\bformat\s+[a-z]:/i, reason: 'it affects the whole computer' },
  { label: 'dd of=…', pattern: /\bdd\s+[^|;&]*\bof=/i, reason: 'it writes raw disk data' },
  { label: 'fork bombs', pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/, reason: 'it would exhaust the computer' },
  { label: 'sudo, runas', pattern: /\b(?:sudo|doas|runas)\b/i, reason: 'it asks for administrator rights' },
  { label: 'chmod -R … /', pattern: /\bchmod\s+(?:-\S+\s+)*-\S*R\S*\s+\S+\s+\/(?:\s|$)/, reason: 'it changes permissions across the computer' },
];

function escapeWords(text: string): string {
  return text.trim().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
}

/**
 * Why `command` is refused, or null when it may run (subject to approval).
 * User entries match as whole words anywhere in the command, so `docker`
 * also refuses `npm test && docker run`.
 */
export function blockedReason(command: string, extra: string[]): string | null {
  for (const rule of BUILT_IN_BLOCKS) {
    if (rule.pattern.test(command)) return rule.reason;
  }
  for (const entry of extra) {
    const words = escapeWords(entry);
    if (!words) continue;
    if (new RegExp(`(?:^|[^\\w-])${words}(?:$|[^\\w-])`, 'i').test(command)) return `this project blocks "${entry.trim()}"`;
  }
  return null;
}

// ── Verification ──────────────────────────────────────────────────────────────

const VERIFY_WORDS =
  /\b(?:test|tests|check|typecheck|type-check|lint|tsc|vitest|jest|mocha|pytest|unittest|tox|phpunit|rspec|ctest|go\s+(?:test|vet)|cargo\s+(?:test|check|clippy)|gradle\w*\s+(?:test|check)|mvn\w*\s+(?:test|verify)|dotnet\s+test|node\s+--test)\b/i;

/** Whether a command looks like one that checks the work (tests, types, lint). */
export function isVerifyCommand(command: string): boolean {
  return VERIFY_WORDS.test(command) && !/\b(?:install|add|init|create|new)\b/i.test(command.split(/\s+/).slice(0, 3).join(' '));
}

export function sameCommand(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ');
  return norm(a) === norm(b);
}

/** The verify command: the configured one, else the most used passing check command. */
export function pickVerifyCommand(configured: string, known: string[]): string {
  if (configured.trim()) return configured.trim();
  return known.find((c) => isVerifyCommand(c)) ?? '';
}

// ── Secrets in diffs ──────────────────────────────────────────────────────────

const SECRET_PATTERNS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'private key', pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { kind: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { kind: 'API key', pattern: /\bsk-(?:proj-|ant-|live_|test_)?[A-Za-z0-9_-]{24,}/ },
  { kind: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'Stripe key', pattern: /\b(?:rk|sk)_live_[A-Za-z0-9]{20,}/ },
  {
    kind: 'hard-coded credential',
    pattern: /\b(?:api[_-]?key|secret|token|passw(?:or)?d|client[_-]?secret|access[_-]?key)\b["']?\s*[:=]\s*["'][^"'\s]{16,}["']/i,
  },
];

export interface SecretFinding {
  file: string;
  line: number;
  kind: string;
}

/** Credentials on the added lines of a unified diff (`git diff` output). */
export function scanDiffForSecrets(diff: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  let file = '';
  let line = 0;
  for (const text of diff.split('\n')) {
    if (text.startsWith('+++ ')) {
      file = text.slice(4).replace(/^b\//, '').trim();
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (text.startsWith('+')) {
      const added = text.slice(1);
      const hit = SECRET_PATTERNS.find((p) => p.pattern.test(added));
      if (hit && file !== '/dev/null') findings.push({ file, line, kind: hit.kind });
      line++;
    } else if (!text.startsWith('-')) {
      line++;
    }
    if (findings.length >= 20) break;
  }
  return findings;
}
