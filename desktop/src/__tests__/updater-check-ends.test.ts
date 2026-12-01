// #2168: the Updates dialog showed "Checking…" with nothing left to end it.
// The dialog spins while the updater state is 'idle' or 'checking', so a check
// that settles must never leave the state there. electron-updater resolves
// checkForUpdates() with null and emits no event at all when it considers
// itself inactive (AppUpdater.isUpdaterActive), and a check can in principle
// settle without its closing event; both now land in the error state with the
// retry affordance instead of leaving the spinner up.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { events, autoUpdater } = vi.hoisted(() => {
  const events = new Map<string, (...args: unknown[]) => void>();
  const autoUpdater = {
    netSession: { setProxy: async () => {} } as { setProxy?: (cfg: unknown) => Promise<void> },
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => { events.set(name, fn); return autoUpdater; }),
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { events, autoUpdater };
});

vi.mock('electron', () => ({
  app: { getVersion: () => '0.0.0', getName: () => 'FreeLLMAPI', isReady: () => true, on: vi.fn(), whenReady: vi.fn(() => Promise.resolve()) },
  BrowserWindow: { fromWebContents: vi.fn(() => null), getAllWindows: vi.fn(() => []) },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  Notification: class { show() {} },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

import { checkForUpdates, getUpdateState, initUpdater } from '../updater.js';

describe('an update check always ends the checking state (#2168)', () => {
  beforeEach(() => {
    // A dev build only gets an updater when a test feed is configured.
    process.env.FREEAPI_UPDATE_FEED = 'http://127.0.0.1:8099/';
    initUpdater({
      autoCheckEnabled: () => false,
      backupBeforeUpdate: () => null,
      getLocale: () => 'en',
      outboundProxyUrl: () => '',
    });
  });
  afterEach(() => {
    delete process.env.FREEAPI_UPDATE_FEED;
    vi.clearAllMocks();
  });

  it('a check that resolves without any event is an error, not a spinner', async () => {
    // What electron-updater does when it considers itself inactive.
    autoUpdater.checkForUpdates.mockResolvedValue(null as never);
    const result = await checkForUpdates();
    expect(result.phase).toBe('error');
    expect(getUpdateState().phase).toBe('error');
  });

  it('a check that settles after "checking" with no closing event is an error', async () => {
    autoUpdater.checkForUpdates.mockImplementation(async () => {
      events.get('checking-for-update')?.();
      return null as never;
    });
    const result = await checkForUpdates();
    expect(result.phase).toBe('error');
    if (result.phase === 'error') expect(result.during).toBe('check');
  });

  it('keeps the answer of a check that did end with an event', async () => {
    autoUpdater.checkForUpdates.mockImplementation(async () => {
      events.get('checking-for-update')?.();
      events.get('update-available')?.({ version: '9.9.9' });
      return {} as never;
    });
    const result = await checkForUpdates();
    expect(result).toEqual({ phase: 'available', version: '9.9.9' });
  });
});
