import type { Request, Response, NextFunction } from 'express';

// OpenAI wire paths a client builds as `<base URL>/<path>`. POSTs to these at
// the server root have no other meaning: the dashboard only answers GETs.
const ROOT_POST_PATHS = /^\/(?:chat\/completions|completions|embeddings|responses|moderations)\/?(?:\?|$)/;
// `GET /models` is also a dashboard page, so it is only rewritten for a call
// that carries an API credential and is not a browser page navigation.
const ROOT_MODELS_PATH = /^\/models(?:\/[^?]*)?(?:\?|$)/;

// The Google library calls `/v1/models/<id>:generateContent` since version 3;
// the Gemini routes live under /v1beta, and no OpenAI call looks like this.
const GEMINI_V1_POST_PATH = /^\/v1(?=\/models\/[^?]+:(?:generateContent|streamGenerateContent|countTokens)(?:\?|$))/;

function hasApiCredential(req: Request): boolean {
  return Boolean(req.headers.authorization || req.headers['x-api-key']);
}

/**
 * Add a missing `/v1` prefix to OpenAI API calls made against the server root
 * (#1913).
 *
 * Clients such as Dyad treat the base URL as the full API root and append
 * `/models` and `/chat/completions` to it. FreeLLMAPI shows the bare origin in
 * several places (the Claude Code quick start, the browser address bar), and
 * a user who pastes it without `/v1` got the dashboard's index.html with a
 * 200 for `GET /models` ("did not return valid JSON") and an HTML 404 for the
 * chat call. Rewriting before any path-scoped middleware runs means the
 * request gets the same body limits, rate limiting and auth as `/v1/...`.
 */
export function addMissingV1Prefix(req: Request, _res: Response, next: NextFunction): void {
  // A browser asks first, without the credential, whether the website may make
  // the call; it must get the answer of the path the call will go to.
  const preflightFor = req.method === 'OPTIONS' ? req.headers['access-control-request-method'] : undefined;
  if ((req.method === 'POST' || preflightFor === 'POST') && GEMINI_V1_POST_PATH.test(req.url)) {
    req.url = req.url.replace(GEMINI_V1_POST_PATH, '/v1beta');
  } else if ((preflightFor === 'POST' && ROOT_POST_PATHS.test(req.url))
      || (preflightFor === 'GET' && ROOT_MODELS_PATH.test(req.url))) {
    req.url = `/v1${req.url}`;
  } else if (req.method === 'POST' && ROOT_POST_PATHS.test(req.url)) {
    req.url = `/v1${req.url}`;
  } else if (
    (req.method === 'GET' || req.method === 'HEAD')
    && ROOT_MODELS_PATH.test(req.url)
    && hasApiCredential(req)
    && req.headers['sec-fetch-mode'] !== 'navigate'
  ) {
    req.url = `/v1${req.url}`;
  }
  next();
}
