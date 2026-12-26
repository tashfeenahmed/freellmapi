import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import spawn from 'cross-spawn';

// What the setup MCP does to the computer: open a page, look for Docker, run
// the published installer. Kept apart so tests can replace it.

export interface InstallJob {
  state: 'running' | 'done' | 'failed';
  url: string;
  /** The installer's last lines. */
  log: string[];
}

/** The settings the Docker installer saved, which an update must keep. */
export interface DockerInstall { port: number; hostBind: string }

export interface System {
  platform: NodeJS.Platform;
  homeDir: string;
  openUrl(url: string): Promise<boolean>;
  containerEngine(): Promise<'docker' | 'podman' | 'not_running' | 'missing'>;
  portInUse(port: number): Promise<boolean>;
  dockerInstall(): DockerInstall | undefined;
  startInstaller(port: number, hostBind: string): Promise<InstallJob>;
}

/** Run a command quietly. Resolves to its exit code, or null if it could not
 *  start or took too long. */
function run(command: string, args: string[], timeoutMs: number): Promise<number | null> {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => { child.kill(); resolve(null); }, timeoutMs);
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
}

async function openUrl(url: string): Promise<boolean> {
  if (process.env.FREELLMAPI_NO_BROWSER || !/^https?:\/\//.test(url)) return false;
  // rundll32 rather than `start`, which would hand the URL's & to cmd.
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] as const
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] as const
      : ['xdg-open', [url]] as const;
  return await run(command, [...args], 5_000) === 0;
}

async function containerEngine(): Promise<'docker' | 'podman' | 'not_running' | 'missing'> {
  let installed = false;
  for (const engine of process.platform === 'win32' ? ['docker'] as const : ['docker', 'podman'] as const) {
    if (await run(engine, ['--version'], 10_000) !== 0) continue;
    installed = true;
    if (await run(engine, ['info'], 15_000) === 0) return engine;
    // The installer picks Docker whenever it is there, so do not look past it.
    break;
  }
  return installed ? 'not_running' : 'missing';
}

function portInUse(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port, timeout: 1_500 });
    const done = (used: boolean) => { socket.destroy(); resolve(used); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function readDockerInstall(directory: string): DockerInstall | undefined {
  let env: string;
  try { env = fs.readFileSync(path.join(directory, '.env'), 'utf8'); } catch { return undefined; }
  const value = (name: string) => new RegExp(`^${name}=["']?([^"'\\s#]+)`, 'm').exec(env)?.[1];
  return { port: Number(value('PORT')) || 3001, hostBind: value('HOST_BIND') ?? '127.0.0.1' };
}

export const INSTALLER_URL = process.platform === 'win32'
  ? 'https://freellmapi.co/install.ps1'
  : 'https://freellmapi.co/install.sh';

async function startInstaller(port: number, hostBind: string): Promise<InstallJob> {
  const response = await fetch(INSTALLER_URL, { signal: AbortSignal.timeout(20_000) });
  const script = await response.text();
  // A captive portal or an error page must not reach the shell.
  if (!response.ok || !script.includes('ghcr.io/tashfeenahmed/freellmapi')) {
    throw new Error(`Could not download the installer from ${INSTALLER_URL}. Check the connection and try again.`);
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-install-'));
  const windows = process.platform === 'win32';
  const file = path.join(directory, windows ? 'install.ps1' : 'install.sh');
  fs.writeFileSync(file, script, { mode: 0o600 });

  // Detached, with its output in a file: closing the agent halfway must not
  // stop the installation.
  const logFile = path.join(directory, 'install.log');
  const log = fs.openSync(logFile, 'w', 0o600);
  const child = spawn(
    windows ? 'powershell' : 'bash',
    windows ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file] : [file],
    { stdio: ['ignore', log, log], detached: true, env: { ...process.env, PORT: String(port), HOST_BIND: hostBind }, windowsHide: true },
  );
  fs.closeSync(log);
  child.unref();
  const job: InstallJob = { state: 'running', url: `http://127.0.0.1:${port}`, log: [] };
  const finish = (state: 'done' | 'failed', extra: string[] = []) => {
    if (job.state !== 'running') return;
    job.log = [...lastLines(logFile), ...extra];
    job.state = state;
    fs.rmSync(directory, { recursive: true, force: true });
  };
  child.once('error', error => finish('failed', [error.message]));
  child.once('exit', code => finish(code === 0 ? 'done' : 'failed'));
  return job;
}

export function lastLines(file: string, count = 15): string[] {
  try {
    return fs.readFileSync(file, 'utf8')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;]*m/g, '')
      .split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-count);
  } catch {
    return [];
  }
}

export const realSystem: System = {
  platform: process.platform,
  homeDir: os.homedir(),
  openUrl,
  containerEngine,
  portInUse,
  dockerInstall: () => readDockerInstall(process.env.FREELLMAPI_DIR || path.join(os.homedir(), 'freellmapi')),
  startInstaller,
};
