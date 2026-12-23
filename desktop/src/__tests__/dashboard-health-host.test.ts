import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The event wiring around dashboard-health.ts. Each case here is one a real
// Electron run showed to leave the window black with nothing in the log (#2567).

const showMessageBox = vi.fn(async () => ({ response: 2 }));
vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent', getGPUFeatureStatus: () => ({}), isHardwareAccelerationEnabled: () => true },
  dialog: { showMessageBox },
  shell: {},
}));

const { watchDashboardHealth } = await import('../dashboard-health-host.js');
const { BOOT_PROBE_DELAY_MS, LOAD_DEADLINE_MS, PROBE_TIMEOUT_MS } = await import('../dashboard-health.js');

const healthy = { rootChildren: 1, visible: true, painted: true, pending: [] };
const empty = { ...healthy, rootChildren: 0, pending: ['/assets/index-a.css'] };

function openWindow(answer: () => Promise<unknown>) {
  const calls: string[] = [];
  const wc = Object.assign(new EventEmitter(), {
    session: { clearCache: async () => {}, clearCodeCaches: async () => {} },
    mainFrame: { executeJavaScript: vi.fn(answer) },
    isDestroyed: () => false,
    capturePage: async () => ({ isEmpty: () => true }),
    stop: () => calls.push('stop'),
    forcefullyCrashRenderer: () => {
      calls.push('crash');
      setTimeout(() => wc.emit('render-process-gone', {}, { reason: 'killed', exitCode: 2 }), 10);
    },
    reloadIgnoringCache: () => { calls.push('reload'); navigate(); },
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
  });
  const navigate = (isSameDocument = false) => wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument });
  watchDashboardHealth(win as never);
  navigate();
  return { wc, calls, navigate };
}

describe('dashboard window watch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    showMessageBox.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('recovers when the load never ends, then tells the user', async () => {
    const { wc, calls } = openWindow(async () => empty);
    wc.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
    expect(calls).toEqual(['stop', 'reload']);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('/assets/index-a.css'));
    // The stopped page still reports the end of its load; that is not the new page's.
    wc.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS - 1);
    expect(showMessageBox).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(showMessageBox).toHaveBeenCalledTimes(1);
  });

  it('does not stop a window that has no page yet, or its reload has nothing to load', async () => {
    const { calls } = openWindow(async () => empty);
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
    expect(calls).toEqual(['reload']);
  });

  it('ends a page that does not answer, and counts that as one failure', async () => {
    const { wc, calls } = openWindow(() => new Promise(() => {}));
    wc.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS + PROBE_TIMEOUT_MS + 10);
    expect(calls).toEqual(['crash', 'stop', 'reload']);
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it('still checks a page whose app changes its route right after the load', async () => {
    const { wc, navigate, calls } = openWindow(async () => healthy);
    wc.emit('did-navigate');
    wc.emit('did-finish-load');
    wc.emit('did-start-loading');
    navigate(true);
    await vi.advanceTimersByTimeAsync(BOOT_PROBE_DELAY_MS);
    expect(wc.mainFrame.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });
});
