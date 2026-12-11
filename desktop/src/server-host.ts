// Bundled by scripts/bundle-server.mjs into build/server.mjs (ESM, only
// better-sqlite3 external). This is the ONLY module allowed to touch server
// internals: the db singleton lives inside this bundle, so anything stateful
// (auth bootstrap, getDb) must be exported from here rather than imported
// from server/src by the main bundle (which would get a second, empty copy).
//
// The server sources live in this same repo (../../server). Keep these
// relative imports in sync with the repo-root default in main.ts.
import '../../server/src/env.js';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import type { Server } from 'node:http';
import { createApp } from '../../server/src/app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../server/src/db/index.js';
import { restoreProxySettings, flushProxyCache, getProxyMode, getProxyUrl, isProxyActive } from '../../server/src/lib/proxy.js';
import { startHealthChecker, checkAllKeys } from '../../server/src/services/health.js';
import { startCatalogSync } from '../../server/src/services/catalog-sync.js';
import { startCooldownProbe } from '../../server/src/services/cooldown-probe.js';
import { startModelProbe } from '../../server/src/services/model-probe.js';
import { startCustomModelSync } from '../../server/src/services/custom-model-sync.js';
import { startBuiltinModelDiscovery } from '../../server/src/services/builtin-model-discovery.js';
import { startRetentionSweep } from '../../server/src/services/request-retention.js';
import { startBackupScheduler, createBackup } from '../../server/src/services/backups.js';
import { isAutoUpdateCheckEnabled } from '../../server/src/routes/update.js';
import { cleanupExpiredCooldowns } from '../../server/src/services/ratelimit.js';
import { loadCacheFromDb } from '../../server/src/services/cache.js';
import { startWakeDetect } from '../../server/src/lib/wake-detect.js';
import { installProcessSafetyNet } from '../../server/src/lib/process-safety-net.js';
import { installLogRedaction } from '../../server/src/lib/log-redaction.js';
import { desktopSessionToken } from '../../server/src/services/auth.js';
import { NodeScheduler } from '../../server/src/lib/scheduler.js';

export { getDb, getUnifiedApiKey, isAutoUpdateCheckEnabled };

// Desktop updater → a full dump before an update installs, listed on the
// Backups page as "Pre-update". Returns the file it wrote.
/** The forward proxy the server's own requests use right now, or '' — read
 * by the updater before every check so it leaves through the same route
 * (#1432). A Fetch Relay is not a proxy Chromium can speak, so it is skipped. */
export function outboundProxyUrl(): string {
  return isProxyActive() && getProxyMode() === 'forward' ? getProxyUrl() : '';
}

export function backupBeforeUpdate(): string {
  return createBackup(getDb(), { source: 'pre-update' }).filename;
}

export interface StartOptions {
  dbPath: string;
  clientDist: string;
  host: string;
  preferredPort: number;
}

// main.ts registers Electron's net.fetch here (see setCatalogFallbackFetch).
export { setCatalogFallbackFetch } from '../../server/src/services/catalog-sync.js';

export interface ServerHandle {
  server: Server;
  port: number;
}

/**
 * True when a PEM certificate is outside its validity window at `now`. An
 * entry that cannot be parsed counts as valid: only provably dead ones go.
 */
export function isCertificateOutOfDate(pem: string, now: number = Date.now()): boolean {
  try {
    const cert = new X509Certificate(pem);
    const from = Date.parse(cert.validFrom);
    const to = Date.parse(cert.validTo);
    return (Number.isFinite(to) && to < now) || (Number.isFinite(from) && from > now);
  } catch {
    return false;
  }
}

