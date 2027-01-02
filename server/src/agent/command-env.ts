/**
 * Build the environment for agent-run shell commands: the server's own
 * environment, so toolchains find what they need (JAVA_HOME, GOPATH,
 * VIRTUAL_ENV, NVM_*, proxies ...), minus two kinds of variables:
 *
 * - freellmapi's own settings, which hold its encryption key, database path,
 *   backup credentials and the like;
 * - anything named like a credential (`*_KEY`, `*TOKEN*`, `*SECRET*`,
 *   `*PASSWORD*` ...), wherever it came from.
 *
 * Keys are matched case-insensitively (Windows uses `Path`, `SystemRoot`, ...)
 * and keep their original case.
 */

/** Variables the freellmapi server reads for its own configuration. */
const SERVER_KEYS = new Set([
  'ADMIN_RATE_LIMIT_RPM', 'ALLOWED_HOSTS', 'AUTO_BACKUP_DUMP_RETENTION', 'BUDGET_ALERT_WEBHOOK_URL',
  'BUILTIN_MODEL_DISCOVERY', 'CATALOG_BASE_URL', 'CATALOG_PUBKEY', 'CATALOG_SYNC_DISABLED', 'CLIENT_DIST',
  'COOLDOWN_PROBE_DISABLED', 'COOLDOWN_PROBE_MAX_PER_PASS', 'CSP_UPGRADE_INSECURE_REQUESTS',
  'CUSTOM_MODEL_SYNC_FREE_PATTERNS', 'CUSTOM_MODEL_SYNC_INTERVAL_MS', 'DASHBOARD_ORIGINS',
  'DECISION_LOGS_MAX_ROWS', 'DECISION_LOGS_RETENTION_DAYS', 'DEV_MODE', 'ENCRYPTION_KEY',
  'FALLBACK_DETAIL_HEADER', 'FALLBACK_TIME_BUDGET_MS', 'FETCH_RELAY_TOKEN', 'HOST', 'PORT',
  'MCP_INFERENCE_DEFAULT_MODEL', 'MCP_INFERENCE_TIMEOUT_MS', 'MODEL_ROUTING_OVERRIDES', 'NODE_ENV',
  'PREMIUM_SITE_URL', 'PROXY_MODE', 'PROXY_RATE_LIMIT_RPM', 'PROXY_REQUIRED_PLATFORMS', 'PROXY_TEST_URL',
  'PROXY_URL', 'REQUEST_BODY_LIMIT_MB', 'REQUEST_MAX_TOKENS_BUDGET', 'RESPONSE_CACHE', 'TRUST_PROXY',
  'UNIFY_MODELS', 'VALIDATE_TOOL_ARGUMENTS',
]);

/** Prefixes owned by freellmapi's configuration. */
const SERVER_PREFIXES = [
  'FREEAPI_', 'FREELLMAPI_', 'PROVIDER_', 'HEALTH_CHECK_', 'HEALTH_TRANSPORT_', 'DEGRADED_', 'IMAGE_NORMALIZE',
  'MODEL_PROBE_', 'MAX_CONCURRENT_REQUESTS', 'MAX_CONSECUTIVE_UPSTREAM', 'QUOTA_OBSERVATIONS_',
  'REQUEST_ANALYTICS_', 'RESPONSE_CACHE_', 'SEARCH_LOGS_', 'SERVER_LOGS_', 'STREAM_KEEPALIVE', 'TTFB_BUDGET',
  'CLOUDFLARE_', 'MODELSCOPE_', 'ROUTER_', 'CONTEXT_HANDOFF',
];

/** Names that look like credentials, wherever they came from. */
const CREDENTIAL_PATTERN = /(_KEY$|_KEY_ID$|APIKEY|API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|_AUTH$|^AUTH_)/;

/** Harmless names the credential pattern would otherwise catch. */
const ALWAYS_KEEP = new Set(['SSH_AUTH_SOCK', 'GPG_AGENT_INFO']);

export function isWithheldEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (ALWAYS_KEEP.has(upper)) return false;
  if (SERVER_KEYS.has(upper)) return true;
  if (SERVER_PREFIXES.some((p) => upper.startsWith(p))) return true;
  return CREDENTIAL_PATTERN.test(upper);
}

export function buildCommandEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!isWithheldEnvKey(key)) env[key] = value;
  }
  // Plain, uncoloured output reads better for the model.
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.CI = env.CI ?? '1';
  return env;
}
