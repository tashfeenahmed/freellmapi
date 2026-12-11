// #2387: a quit-time update can install without its backup. The 'before-quit'
// handler takes the pre-install backup like the Restart button does, but when
// the backup throws (a full disk, a locked database) it only logged a warning
// and electron-updater still installed on quit because autoInstallOnAppQuit
// stayed on. On Windows and Linux BaseUpdater reads the flag in its 'quit'
// handler, so turning it off there stops the install; macOS (Squirrel.Mac)
// reads it once at download time instead, so there the backup runs in the
// 'update-downloaded' handler and a failure keeps the install from being
// armed.
import { describe, expect, it, vi, afterEach } from 'vitest';

const { appEvents, upEvents, autoUpdater } = vi.hoisted(() => {
  const appEvents = new Map<string, (...args: unknown[]) => void>();
  const upEvents = new Map<string, (...args: unknown[]) => void>();
  const autoUpdater = {
    autoInstallOnAppQuit: true,
    netSession: { setProxy: async () => {} },
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => { upEvents.set(name, fn); return autoUpdater; }),
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { appEvents, upEvents, autoUpdater };
});

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.0.0',
    getName: () => 'FreeLLMAPI',
    isReady: () => true,
    isPackaged: true,
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => { appEvents.set(name, fn); }),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  Notification: Object.assign(class { show() {} }, { isSupported: () => true }),
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

const realPlatform = process.platform;

/** Reset the mocked electron-updater flag and event maps and hand out a fresh
 *  module: the updater keeps its state in module-level variables (state,
 *  backedUp), and the quit-time tests below move that state in different
 *  directions. `platform` pins the test to one branch of the updater — the
 *  quit-handler tests must not pass on a macOS runner through the darwin
 *  download-time branch instead. */
async function freshUpdater(backupBeforeUpdate: () => string | null, platform: NodeJS.Platform = 'linux') {
  vi.resetModules();
  autoUpdater.autoInstallOnAppQuit = true;
  appEvents.clear();
  upEvents.clear();
  Object.defineProperty(process, 'platform', { value: platform });
  const mod = await import('../updater.js');
  process.env.FREEAPI_UPDATE_FEED = 'http://127.0.0.1:8099/';
  mod.initUpdater({
    autoCheckEnabled: () => false,
    backupBeforeUpdate,
    getLocale: () => 'en',
    outboundProxyUrl: () => '',
  });
}

afterEach(() => {
  delete process.env.FREEAPI_UPDATE_FEED;
  Object.defineProperty(process, 'platform', { value: realPlatform });
  vi.clearAllMocks();
});

describe('the quit-time install never runs without its backup (#2387)', () => {
  it('turns autoInstallOnAppQuit off when the quit-time backup throws', async () => {
    await freshUpdater(() => { throw new Error('ENOSPC: no space left on device'); }, 'linux');
    // A downloaded update puts the updater in 'ready', the phase before-quit
    // installs from.
    upEvents.get('update-downloaded')?.({ version: '9.9.9' });
    appEvents.get('before-quit')?.();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('keeps autoInstallOnAppQuit on when the backup succeeds', async () => {
    await freshUpdater(() => 'backup-1.db', 'linux');
    upEvents.get('update-downloaded')?.({ version: '9.9.9' });
    appEvents.get('before-quit')?.();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it('leaves the quit install alone when no update is ready', async () => {
    const backup = vi.fn(() => 'backup-1.db');
    await freshUpdater(backup, 'linux');
    upEvents.get('update-not-available')?.();
    appEvents.get('before-quit')?.();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    expect(backup).not.toHaveBeenCalled();
  });

  it('backs up at download time on macOS and disarms the install when it throws', async () => {
    const backup = vi.fn(() => { throw new Error('ENOSPC: no space left on device'); });
    await freshUpdater(backup, 'darwin');
    // MacUpdater reads autoInstallOnAppQuit right after dispatching this
    // event, so the backup has to happen here.
    upEvents.get('update-downloaded')?.({ version: '9.9.9' });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('keeps the macOS quit install armed and backs up afresh on the quitting quit', async () => {
    const backup = vi.fn(() => 'backup-1.db');
    await freshUpdater(backup, 'darwin');
    upEvents.get('update-downloaded')?.({ version: '9.9.9' });
    // The download-time copy only decides whether Squirrel gets armed.
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    // The quit that installs takes a fresh backup, so data written between
    // the download and the quit is saved too.
    appEvents.get('before-quit')?.();
    expect(backup).toHaveBeenCalledTimes(2);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });
});
