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
//   - checks shortly after each load that the React app mounted and that the
//     window shows a picture, and does not wait forever for the load to end:
//     a file that never arrives gives no error and no load event (#2567),
//   - on a blank page, a failed or stuck load or a lost renderer: clears the
//     HTTP and code caches and reloads once,
//   - if that does not help either, tells the user where the log is.
//
// Kept free of electron imports so the decisions are unit-tested on any OS.

/** How long after 'did-finish-load' the app must have mounted. */
export const BOOT_PROBE_DELAY_MS = 5_000;

/**
 * How long a load may take before it counts as stuck. A healthy one takes well
 * under a second, but a slow disk or a virus scan can hold it up. After the
 * automatic reload it gets longer, because the next step tells the user that
 * the dashboard does not load.
 */
export const LOAD_DEADLINE_MS = 30_000;
export const RELOAD_DEADLINE_MS = 60_000;

/** How long the page or its screenshot may take to answer the check. */
export const PROBE_TIMEOUT_MS = 5_000;

/** Console errors copied to the log per page load, so a noisy page cannot fill it. */
export const MAX_LOGGED_CONSOLE_ERRORS = 20;

/** Chromium's net::ERR_ABORTED: a load replaced by another one, not a failure. */
export const ERR_ABORTED = -3;

export interface PageProbe {
  rootChildren: number;
  visible: boolean;
  /** Chromium reported at least one frame of this page as shown. */
  painted: boolean;
  /** Scripts and stylesheets index.html asked for that have not arrived. */
  pending: string[];
}

/**
 * Runs in the page. The client renders into #root, and its auth gate always
 * renders something (a spinner at least), so an empty #root means the app
 * bundle never ran.
 */
export const PAGE_PROBE_SCRIPT = `(() => {
  const root = document.getElementById('root');
  const done = new Set(performance.getEntriesByType('resource').map((e) => e.name));
  return {
    rootChildren: root ? root.childElementCount : -1,
    visible: document.visibilityState === 'visible',
    painted: performance.getEntriesByType('paint').length > 0,
    pending: [...document.querySelectorAll('script[src], link[rel=stylesheet], link[rel=modulepreload]')]
      .map((el) => el.src || el.href)
      .filter((url) => !done.has(url)),
  };
})()`;

/** True for a screenshot (4 bytes per pixel) that is one flat colour. */
export function isBlankPicture(bitmap: Buffer): boolean {
  return bitmap.length > 4 && bitmap.subarray(4).equals(bitmap.subarray(0, -4));
}

export type Problem = { kind: 'not-responding' | 'not-loaded' | 'no-picture'; why: string };

/**
 * What is wrong with the page, or null. `page` is null when it did not answer;
 * `blankPicture` is null when no screenshot could be taken; that alone proves
 * nothing, so then the page's own paint record decides.
 */
export function findProblem(
  page: PageProbe | null,
  loadFinished: boolean,
  blankPicture: boolean | null,
): Problem | null {
  if (!page) return { kind: 'not-responding', why: 'the dashboard page does not respond' };
  if (page.rootChildren <= 0) {
    if (loadFinished) return { kind: 'not-loaded', why: 'the dashboard page loaded but the app did not start' };
    const files = page.pending.length > 0 ? `; still waiting for ${page.pending.join(', ')}` : '';
    return { kind: 'not-loaded', why: `the dashboard did not finish loading in time${files}` };
  }
  // A hidden page is not drawn, so it can say nothing about the picture.
  if (page.visible && (blankPicture ?? !page.painted)) {
    return { kind: 'no-picture', why: 'the dashboard app started but the window shows no picture' };
  }
  return null;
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
