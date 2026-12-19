// Electron wiring for the dashboard health checks in dashboard-health.ts (#2477).
import fs from 'node:fs';
import path from 'node:path';
import { dialog, type BrowserWindow } from 'electron';
import { loadConfig } from './config.js';
import { dt, normalizeLocale } from './i18n.js';
import { logFilePath, openLogsFolder } from './logger.js';
import {
  BOOT_PROBE_DELAY_MS,
  MOUNT_PROBE_SCRIPT,
  isBlankDashboard,
  isMainFrameLoadFailure,
  isRendererLost,
  nextRecovery,
  referencedAssets,
  shouldLogConsoleMessage,
} from './dashboard-health.js';

let clientDistDir: string | null = null;

/** Files index.html needs that are not on disk (index.html itself included). */
function missingDashboardFiles(clientDist: string): string[] {
  let html: string;
  try {
    html = fs.readFileSync(path.join(clientDist, 'index.html'), 'utf8');
  } catch {
    return ['index.html'];
  }
  return referencedAssets(html).filter((rel) => !fs.existsSync(path.join(clientDist, rel)));
}

function reportMissingFiles(): void {
  if (!clientDistDir) return;
  try {
    const missing = missingDashboardFiles(clientDistDir);
    if (missing.length === 0) return;
    console.warn(
      `[dashboard] ${missing.length} dashboard file(s) missing from ${clientDistDir}: ${missing.join(', ')}. ` +
        'Reinstall FreeLLMAPI; if they go missing again, check the antivirus quarantine.',
    );
  } catch {
    // a diagnostic must never be the thing that breaks startup
  }
}

/** Call once at startup with the folder the server serves the dashboard from. */
export function checkDashboardFiles(clientDist: string): void {
  clientDistDir = clientDist;
  reportMissingFiles();
}

/**
 * Watch one dashboard window: log its console errors, and recover from a blank
 * page, a failed load or a lost renderer instead of leaving the window black.
 */
export function watchDashboardHealth(win: BrowserWindow): void {
  const wc = win.webContents;
  let attempts = 0;
  let consoleErrors = 0;
  let probe: ReturnType<typeof setTimeout> | null = null;
  let asking = false;
  // One recovery per page load: a failed load can also report a blank page or
  // a lost renderer, and that is still one failure, not two.
  let loadSeq = 0;
  let recoveredSeq = -1;

  const alive = () => !win.isDestroyed() && !wc.isDestroyed();

  async function clearCachesAndReload(): Promise<void> {
    try {
      await wc.session.clearCache();
      await wc.session.clearCodeCaches({});
    } catch (err) {
      console.warn('[dashboard] could not clear the browser cache:', err);
    }
    if (alive()) wc.reloadIgnoringCache();
  }

  async function tellUser(): Promise<void> {
    if (asking || !alive()) return;
    asking = true;
    const locale = normalizeLocale(loadConfig().locale);
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'FreeLLMAPI',
      message: dt(locale, 'dashboardNotLoaded'),
      detail: dt(locale, 'dashboardNotLoadedDetail', { path: logFilePath() }),
      buttons: [dt(locale, 'openLogs'), dt(locale, 'tryAgain'), dt(locale, 'close')],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    asking = false;
    if (response === 0) openLogsFolder();
    if (response === 1) {
      attempts = 0;
      void clearCachesAndReload();
    }
  }

  function recover(why: string): void {
    if (!alive() || recoveredSeq === loadSeq) return;
    recoveredSeq = loadSeq;
    const action = nextRecovery(attempts);
    attempts += 1;
    reportMissingFiles();
    if (action === 'clear-cache-and-reload') {
      console.warn(`[dashboard] ${why}; clearing the browser cache and reloading`);
      void clearCachesAndReload();
    } else {
      console.warn(`[dashboard] ${why} again after a reload; see the errors above`);
      void tellUser();
    }
  }

  wc.on('console-message', (details) => {
    if (!shouldLogConsoleMessage(details.level, consoleErrors)) return;
    consoleErrors += 1;
    const where = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : '';
    console.warn(`[dashboard] console error: ${details.message}${where}`);
  });

  wc.on('did-start-loading', () => {
    loadSeq += 1;
    consoleErrors = 0;
    if (probe) clearTimeout(probe);
    probe = null;
  });

  wc.on('did-finish-load', () => {
    if (probe) clearTimeout(probe);
    probe = setTimeout(async () => {
      probe = null;
      if (!alive()) return;
      let rootChildren: unknown;
      try {
        rootChildren = await wc.executeJavaScript(MOUNT_PROBE_SCRIPT, true);
      } catch {
        rootChildren = undefined;
      }
      if (!alive()) return;
      if (isBlankDashboard(rootChildren)) recover('the dashboard page loaded but the app did not start');
      else attempts = 0;
    }, BOOT_PROBE_DELAY_MS);
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrameLoadFailure(errorCode, isMainFrame)) return;
    recover(`the dashboard failed to load ${validatedURL} (${errorCode} ${errorDescription})`);
  });

  wc.on('render-process-gone', (_event, details) => {
    if (!isRendererLost(details.reason)) return;
    recover(`the dashboard renderer stopped (reason=${details.reason}, exit_code=${details.exitCode})`);
  });

  wc.on('unresponsive', () => console.warn('[dashboard] the dashboard page is not responding'));
  wc.on('responsive', () => console.log('[dashboard] the dashboard page is responding again'));

  win.on('closed', () => {
    if (probe) clearTimeout(probe);
    probe = null;
  });
}
