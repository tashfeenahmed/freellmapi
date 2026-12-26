import type { Request, Response } from 'express';
import {
  verifyCredentials,
  recordReauthFailure,
  clearReauthFailures,
  isSessionRecentlyReauthenticated,
  type SessionUser,
} from '../services/auth.js';
import { isLoopbackRequest } from './loopback.js';

// Is the caller connecting from this machine? The socket peer decides, and a
// same-host reverse proxy's own X-Forwarded-For hop can withdraw locality but
// never grant it (lib/loopback.ts, #1884). Reading the socket alone made every
// request through such a proxy look local.
const isLoopbackRemote = (req: Request): boolean => isLoopbackRequest(req);

// #786: the desktop build has no user-set password (its machine user's password
// is random and never shown), so re-verification would lock desktop users out of
// reading their own keys. The embedder marks the process
// (desktop/src/server-host.ts) and the plaintext-key endpoints and the key-routing changes skip
// re-auth for it — but ONLY for a request from this machine. The desktop app can
// bind 0.0.0.0 through its LAN-access toggle, and a remote viewer on that LAN
// still has to prove the password before it can lift a key.
function skipsReauth(req: Request): boolean {
  return process.env.FREEAPI_DESKTOP === '1' && isLoopbackRemote(req);
}

// Re-verify the dashboard password for an action that can expose stored
// provider keys: plaintext export and reveal (routes/keys.ts), and any change
// that sends key-carrying requests somewhere new (the global proxy or Fetch
// Relay URL in routes/settings.ts, a per-key proxy URL). Wrong guesses count toward the shared strike limit, so a stolen
// session cannot be used to test passwords until one works (#1885): the third
// wrong password signs the session out. Returns true when the request may go on;
// otherwise the response has been sent.
export function passesReauth(req: Request, res: Response, action: string): boolean {
  if (skipsReauth(req)) return true;
  const user = (req as any).user as SessionUser;
  // #2008: OIDC sessions can step-up re-authenticate with the IdP (prompt=login,
  // max_age=60) for a 5-minute window instead of re-entering a local password.
  if (isSessionRecentlyReauthenticated(user)) return true;
  if (!user.hasLocalPassword && user.authSource === 'oidc') {
    res.status(403).json({
      error: {
        message: `SSO re-verification required to ${action}`,
        type: 'oidc_reauth_required',
      },
    });
    return false;
  }
  const password = req.headers['x-reauth-password'] as string | undefined;
  if (!password) {
    res.status(403).json({ error: { message: `Password verification required to ${action}`, type: 'authentication_error' } });
    return false;
  }
  if (!verifyCredentials(user.email, password)) {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '')
      ?? (req.headers['x-dashboard-token'] as string | undefined);
    if (recordReauthFailure(user.userId, token)) {
      res.status(401).json({ error: { message: 'Too many incorrect attempts. You have been signed out.', type: 'authentication_error' } });
    } else {
      res.status(403).json({ error: { message: `Password verification required to ${action}`, type: 'authentication_error' } });
    }
    return false;
  }
  clearReauthFailures(user.userId);
  return true;
}
