import '../../server/src/env.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import express from 'express';
import { createApp } from '../../server/src/app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../server/src/db/index.js';
import { restoreProxySettings, flushProxyCache } from '../../server/src/lib/proxy.js';
import { isLoopbackRequest } from '../../server/src/lib/loopback.js';
import { startHealthChecker, checkAllKeys } from '../../server/src/services/health.js';
import { startCatalogSync } from '../../server/src/services/catalog-sync.js';
import { startCooldownProbe } from '../../server/src/services/cooldown-probe.js';
import { startModelProbe } from '../../server/src/services/model-probe.js';
import { startCustomModelSync } from '../../server/src/services/custom-model-sync.js';
import { startBuiltinModelDiscovery } from '../../server/src/services/builtin-model-discovery.js';
import { startRetentionSweep } from '../../server/src/services/request-retention.js';
import { startBackupScheduler } from '../../server/src/services/backups.js';
import { cleanupExpiredCooldowns } from '../../server/src/services/ratelimit.js';
import { loadCacheFromDb } from '../../server/src/services/cache.js';
import { startWakeDetect } from '../../server/src/lib/wake-detect.js';
import { installProcessSafetyNet } from '../../server/src/lib/process-safety-net.js';
import { installLogRedaction } from '../../server/src/lib/log-redaction.js';
import { installGracefulShutdown } from '../../server/src/lib/graceful-shutdown.js';
import { desktopSessionToken } from '../../server/src/services/auth.js';
import { NodeScheduler } from '../../server/src/lib/scheduler.js';
import { androidSqliteFactory } from './android-sqlite.js';
import { createRemoteInferenceApp } from './remote-inference-app.js';

const DEFAULT_PORT = 31415;
const DEFAULT_REMOTE_PORT = 31416;

let remoteServer: Server | null = null;
let remotePort = 0;

function writeReadyFile(filePath: string | undefined, port: number): void {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, String(port), 'utf8');
  fs.renameSync(tmp, filePath);
}

function tryListen(app: express.Express, host: string, port: number): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('listening', () => resolve(server));
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve(null);
      } else {
        reject(err);
      }
    });
  });
}

function listenExact(app: express.Express, host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('listening', () => resolve(server));
    server.once('error', (err: Error) => reject(err));
  });
}

async function listenWithScan(
  app: express.Express,
  host: string,
  startPort: number,
  attempts = 50,
): Promise<{ server: Server; port: number }> {
  for (let port = startPort; port < startPort + attempts; port++) {
    const server = await tryListen(app, host, port);
    if (server) return { server, port };
  }
  throw new Error(`No free port found in ${startPort}-${startPort + attempts - 1}`);
}

function stopRemoteListener(): Promise<void> {
  const srv = remoteServer;
  remoteServer = null;
  remotePort = 0;
  if (!srv) return Promise.resolve();
  return new Promise((resolve) => {
    srv.closeAllConnections?.();
    srv.close(() => resolve());
  });
}

async function startRemoteListener(requestedPort: number): Promise<number> {
  if (remoteServer && remotePort === requestedPort) {
    return remotePort;
  }
  await stopRemoteListener();

  const port = Number.isInteger(requestedPort) && requestedPort >= 1024 && requestedPort <= 65535
    ? requestedPort
    : DEFAULT_REMOTE_PORT;

  const remoteApp = createRemoteInferenceApp();
  const srv = await listenExact(remoteApp, '0.0.0.0', port);
  srv.keepAliveTimeout = 75_000;
  srv.headersTimeout = 76_000;
  remoteServer = srv;
  remotePort = port;
  console.log(`[android-remote] Remote /v1 inference listener started on 0.0.0.0:${port}`);
  return port;
}