/**
 * Trust the OS certificate store for outbound TLS, on top of Node's bundled
 * roots (#1373). Antivirus that scans HTTPS (Kaspersky, ESET, Avast, …) and
 * corporate TLS inspection re-sign traffic with a root they install into the
 * Windows/macOS store. Browsers trust it; Node's fetch only knows its bundled
 * list, so every provider call failed with a bare "fetch failed"
 * (SELF_SIGNED_CERT_IN_CHAIN). Desktop only: the server image keeps Node's
 * default and can opt in with NODE_USE_SYSTEM_CA=1. Best effort — a runtime
 * without these APIs (Node < 22.19) keeps the default behaviour.
 *
 * Expired and not-yet-valid certificates are left out (#2041). On Windows,
 * Node also reads the "CA" (intermediate) stores and does not check dates,
 * so the list can hold certificates Windows cached long ago, such as the
 * ISRG Root X2 cross-signed by X1 that expired on 15 Sep 2025. Electron's
 * Node uses BoringSSL, which can pick that certificate as the issuer even
 * when a valid one with the same name is also trusted, and then rejects the
 * chain: Let's Encrypt "Y" chains (… ← Root YE ← ISRG Root X2) failed with
 * CERT_HAS_EXPIRED. A certificate outside its validity window can never
 * complete a chain, so dropping it removes nothing that could ever work.
 */
export function trustSystemCertificates(
  tlsModule: Pick<typeof tls, 'getCACertificates' | 'setDefaultCACertificates'> = tls,
  now: number = Date.now(),
): number {
  try {
    if (typeof tlsModule.getCACertificates !== 'function' || typeof tlsModule.setDefaultCACertificates !== 'function') return 0;
    const system = tlsModule.getCACertificates('system');
    if (system.length === 0) return 0;
    // 'default' is the bundled roots plus NODE_EXTRA_CA_CERTS.
    const merged = [...new Set([...tlsModule.getCACertificates('default'), ...system])];
    const usable = merged.filter((pem) => !isCertificateOutOfDate(pem, now));
    tlsModule.setDefaultCACertificates(usable);
    const trusted = system.filter((pem) => !isCertificateOutOfDate(pem, now)).length;
    const skipped = merged.length - usable.length;
    console.log(
      `[tls] trusting ${trusted} certificate(s) from the OS store` +
        (skipped > 0 ? `, skipped ${skipped} expired or not yet valid` : ''),
    );
    return trusted;
  } catch (err) {
    console.warn(`[tls] could not load the OS certificate store: ${(err as Error)?.message ?? err}`);
    return 0;
  }
}

