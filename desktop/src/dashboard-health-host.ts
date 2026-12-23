// Electron wiring for the dashboard health checks in dashboard-health.ts (#2477).
import fs from 'node:fs';
import path from 'node:path';
import { app, dialog, type BrowserWindow } from 'electron';
import { loadConfig } from './config.js';
import { restartWithoutGpu } from './gpu-recovery-host.js';
import { dt, normalizeLocale } from './i18n.js';
import { logFilePath, openLogsFolder } from './logger.js';
import {
  BOOT_PROBE_DELAY_MS,
  LOAD_DEADLINE_MS,
  PAGE_PROBE_SCRIPT,
  PROBE_TIMEOUT_MS,
  RELOAD_DEADLINE_MS,
  findProblem,
  isBlankPicture,
  isMainFrameLoadFailure,
  isRendererLost,
  nextRecovery,
  referencedAssets,
  shouldLogConsoleMessage,
  type PageProbe,
  type Problem,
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

/** null when `work` fails or gets no answer in time: a stuck page never settles it. */
function orNull<T>(work: () => Promise<T>): Promise<T | null> {
  return Promise.race([
    Promise.resolve().then(work).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)),
  ]);
}

/** Call once at startup with the folder the server serves the dashboard from. */
export function checkDashboardFiles(clientDist: string): void {
  clientDistDir = clientDist;
  reportMissingFiles();
}

/**
 * Watch one dashboard window: log its console errors, and recover from a blank
 * page, a failed or stuck load or a lost renderer instead of leaving the window
 * black.
 */
export function watchDashboardHealth(win: BrowserWindow): void {
  const wc = win.webContents;
  let attempts = 0;
  let consoleErrors = 0;
  let probe: ReturnType<typeof setTimeout> | null = null;
  let asking: AbortController | null = null;
  // One recovery per page load: a failed load can also report a blank page or
  // a lost renderer, and that is still one failure, not two.
  let loadSeq = 0;
  let recoveredSeq = -1;
  let committed = false;
  let loadFinished = false;
  let notResponding = false;

  const alive = () => !win.isDestroyed() && !wc.isDestroyed();

  async function clearCachesAndReload(): Promise<void> {
    try {
      await wc.session.clearCache();
      await wc.session.clearCodeCaches({});
    } catch (err) {
      console.warn('[dashboard] could not clear the browser cache:', err);
    }
    if (!alive()) return;
    if (notResponding) {
      // A page stuck in a script would block its own reload. Wait for the exit,
      // so it is not taken for a crash of the reloaded page.
      const gone = new Promise<void>((resolve) => wc.once('render-process-gone', () => resolve()));
      wc.forcefullyCrashRenderer();
      await orNull(() => gone);
      if (!alive()) return;
    }
    // Stuck files hold all six connections Chromium allows per host, and the
    // reload would wait behind them forever. (Before the first commit there is
    // no page to stop, and stopping would leave nothing to reload.)
    if (committed) wc.stop();
    wc.reloadIgnoringCache();
  }

  async function tellUser(noPicture: boolean): Promise<void> {
    if (asking || !alive()) return;
    asking = new AbortController();
    const locale = normalizeLocale(loadConfig().locale);
    const offerNoGpu = noPicture && process.platform === 'win32' && app.isHardwareAccelerationEnabled();
    const { response } = await dialog.showMessageBox(win, {
      signal: asking.signal,
      type: 'warning',
      title: 'FreeLLMAPI',
      message: dt(locale, noPicture ? 'dashboardNoPicture' : 'dashboardNotLoaded'),
      detail: dt(locale, 'dashboardNotLoadedDetail', { path: logFilePath() }),
      buttons: [dt(locale, 'openLogs'), dt(locale, 'tryAgain'), dt(locale, 'close'),
        ...(offerNoGpu ? [dt(locale, 'restartWithoutGpu')] : [])],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    asking = null;
    if (response === 0) openLogsFolder();
    if (response === 1) {
      attempts = 0;
      void clearCachesAndReload();
    }
    if (response === 3) restartWithoutGpu();
  }

  function recover(why: string, kind?: Problem['kind']): void {
    if (!alive() || recoveredSeq === loadSeq) return;
    recoveredSeq = loadSeq;
    const action = nextRecovery(attempts);
    attempts += 1;
    notResponding = kind === 'not-responding';
    reportMissingFiles();
    if (action === 'clear-cache-and-reload') {
      console.warn(`[dashboard] ${why}; clearing the browser cache and reloading`);
      void clearCachesAndReload();
    } else {
      console.warn(`[dashboard] ${why} again after a reload; see the errors above`);
      // A stuck GPU process also stops the page from answering.
      void tellUser(kind === 'no-picture' || kind === 'not-responding');
    }
  }

  wc.on('console-message', (details) => {
    if (!shouldLogConsoleMessage(details.level, consoleErrors)) return;
    consoleErrors += 1;
    const where = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : '';
    console.warn(`[dashboard] console error: ${details.message}${where}`);
  });

  /** Whether the window is one flat colour, or null when that cannot be told. */
  async function pictureIsBlank(): Promise<boolean | null> {
    if (!win.isVisible() || win.isMinimized()) return null;
    const image = await orNull(() => wc.capturePage());
    return image && !image.isEmpty() ? isBlankPicture(image.toBitmap()) : null;
  }

  async function check(): Promise<void> {
    const seq = loadSeq;
    if (!alive()) return;
    // Not wc.executeJavaScript: that one waits for the load to end first.
    const page = await orNull(() => wc.mainFrame.executeJavaScript(PAGE_PROBE_SCRIPT) as Promise<PageProbe>);
    const wantsPicture = page ? page.visible && page.rootChildren > 0 : loadFinished;
    const blank = alive() && wantsPicture ? await pictureIsBlank() : null;
    if (!alive() || seq !== loadSeq) return;
    // A loaded page that shows its picture is only busy, for example with an
    // open confirm() question. A reload would lose what the user typed.
    if (!page && loadFinished && (blank === false || !win.isVisible() || win.isMinimized())) {
      checkIn(BOOT_PROBE_DELAY_MS);
      return;
    }
    const problem = findProblem(page, loadFinished, blank);
    if (problem?.kind !== 'not-loaded') {
      console.log(
        `[dashboard] window check: painted=${page?.painted}, blank=${blank}, visible=${page?.visible}, ` +
          `gpu_compositing=${app.getGPUFeatureStatus().gpu_compositing}`,
      );
    }
    if (problem) recover(problem.why, problem.kind);
    else {
      attempts = 0;
      // It loaded after all: take the "did not load" question away.
      asking?.abort();
    }
  }

  function checkIn(ms: number): void {
    if (probe) clearTimeout(probe);
    probe = setTimeout(() => void check(), ms);
  }

  // Not did-start-loading: the app's own route changes fire that one too, and
  // each cancelled the check of a page that had just loaded.
  wc.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    loadSeq += 1;
    consoleErrors = 0;
    committed = false;
    loadFinished = false;
    checkIn(attempts === 0 ? LOAD_DEADLINE_MS : RELOAD_DEADLINE_MS);
  });

  wc.on('did-navigate', () => {
    committed = true;
  });

  wc.on('did-finish-load', () => {
    // A reload ends the load of the page it replaces: not the new page's event.
    if (!committed) return;
    loadFinished = true;
    checkIn(BOOT_PROBE_DELAY_MS);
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