function controlTokenMatches(expected: string, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function buildInternalControlRouter(controlToken: string): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '16kb' }));

  router.use((req, res, next) => {
    if (!isLoopbackRequest(req) || !controlTokenMatches(controlToken, req.header('x-freellm-control'))) {
      res.status(403).json({ error: { message: 'Forbidden', type: 'authentication_error' } });
      return;
    }
    next();
  });

  router.get('/remote-host', (_req, res) => {
    res.json({
      enabled: remoteServer !== null,
      port: remotePort,
      unifiedApiKey: getUnifiedApiKey(),
    });
  });

  router.post('/remote-host', async (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const requestedPort = Number(req.body?.port) || DEFAULT_REMOTE_PORT;
      if (enabled) {
        const boundPort = await startRemoteListener(requestedPort);
        res.json({
          enabled: true,
          port: boundPort,
          unifiedApiKey: getUnifiedApiKey(),
        });
      } else {
        await stopRemoteListener();
        console.log('[android-remote] Remote /v1 inference listener stopped');
        res.json({
          enabled: false,
          port: 0,
          unifiedApiKey: getUnifiedApiKey(),
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: { message } });
    }
  });

  return router;
}

export async function startAndroidServer(): Promise<{ server: Server; port: number }> {
  installLogRedaction();
  installProcessSafetyNet();

  const dbPath = process.env.FREEAPI_DB_PATH?.trim();
  const clientDist = process.env.CLIENT_DIST?.trim();
  if (!dbPath) throw new Error('FREEAPI_DB_PATH environment variable is required');
  if (!clientDist) throw new Error('CLIENT_DIST environment variable is required');

  process.env.FREEAPI_DESKTOP = '1';

  initDb(dbPath, { factory: androidSqliteFactory });

  const expiredCooldowns = cleanupExpiredCooldowns();
  if (expiredCooldowns > 0) {
    console.log(`[ratelimit] cleared ${expiredCooldowns} expired cooldown${expiredCooldowns === 1 ? '' : 's'}`);
  }

  restoreProxySettings();
  loadCacheFromDb();
  desktopSessionToken();

  const host = process.env.HOST?.trim() || '127.0.0.1';
  const preferredPort = Number(process.env.PORT) || DEFAULT_PORT;
  const controlToken = process.env.FREELLM_CONTROL_TOKEN?.trim() || crypto.randomBytes(32).toString('hex');

  const rootApp = express();
  rootApp.use('/__internal', buildInternalControlRouter(controlToken));
  rootApp.use(createApp());

  const { server, port } = await listenWithScan(rootApp, host, preferredPort);
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;

  if (process.env.FREELLM_REMOTE_ENABLED === '1') {
    const initialRemotePort = Number(process.env.FREELLM_REMOTE_PORT) || DEFAULT_REMOTE_PORT;
    try {
      await startRemoteListener(initialRemotePort);
    } catch (err) {
      console.error(`[android-remote] Failed to auto-start remote listener: ${err instanceof Error ? err.message : err}`);
    }
  }

  installGracefulShutdown({
    servers: () => {
      const list: Server[] = [];
      if (server.listening) list.push(server);
      if (remoteServer?.listening) list.push(remoteServer);
      return list;
    },
    closeDb: () => getDb().close?.(),
  });

  const scheduler = new NodeScheduler();
  startHealthChecker(scheduler);
  startCatalogSync(scheduler);
  startCooldownProbe(scheduler);
  startModelProbe(scheduler);
  startBackupScheduler(scheduler);
  startCustomModelSync(getDb(), scheduler);
  startBuiltinModelDiscovery(getDb(), scheduler);
  startRetentionSweep(scheduler);

  startWakeDetect({
    async onWake(event) {
      const idle = Math.round(event.idleMs / 1000);
      console.log(`[wake] resumed after ~${idle}s (${event.reason}) — flushing stale sockets, re-probing keys`);
      flushProxyCache();
      try {
        await checkAllKeys({ force: true });
      } catch (err: any) {
        console.error(`[wake] post-wake key re-probe failed: ${err?.message ?? err}`);
      }
    },
  });

  writeReadyFile(process.env.FREELLM_READY_FILE, port);
  console.log(`FREELLM_READY:${port}`);
  console.log(`[android] Server running on http://${host}:${port}`);
  return { server, port };
}

startAndroidServer().catch((err) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  console.error(`FREELLM_ERROR:${message}`);
  const errFile = process.env.FREELLM_ERROR_FILE;
  if (errFile) {
    try {
      fs.writeFileSync(errFile, message, 'utf8');
    } catch {
      // Best-effort diagnostics only.
    }
  }
});
