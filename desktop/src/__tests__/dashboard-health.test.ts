import { describe, expect, it } from 'vitest';
import {
  ERR_ABORTED,
  MAX_LOGGED_CONSOLE_ERRORS,
  PAGE_PROBE_SCRIPT,
  findProblem,
  isBlankPicture,
  isMainFrameLoadFailure,
  isRendererLost,
  nextRecovery,
  referencedAssets,
  shouldLogConsoleMessage,
  type PageProbe,
} from '../dashboard-health.js';
import { NATIVE_LOCALES, nativeStrings } from '../i18n.js';

// #2477: the dashboard window opened black on Windows with nothing in the log.
// The window now checks that the app mounted and recovers once; the decisions
// are asserted here because the failure was never seen on the dev machine.

const page = (over: Partial<PageProbe> = {}): PageProbe =>
  ({ rootChildren: 1, visible: true, painted: true, pending: [], ...over });

describe('page check', () => {
  it('reads a mounted app with a picture as healthy', () => {
    expect(findProblem(page(), true, false)).toBeNull();
    // Mounted is enough: a slow extra file must not trigger a reload.
    expect(findProblem(page(), false, false)).toBeNull();
  });

  it('reads an empty or missing #root as not loaded', () => {
    for (const rootChildren of [0, -1]) {
      expect(findProblem(page({ rootChildren }), true, null)?.kind).toBe('not-loaded');
    }
  });

  it('names the files a stuck load still waits for (#2567)', () => {
    const problem = findProblem(page({ rootChildren: 0, pending: ['/assets/index-a.css'] }), false, null);
    expect(problem?.kind).toBe('not-loaded');
    expect(problem?.why).toContain('did not finish loading');
    expect(problem?.why).toContain('/assets/index-a.css');
  });

  it('reads no answer as a page that does not respond', () => {
    expect(findProblem(null, true, null)?.kind).toBe('not-responding');
  });

  it('reads a mounted app without a picture as no-picture, but only on a visible page', () => {
    expect(findProblem(page(), true, true)?.kind).toBe('no-picture');
    expect(findProblem(page({ painted: false }), true, null)?.kind).toBe('no-picture');
    // A real screenshot beats a missing paint record, and a failed one proves nothing.
    expect(findProblem(page({ painted: false }), true, false)).toBeNull();
    expect(findProblem(page(), true, null)).toBeNull();
    expect(findProblem(page({ visible: false, painted: false }), true, null)).toBeNull();
  });

  it('tells one flat colour from a picture', () => {
    const flat = Buffer.alloc(400, Buffer.from([11, 9, 9, 255]));
    expect(isBlankPicture(flat)).toBe(true);
    const drawn = Buffer.from(flat);
    drawn[201] = 200;
    expect(isBlankPicture(drawn)).toBe(false);
    expect(isBlankPicture(Buffer.alloc(0))).toBe(false);
  });

  it('reports the mount, the paint record and the files still missing', () => {
    const run = new Function('document', 'performance', `return ${PAGE_PROBE_SCRIPT}`);
    const doc = {
      visibilityState: 'visible',
      getElementById: (id: string) => (id === 'root' ? { childElementCount: 2 } : null),
      querySelectorAll: () => [{ src: 'http://x/a.js' }, { href: 'http://x/b.css' }],
    };
    const perf = { getEntriesByType: (t: string) => (t === 'resource' ? [{ name: 'http://x/a.js' }] : []) };
    expect(run(doc, perf)).toEqual({ rootChildren: 2, visible: true, painted: false, pending: ['http://x/b.css'] });
  });
});

describe('load failures', () => {
  it('recovers from a main-frame failure', () => {
    expect(isMainFrameLoadFailure(-102, true)).toBe(true); // ERR_CONNECTION_REFUSED
  });

  it('ignores an aborted load (replaced by another navigation) and sub-frames', () => {
    expect(isMainFrameLoadFailure(ERR_ABORTED, true)).toBe(false);
    expect(isMainFrameLoadFailure(-102, false)).toBe(false);
  });

  it('treats every renderer exit except a clean one as lost', () => {
    for (const reason of ['crashed', 'oom', 'killed', 'abnormal-exit', 'launch-failed', 'integrity-failure']) {
      expect(isRendererLost(reason)).toBe(true);
    }
    expect(isRendererLost('clean-exit')).toBe(false);
  });
});

describe('recovery steps', () => {
  it('clears the caches and reloads once, then tells the user', () => {
    expect(nextRecovery(0)).toBe('clear-cache-and-reload');
    expect(nextRecovery(1)).toBe('tell-user');
    expect(nextRecovery(5)).toBe('tell-user');
  });
});

describe('console errors in the log', () => {
  it('copies errors only, up to the cap', () => {
    expect(shouldLogConsoleMessage('error', 0)).toBe(true);
    expect(shouldLogConsoleMessage('warning', 0)).toBe(false);
    expect(shouldLogConsoleMessage('info', 0)).toBe(false);
    expect(shouldLogConsoleMessage('error', MAX_LOGGED_CONSOLE_ERRORS - 1)).toBe(true);
    expect(shouldLogConsoleMessage('error', MAX_LOGGED_CONSOLE_ERRORS)).toBe(false);
  });
});

describe('dashboard files check', () => {
  // The shape Vite writes to client/dist/index.html.
  const builtIndex = `<!doctype html>
<html lang="en">
  <head>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <script>/* theme bootstrap */</script>
    <title>FreeLLMAPI · Unified LLM Router</title>
    <script type="module" crossorigin src="/assets/index-BznidUKp.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/react-dom-Cz2ke7I0.js">
    <link rel="stylesheet" crossorigin href="/assets/index-vu-UapTc.css">
    <link rel="preconnect" href="https://example.com">
    <link rel="stylesheet" href="//cdn.example.com/x.css">
  </head>
  <body><div id="root"></div></body>
</html>`;

  it('lists the hashed script and stylesheet files index.html loads', () => {
    expect(referencedAssets(builtIndex).sort()).toEqual([
      'assets/index-BznidUKp.js',
      'assets/index-vu-UapTc.css',
      'assets/react-dom-Cz2ke7I0.js',
    ]);
  });

  it('skips external links and files outside assets/', () => {
    const refs = referencedAssets(builtIndex);
    expect(refs).not.toContain('favicon.svg');
    expect(refs.some((r) => r.includes('example.com'))).toBe(false);
  });

  it('drops a query string and lists a file once', () => {
    const html = '<script src="/assets/a-123456.js?v=1"></script><link href="/assets/a-123456.js">';
    expect(referencedAssets(html)).toEqual(['assets/a-123456.js']);
  });
});

describe('dialog strings', () => {
  it('exist in every native locale', () => {
    for (const locale of NATIVE_LOCALES) {
      const s = nativeStrings(locale);
      for (const key of ['dashboardNotLoaded', 'dashboardNotLoadedDetail', 'dashboardNoPicture', 'restartWithoutGpu', 'tryAgain', 'close', 'openLogs']) {
        expect(s[key], `${locale}.${key}`).toBeTruthy();
        // nativeStrings falls back to English, so a missing translation would
        // still pass the check above: every other locale must differ.
        if (locale !== 'en') expect(s[key], `${locale}.${key}`).not.toBe(nativeStrings('en')[key]);
      }
      expect(s.dashboardNotLoadedDetail).toContain('{path}');
      expect(s.dashboardNotLoaded).not.toContain('—');
      expect(s.dashboardNotLoadedDetail).not.toContain('—');
    }
  });
});
