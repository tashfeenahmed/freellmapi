import { getSetting, setSetting } from '../db/index.js';

// Opt-in "graceful mid-stream close" for /v1/chat/completions (#2370).
//
// Once a stream has sent visible text, an upstream failure cannot fail over:
// the proxy ends the response with a `stream_error` frame. Some agent clients
// (pi-ai and harnesses built on it) then drop the whole turn, including every
// token already shown. With this switch on, such a stream ends instead with a
// terminal chunk whose finish_reason is "length", so the client keeps the
// partial answer. The failure is still logged as an error row.
//
// OFF by default: "length" says the answer was cut short, not why, and a
// client that retries on the error frame would accept the partial answer as
// final. Only /v1/chat/completions honours it; the Anthropic and Responses
// surfaces keep their error events (Claude Code and Codex already recover
// from those by sending the request again).
//
// The stored setting wins over the env var, so the desktop app (which
// inherits no shell environment) can turn it on from the dashboard.
export const GRACEFUL_MIDSTREAM_CLOSE_SETTING = 'graceful_midstream_close';

export function isGracefulMidstreamCloseEnabled(): boolean {
  let stored: string | undefined;
  try {
    stored = getSetting(GRACEFUL_MIDSTREAM_CLOSE_SETTING);
  } catch {
    stored = undefined; // DB not ready: never throw on the proxy hot path.
  }
  for (const raw of [stored, process.env.FREELLMAPI_GRACEFUL_MIDSTREAM_CLOSE]) {
    if (raw === undefined || raw.trim() === '') continue;
    const value = raw.trim().toLowerCase();
    return value === '1' || value === 'true';
  }
  return false;
}

export function setGracefulMidstreamClose(on: boolean): boolean {
  setSetting(GRACEFUL_MIDSTREAM_CLOSE_SETTING, on ? '1' : '0');
  return isGracefulMidstreamCloseEnabled();
}
