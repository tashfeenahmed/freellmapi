// #2387: a downloaded update also installs on an ordinary quit
// (autoInstallOnAppQuit). The 'before-quit' handler takes the pre-update
// backup for that path, but a backup that threw only logged a warning and the
// install went ahead anyway. A quit after a failed Restart-button backup also
// installed, because before-quit skips the backup once the phase is 'error'.
// Neither path may install without a backup.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { events, appEvents, autoUpdater } = vi.hoisted(() => {
  const events = new Map<string, (...args: unknown[]) => void>();
  const appEvents = new Map<string, (...args: unknown[]) => void>();
  const autoUpdater = {
    autoInstallOnAppQuit: false,
    netSession: { setProxy: async () => {} },
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => { events.set(name, fn); return autoUpdater; }),
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { events, appEvents, autoUpdater };
});

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.0.0',
    getName: () => 'FreeLLMAPI',
    isReady: () => true,
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => { appEvents.set(name, fn); }),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  BrowserWindow: { fromWebContents: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  Notification: class { static isSupported() { return false; } show() {} },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

// Each test gets a fresh updater module, so the "already backed up" flag from
// one test cannot leak into the next.
async function start(backupBeforeUpdate: () => string | null) {
  vi.resetModules();
  const updater = await import('../updater.js');
  updater.initUpdater({
    autoCheckEnabled: () => false,
    backupBeforeUpdate,
    getLocale: () => 'en',
    outboundProxyUrl: () => '',
  });
  return updater;
}

function downloadAndQuit(): void {
  events.get('update-downloaded')?.({ version: '9.9.9' });
  appEvents.get('before-quit')?.();
}

describe('the quit-time install needs the same backup as the Restart button (#2387)', () => {
  beforeEach(() => {
    // A dev build only gets an updater when a test feed is configured.
    process.env.FREEAPI_UPDATE_FEED = 'http://127.0.0.1:8099/';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.FREEAPI_UPDATE_FEED;
    events.clear();
    appEvents.clear();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('turns the quit-time install off when the backup throws', async () => {
    const backup = vi.fn((): string | null => { throw new Error('ENOSPC: no space left on device'); });
    const updater = await start(backup);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    downloadAndQuit();
    expect(updater.getUpdateState().phase).toBe('ready');
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('keeps the quit-time install on when the backup succeeds', async () => {
    const backup = vi.fn(() => 'freeapi-backup.db');
    await start(backup);
    downloadAndQuit();
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it('keeps the quit-time install off after the Restart button backup fails', async () => {
    const backup = vi.fn((): string | null => { throw new Error('ENOSPC: no space left on device'); });
    const updater = await start(backup);
    events.get('update-downloaded')?.({ version: '9.9.9' });
    const result = await updater.installUpdate();
    expect(result.phase).toBe('error');
    appEvents.get('before-quit')?.();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('does not back up twice after the Restart button already did', async () => {
    const backup = vi.fn(() => 'freeapi-backup.db');
    const updater = await start(backup);
    events.get('update-downloaded')?.({ version: '9.9.9' });
    await updater.installUpdate();
    appEvents.get('before-quit')?.();
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });
});
