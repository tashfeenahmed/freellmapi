// Tests never reach the internet.
//
// Some app code calls a provider in the background: an upstream 401, for
// example, re-checks the key at once (fallback-loop.ts). A test that mocks
// fetch can end and restore it before that call goes out, so the call used to
// reach the real provider. Its answer, and the log line it causes, then came
// back whenever the provider replied. When that was while Vitest was closing
// the worker, the whole run failed with every test passing
// ("Closing rpc while onUserConsoleLog was pending").
//
// So only this machine is reachable here. Any other address fails at once, the
// way an offline machine fails, which keeps the result the same on every run.
const realFetch = globalThis.fetch;
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])$/;

function remoteHost(input: Parameters<typeof fetch>[0]): string | null {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return /^https?:$/.test(url.protocol) && !LOCAL_HOST.test(url.hostname) ? url.hostname : null;
  } catch {
    return null; // Not a URL: let the real fetch report it.
  }
}

globalThis.fetch = async (input, init) => {
  const host = remoteHost(input);
  if (host === null) return realFetch(input, init);
  throw new TypeError('fetch failed', {
    cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${host} (tests have no network)`), { code: 'ENOTFOUND', hostname: host }),
  });
};