// This function mirrors the boot sequence of server/src/index.ts — every
// startup step index.ts performs has to be repeated here by hand (#949), and
// __tests__/server-host-boot.test.ts cross-checks this list against the
// index.ts source so the next step added there fails a desktop test instead
// of silently never running (that is exactly how startBackupScheduler was
// missed: the Backups page saved a schedule that never fired).
//
// Deliberately NOT mirrored, because they are env-driven and the packaged app
// inherits no shell environment:
//   restoreDbBackupIfNeeded / startDbBackupPump   (FREEAPI_DB_BACKUP_* only)
//   applyDeclarativeConfigFromEnv, warnOnEnvDrift, warnOnRoutingOverrideDrift
//   generateSetupCode                             (desktop mints its own user)
export async function startServer(opts: StartOptions): Promise<ServerHandle> {
  // After main.ts's installFileLogger (which already wrapped console.*), so
  // the redaction wrapper sits outermost and the tray-revealed log file gets
  // the same credential-stripped lines a terminal would — users paste it into
  // bug reports. This tap is also the ONLY feed of the dashboard's log viewer
  // (#993): without it the Logs page renders near-empty on desktop. Must not
  // run at module scope: main.ts imports this bundle before the file logger
  // is installed, and wrapping in the other order would tee raw secrets to disk.
  installLogRedaction();
  // A late provider socket reset (undici emits with no listener) must down the
  // request, not the whole menu-bar app.
  installProcessSafetyNet();
  // bundle-server.mjs stamps the build identity via esbuild `define`, which
  // rewrites only the exact `process.env.X` member expressions in this bundle.
  // routes/update.ts reads the values through a plain env object reference, so
  // mirror the inlined literals into the real process.env — without this the
  // packaged app's update check resolves {sha: null, installation: 'unknown'}
  // and reports 'unsupported'.
  const buildSha = process.env.FREELLMAPI_COMMIT_SHA;
  const buildInstall = process.env.FREELLMAPI_INSTALL_METHOD;
  if (buildSha && buildInstall) {
    Object.assign(process.env, {
      FREELLMAPI_COMMIT_SHA: buildSha,
      FREELLMAPI_INSTALL_METHOD: buildInstall,
    });
  }
  process.env.CLIENT_DIST = opts.clientDist;
  // #786: the desktop build has no user-set password (the machine user's
  // password is random and never shown), so password re-verification for
  // key reveal / export would lock the user out. Mark the process as the
  // desktop embedder; the server then skips re-auth for those two endpoints,
  // and only for requests arriving over loopback — with LAN access on we bind
  // 0.0.0.0, and a remote viewer must still enter the password.
  process.env.FREEAPI_DESKTOP = '1';
  initDb(opts.dbPath);
  // One sweep at boot, while the DB is quiet — expired cooldown rows are only
  // collected lazily per route and would otherwise accumulate forever.
  const expiredCooldowns = cleanupExpiredCooldowns();
  if (expiredCooldowns > 0) {
    console.log(`[ratelimit] cleared ${expiredCooldowns} expired cooldown${expiredCooldowns === 1 ? '' : 's'}`);
  }
  // #949: the standalone server hydrates its proxy state in index.ts after
  // initDb; this embedder builds the app without index.ts, so without this
  // the URL saved in the settings table is ignored on every restart and the
  // outbound proxy fields appear empty until re-saved.
  restoreProxySettings();
  trustSystemCertificates();
  // Rehydrate the persisted response cache, same as server/src/index.ts. The
  // desktop app is restarted far more often than a server (every quit, every
  // update), so without this the cache is effectively never warm here.
  loadCacheFromDb();
  const app = createApp();
  const { server, port } = await listenWithScan(app, opts.host, opts.preferredPort);
  // Background timers need a Scheduler since the abstraction landed (4cbb571);
  // mirror server/src/index.ts. Without it both calls receive `undefined` and
  // throw "reading 'every'" on the first scheduler.every() during boot.
  const scheduler = new NodeScheduler();
  startHealthChecker(scheduler);
  startCatalogSync(scheduler);
  startCooldownProbe(scheduler);
  startModelProbe(scheduler);
  startBackupScheduler(scheduler);
  startCustomModelSync(getDb(), scheduler);
  startBuiltinModelDiscovery(getDb(), scheduler);
  // Timed log/analytics retention, same as server/src/index.ts: a menu-bar app
  // left running with no proxied requests would otherwise never prune.
  startRetentionSweep(scheduler);
  // Post-sleep recovery — the menu-bar app on a laptop is the canonical
  // lid-close case: flush pooled sockets and force-re-probe every key so the
  // first request after wake doesn't ride a dead connection or a pre-sleep
  // key status. Same hook as server/src/index.ts.
  startWakeDetect({
    async onWake(event) {
      const idle = Math.round(event.idleMs / 1000);
      console.log(`[wake] resumed after ~${idle}s (${event.reason}${event.signal ? `:${event.signal}` : ''}) — flushing stale sockets, re-probing keys`);
      flushProxyCache();
      try {
        await checkAllKeys({ force: true });
      } catch (err: any) {
        console.error(`[wake] post-wake key re-probe failed: ${err?.message ?? err}`);
      }
    },
  });
  return { server, port };
}

// The dashboard window authenticates as a hidden machine user. The password
// is random and never shown — sessions are minted directly against the DB.
export function ensureSessionToken(): string {
  return desktopSessionToken();
}

async function listenWithScan(
  app: ReturnType<typeof createApp>,
  host: string,
  start: number,
  attempts = 50,
): Promise<{ server: Server; port: number }> {
  for (let port = start; port < start + attempts; port++) {
    const server = await tryListen(app, host, port);
    if (server) return { server, port };
  }
  throw new Error(`No free port found in ${start}–${start + attempts - 1}`);
}

function tryListen(app: ReturnType<typeof createApp>, host: string, port: number): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = app.listen(port, host);
    server.once('listening', () => resolve(server));
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') resolve(null);
      else resolve(null);
    });
  });
}
