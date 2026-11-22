/**
 * Build the environment for agent-run shell commands. Only an allowlist of
 * harmless system variables is passed through, so freellmapi's own secrets and
 * settings (encryption key, DB path, provider API keys, ...) never reach them.
 * Keys are matched case-insensitively (Windows uses `Path`, `SystemRoot`, ...)
 * and keep their original case.
 */
const ALLOWED_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'COMMONPROGRAMFILES',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ',
]);

export function buildCommandEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_KEYS.has(upper) || upper.startsWith('LC_')) env[key] = value;
  }
  return env;
}
