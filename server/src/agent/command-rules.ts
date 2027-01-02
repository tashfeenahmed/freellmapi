// "Always allow" rules for agent commands. A rule is a command prefix such as
// `npm test` or `git status`. A rule never lets through a command that chains,
// pipes, redirects or substitutes, since `npm test && rm -rf ~` starts with an
// allowed prefix too.

/** Read-only commands that never need the user's approval inside the worktree. */
export const BUILT_IN_SAFE_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'git rev-parse',
  'git ls-files',
  'ls',
  'pwd',
  'node --version',
  'npm --version',
  'python --version',
];

const CHAIN_PATTERN = /&&|\|\||;|\||>|<|`|\$\(|\r|\n|&\s*$/;

export function isCompoundCommand(command: string): boolean {
  return CHAIN_PATTERN.test(command);
}

/**
 * The prefix an "Always allow" button offers: the program plus its
 * subcommand when there is one (`npm test`, `git status`, `npx vitest`), else
 * just the program (`ls`).
 */
export function commandPrefix(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';
  const [program, second] = tokens;
  if (second && /^[a-zA-Z][\w:.@/-]*$/.test(second) && !second.includes('/')) return `${program} ${second}`;
  return program;
}

function normalize(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/** Whether `command` is covered by one of `prefixes` (or the built-in read-only list). */
export function isAllowedByRules(command: string, prefixes: string[], includeBuiltIns = true): boolean {
  if (isCompoundCommand(command)) return false;
  const cmd = normalize(command);
  const all = includeBuiltIns ? [...BUILT_IN_SAFE_PREFIXES, ...prefixes] : prefixes;
  return all.some((p) => {
    const prefix = normalize(p);
    return prefix !== '' && (cmd === prefix || cmd.startsWith(`${prefix} `));
  });
}
