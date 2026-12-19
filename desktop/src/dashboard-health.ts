// Dashboard window health checks (#2477).
//
// A Windows user saw the dashboard window open completely black on every
// launch, while the tray's compact panel kept working. Their screenshot shows
// the window title "FreeLLMAPI · Unified LLM Router" (the <title> of the
// dashboard's index.html) over a plain #121212 page. #121212 is the colour
// Chromium paints a `color-scheme: dark` page that has no stylesheet: the HTML
// and its inline theme script ran, but none of the /assets CSS or JS did. A
// missing asset gives exactly that picture, because the server's SPA fallback
// answers it with index.html and Chromium refuses that as a script or a
// stylesheet. Until now the window stayed black with nothing in the log.
//
// So the window now:
//   - copies the page's console errors into freeapi.log,
//   - checks shortly after each load that the React app mounted,
//   - on a blank page, a failed load or a lost renderer: clears the HTTP and
//     code caches and reloads once,
//   - if that does not help either, tells the user where the log is.
//
// Kept free of electron imports so the decisions are unit-tested on any OS.

/** How long after 'did-finish-load' the app must have mounted. */
export const BOOT_PROBE_DELAY_MS = 5_000;

/** Console errors copied to the log per page load, so a noisy page cannot fill it. */
export const MAX_LOGGED_CONSOLE_ERRORS = 20;

/** Chromium's net::ERR_ABORTED: a load replaced by another one, not a failure. */
export const ERR_ABORTED = -3;

/**
 * Runs in the page. The client renders into #root, and its auth gate always
 * renders something (a spinner at least), so an empty #root after the load
 * event means the app bundle never ran.
 */
export const MOUNT_PROBE_SCRIPT =
  "(() => { const r = document.getElementById('root'); return r ? r.childElementCount : -1; })()";

/** The probe's answer means the app did not mount. */
export function isBlankDashboard(rootChildren: unknown): boolean {
  return typeof rootChildren !== 'number' || rootChildren <= 0;
}

/** A main-frame load error worth recovering from. */
export function isMainFrameLoadFailure(errorCode: number, isMainFrame: boolean): boolean {
  return isMainFrame && errorCode !== ERR_ABORTED;
}

/** A renderer that went away and left the window with nothing to show. */
export function isRendererLost(reason: string): boolean {
  return reason !== 'clean-exit';
}

export function shouldLogConsoleMessage(level: string, loggedSoFar: number): boolean {
  return level === 'error' && loggedSoFar < MAX_LOGGED_CONSOLE_ERRORS;
}

export type RecoveryAction = 'clear-cache-and-reload' | 'tell-user';

/**
 * One automatic attempt per window: clear the caches and reload. Clearing the
 * caches cannot touch keys or settings (those live in freeapi.db and
 * config.json, not in Chromium's cache), so it is safe to do unasked. A second
 * failure is not something a reload fixes, so the user hears about it.
 */
export function nextRecovery(attemptsSoFar: number): RecoveryAction {
  return attemptsSoFar < 1 ? 'clear-cache-and-reload' : 'tell-user';
}

/**
 * The same-origin files index.html loads (script src, link href), as paths
 * relative to the client folder. Used to check at startup that the installed
 * dashboard is complete.
 */
export function referencedAssets(indexHtml: string): string[] {
  const found = new Set<string>();
  const attr = /<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  for (const m of indexHtml.matchAll(attr)) {
    const ref = m[1]!;
    // Only root-relative files under assets/: skip favicons, external URLs and
    // protocol-relative links.
    if (!ref.startsWith('/') || ref.startsWith('//')) continue;
    const rel = ref.replace(/^\/+/, '').split(/[?#]/)[0]!;
    if (rel.startsWith('assets/')) found.add(rel);
  }
  return [...found];
}
