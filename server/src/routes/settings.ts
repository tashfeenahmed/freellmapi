import { Router } from 'express';
import type { Request, Response } from 'express';
import { getUnifiedApiKey, regenerateUnifiedKey, getSetting, setSetting, getDb } from '../db/index.js';
import { applyProxyUrl, applyProxyMode, applyProxyEnabled, applyProxyBypass, applyFetchRelayToken, encodeFetchRelayToken, isProxyActive, getProxyUrl, getProxyUrlSource, getProxyMode, getFetchRelayToken, isProxyEnabled, getProxyBypassPlatforms, probeProxyUrl, fetchRelayUrlError, DEFAULT_PROXY_PROBE_TARGET, PROXY_MODES, PROXY_SCHEMES } from '../lib/proxy.js';
import { getProvider } from '../providers/index.js';
import { allowedOriginsSchema, getAllowedOrigins, setAllowedOrigins } from '../lib/allowed-origins.js';
import { getSavedProxyRateLimit, proxyRateLimitSchema, saveProxyRateLimit } from '../middleware/rateLimit.js';
import { loadConfig } from '../lib/config.js';
import { passesReauth } from '../lib/reauth.js';
import { assessProxyUrl } from '../lib/url-guard.js';
import type { Platform } from '@freellmapi/shared/types.js';
import type { ProxyMode } from '@freellmapi/shared/types.js';
import { getSavedFusionConfig, setSavedFusionConfig, savedFusionConfigSchema, getFusionMaxK } from '../services/fusion.js';
import { isUnifyEnabled, setUnifyEnabled, getUnifyOverrides, setUnifyOverrides, unifyOverridesSchema } from '../services/model-groups.js';
import { getClaudeModelMap, refusesUnmappedClaudeNames, setClaudeModelMap, setRefusesUnmappedClaudeNames } from '../services/anthropic-map.js';
import { getGeminiModelMap, setGeminiModelMap } from '../services/gemini-map.js';
import { getOllamaEmulationMode } from './ollama.js';
import { MIN_CONTEXT_WINDOW_SETTING, MIN_CONTEXT_WINDOW_PRESETS } from '../lib/min-context-window.js';
import { UPDATE_CHECK_SETTING, isAutoUpdateCheckEnabled } from './update.js';
import { listUrlTokens, mintUrlToken, revokeUrlToken } from '../services/url-tokens.js';
import {
  getRequestMaxTokensBudget,
  getMaxConsecutiveUpstreamFails,
  getFallbackMaxAttempts,
  REQUEST_MAX_TOKENS_BUDGET_SETTING,
  MAX_CONSECUTIVE_UPSTREAM_FAILS_SETTING,
  FALLBACK_MAX_ATTEMPTS_SETTING,
  FALLBACK_MAX_ATTEMPTS_MIN,
  FALLBACK_MAX_ATTEMPTS_MAX,
} from '../lib/guardrails.js';
import {
  compressionUpdateSchema,
  getCompressionConfig,
  setCompressionConfig,
} from '../services/compression/config.js';
import { getHeadroomThresholds, setHeadroomThresholds, getTaskWeightShare, setTaskWeightShare, getMinReliabilityFloor, setMinReliabilityFloor, isProviderMomentAttributionEnabled, setProviderMomentAttribution } from '../services/router.js';
import { MCP_ENABLED_SETTING, isMcpServerEnabled } from './mcp.js';
import { AGENT_ENABLED_SETTING, isAgentEnabled } from './agent.js';
import { z } from 'zod';
import { getAppVersion } from '../lib/app-version.js';
import {
  UNIFIED_MAX_TOKENS_SETTING,
  UNIFIED_MAX_TOKENS_AUTO,
  unifiedMaxTokensCap,
} from '../lib/sampling-params.js';
import {
  SYSTEM_DATE_MODES,
  getSystemDateMode,
  setSystemDateMode,
} from '../lib/system-date.js';
import {
  isModelsReadyOnlyDefault,
  setModelsReadyOnlyDefault,
  isModelsProviderQualifiedEnabled,
  setModelsProviderQualifiedEnabled,
} from '../services/model-listing.js';
import { isGracefulMidstreamCloseEnabled, setGracefulMidstreamClose } from '../lib/graceful-midstream.js';

export const settingsRouter = Router();

// Which RELEASE this install is, for the dashboard's version row (#703).
// Deliberately NOT /api/version: the Ollama emulation already owns that path
// and answers it for real Ollama clients, so mounting here would have shadowed
// it. `null` means the version could not be established honestly, and the
// dashboard then shows nothing rather than a number that isn't the release.
settingsRouter.get('/version', (_req: Request, res: Response) => {
  res.json({ version: getAppVersion() });
});

// Opt-in for the dashboard's automatic release reminder (#782). Off unless the
// operator turns it on: a self-hosted install must not contact GitHub on page
// load on behalf of someone who never asked it to. The manual checker in
// Settings is a separate surface and is unaffected by this flag.
const updateCheckSchema = z.object({ enabled: z.boolean() }).strict();

settingsRouter.get('/update-check', (_req: Request, res: Response) => {
  res.json({ enabled: isAutoUpdateCheckEnabled() });
});

settingsRouter.put('/update-check', (req: Request, res: Response) => {
  const parsed = updateCheckSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid update check setting: ${parsed.error.issues.map(error => error.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  setSetting(UPDATE_CHECK_SETTING, parsed.data.enabled ? '1' : '0');
  res.json({ enabled: isAutoUpdateCheckEnabled() });
});

// Ready-only default for GET /v1/models (#2051). Off unless the operator turns
// it on, so the full catalog (#289) stays the default for new installations.
// When on, a listing request that names no filter of its own gets only what
// can take a request right now; see services/model-listing.ts.
const modelsReadyOnlySchema = z.object({ enabled: z.boolean() }).strict();

settingsRouter.get('/models-ready-only', (_req: Request, res: Response) => {
  res.json({ enabled: isModelsReadyOnlyDefault() });
});

settingsRouter.put('/models-ready-only', (req: Request, res: Response) => {
  const parsed = modelsReadyOnlySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid ready-only models setting: ${parsed.error.issues.map(error => error.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  res.json({ enabled: setModelsReadyOnlyDefault(parsed.data.enabled) });
});

// Opt-in provider-qualified discovery ids on GET /v1/models (#2634). Off by
// default so the unified catalog and routing behavior stay unchanged.
const modelsProviderQualifiedSchema = z.object({ enabled: z.boolean() }).strict();

settingsRouter.get('/models-provider-qualified', (_req: Request, res: Response) => {
  res.json({ enabled: isModelsProviderQualifiedEnabled() });
});

settingsRouter.put('/models-provider-qualified', (req: Request, res: Response) => {
  const parsed = modelsProviderQualifiedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid provider-qualified models setting: ${parsed.error.issues.map(error => error.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  res.json({ enabled: setModelsProviderQualifiedEnabled(parsed.data.enabled) });
});

// Opt-in graceful mid-stream close for /v1/chat/completions (#2370). Off
// unless the operator turns it on: see lib/graceful-midstream.ts. A stored
// value wins over FREELLMAPI_GRACEFUL_MIDSTREAM_CLOSE, so the desktop app,
// which inherits no shell environment, can still turn it on.
const gracefulMidstreamCloseSchema = z.object({ enabled: z.boolean() }).strict();

settingsRouter.get('/graceful-midstream-close', (_req: Request, res: Response) => {
  res.json({ enabled: isGracefulMidstreamCloseEnabled() });
});

settingsRouter.put('/graceful-midstream-close', (req: Request, res: Response) => {
  const parsed = gracefulMidstreamCloseSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid graceful mid-stream close setting: ${parsed.error.issues.map(error => error.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  res.json({ enabled: setGracefulMidstreamClose(parsed.data.enabled) });
});

// Opt-in system-date injection into outbound system prompts (#1931).
// 'off' (default) preserves prompt-cache stability; 'web_search' injects
// Current date: YYYY-MM-DD (UTC) only when web search tools/context are
// present; 'always' injects on every chat request (unless the caller's system
// prompt already states a date).
const systemDateSchema = z.object({ mode: z.enum(SYSTEM_DATE_MODES) }).strict();

settingsRouter.get('/system-date', (_req: Request, res: Response) => {
  res.json({ mode: getSystemDateMode() });
});

settingsRouter.put('/system-date', (req: Request, res: Response) => {
  const parsed = systemDateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid system date setting: ${parsed.error.issues.map(error => error.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  res.json({ mode: setSystemDateMode(parsed.data.mode) });
});

settingsRouter.get('/compression', (_req: Request, res: Response) => {
  res.json(getCompressionConfig());
});

settingsRouter.put('/compression', (req: Request, res: Response) => {
  const parsed = compressionUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(e => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message))
      .slice(0, 5)
      .join(', ');
    res.status(400).json({
      error: { message: `Invalid compression settings: ${detail}`, type: 'invalid_request_error' },
    });
    return;
  }
  res.json(setCompressionConfig(parsed.data));
});

// Get the model-unification setting: the global toggle (default ON) plus any
// merge/split overrides. Governs the dashboard grouping, /v1/models grouping,
// and cross-provider pin failover.
settingsRouter.get('/unify', (_req: Request, res: Response) => {
  res.json({ enabled: isUnifyEnabled(), overrides: getUnifyOverrides() });
});

const unifyPutSchema = z.object({
  enabled: z.boolean().optional(),
  overrides: unifyOverridesSchema.optional(),
});

// Update the unify toggle and/or overrides. Partial: send just `enabled` to
// flip the switch, or `overrides` to adjust grouping, or both.
settingsRouter.put('/unify', (req: Request, res: Response) => {
  const parsed = unifyPutSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(e => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message)).slice(0, 5).join(', ');
    res.status(400).json({ error: { message: `Invalid unify settings: ${detail}`, type: 'invalid_request_error' } });
    return;
  }
  if (parsed.data.enabled !== undefined) setUnifyEnabled(parsed.data.enabled);
  if (parsed.data.overrides) setUnifyOverrides(parsed.data.overrides);
  res.json({ enabled: isUnifyEnabled(), overrides: getUnifyOverrides() });
});

// Get the saved fusion default config (panel mode, models, judge, k, strategy).
settingsRouter.get('/fusion', (_req: Request, res: Response) => {
  res.json({ config: getSavedFusionConfig(), maxK: getFusionMaxK() });
});

// Save the fusion default config. A request's inline `fusion` field still
// overrides this per call (see services/fusion.ts resolveEffectiveConfig).
settingsRouter.put('/fusion', (req: Request, res: Response) => {
  const parsed = savedFusionConfigSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(e => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message)).slice(0, 5).join(', ');
    res.status(400).json({ error: { message: `Invalid fusion config: ${detail}`, type: 'invalid_request_error' } });
    return;
  }
  const saved = setSavedFusionConfig(parsed.data);
  res.json({ config: saved, maxK: getFusionMaxK() });
});

// ── MCP server lifecycle (#925, MVP-1) ──────────────────────────────────────
// Config surface for the /mcp introspection server. The Keys page renders this
// as a switch under Agent compatibility; the stored default is seeded once by
// migration so upgrades keep serving the clients they already had.

settingsRouter.get('/enable-mcp', (_req: Request, res: Response) => {
  res.json({ enabled: isMcpServerEnabled() });
});

const enableMcpSchema = z.object({ enabled: z.boolean() });

settingsRouter.put('/enable-mcp', (req: Request, res: Response) => {
  const parsed = enableMcpSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid MCP setting: enabled must be a boolean.', type: 'invalid_request_error' } });
    return;
  }
  setSetting(MCP_ENABLED_SETTING, parsed.data.enabled ? '1' : '0');
  res.json({ enabled: parsed.data.enabled });
});

// Agent Workbench switch. Off unless the operator turns it on here: the agent
// edits local repositories and can run shell commands on this machine.
settingsRouter.get('/enable-agent', (_req: Request, res: Response) => {
  res.json({ enabled: isAgentEnabled() });
});

const enableAgentSchema = z.object({ enabled: z.boolean() });

settingsRouter.put('/enable-agent', (req: Request, res: Response) => {
  const parsed = enableAgentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid agent setting: enabled must be a boolean.', type: 'invalid_request_error' } });
    return;
  }
  setSetting(AGENT_ENABLED_SETTING, parsed.data.enabled ? '1' : '0');
  res.json({ enabled: parsed.data.enabled });
});

// Websites that may call /v1 from a browser (#2502).
settingsRouter.get('/allowed-origins', (_req: Request, res: Response) => {
  res.json({ origins: getAllowedOrigins() });
});

settingsRouter.put('/allowed-origins', (req: Request, res: Response) => {
  const parsed = allowedOriginsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues[0]!.message, type: 'invalid_request_error' } });
    return;
  }
  res.json({ origins: setAllowedOrigins(parsed.data.origins) });
});

// Requests per minute that one IP address may send to the model API (#2575).
// `rpm: null` means the default: PROXY_RATE_LIMIT_RPM, or 120.
settingsRouter.get('/rate-limit', (_req: Request, res: Response) => {
  res.json({ rpm: getSavedProxyRateLimit(), defaultRpm: loadConfig().proxyRateLimitRpm });
});

settingsRouter.put('/rate-limit', (req: Request, res: Response) => {
  const parsed = proxyRateLimitSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Enter a whole number, or 0 for no limit.', type: 'invalid_request_error' } });
    return;
  }
  saveProxyRateLimit(parsed.data.rpm);
  res.json({ rpm: parsed.data.rpm, defaultRpm: loadConfig().proxyRateLimitRpm });
});

// Get the Claude Code model map (opus/sonnet/haiku/default → 'auto' | model_id).
// Drives how the Anthropic /v1/messages route resolves Claude Code's built-in
// model names against the free pool.
settingsRouter.get('/anthropic-map', (_req: Request, res: Response) => {
  res.json({ map: getClaudeModelMap(), refuseUnmapped: refusesUnmappedClaudeNames() });
});

// Update the Claude Code model map. Partial: send just the families you want to
// change; each value is 'auto', a catalog model_id, or a tier selector
// (`tier:pro` | `tier:mid` | `tier:normal`) that routes over the whole
// capability tier instead of one model.
settingsRouter.put('/anthropic-map', (req: Request, res: Response) => {
  try {
    const { refuseUnmapped, ...families } = z.object({ refuseUnmapped: z.boolean().optional() }).loose().parse(req.body);
    const map = setClaudeModelMap(families);
    if (refuseUnmapped !== undefined) setRefusesUnmappedClaudeNames(refuseUnmapped);
    res.json({ map, refuseUnmapped: refusesUnmappedClaudeNames() });
  } catch (err: any) {
    const detail = err?.issues
      ? err.issues.map((e: any) => (e.path?.length ? `${e.path.join('.')}: ${e.message}` : e.message)).slice(0, 5).join(', ')
      : (err?.message ?? 'invalid');
    res.status(400).json({ error: { message: `Invalid anthropic model map: ${detail}`, type: 'invalid_request_error' } });
  }
});

settingsRouter.get('/gemini-map', (_req: Request, res: Response) => {
  res.json({ map: getGeminiModelMap() });
});

settingsRouter.put('/gemini-map', (req: Request, res: Response) => {
  try {
    res.json({ map: setGeminiModelMap(req.body) });
  } catch (err: any) {
    const detail = err?.issues
      ? err.issues.map((e: any) => (e.path?.length ? `${e.path.join('.')}: ${e.message}` : e.message)).slice(0, 5).join(', ')
      : (err?.message ?? 'invalid');
    res.status(400).json({ error: { message: `Invalid Gemini model map: ${detail}`, type: 'invalid_request_error' } });
  }
});

const compatibilitySchema = z.object({
  ollamaEmulation: z.enum(['off', 'open-loopback', 'key-required']).optional(),
  exposeClaudeDiscoveryAliases: z.boolean().optional(),
}).strict();

settingsRouter.get('/agent-compatibility', (_req: Request, res: Response) => {
  res.json({
    ollamaEmulation: getOllamaEmulationMode(),
    exposeClaudeDiscoveryAliases: getSetting('expose_cc_discovery_aliases') === '1',
  });
});

settingsRouter.put('/agent-compatibility', (req: Request, res: Response) => {
  const parsed = compatibilitySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: `Invalid agent compatibility settings: ${parsed.error.issues.map(error => error.message).join(', ')}`,
        type: 'invalid_request_error',
      },
    });
    return;
  }
  if (parsed.data.ollamaEmulation) setSetting('ollama_emulation', parsed.data.ollamaEmulation);
  if (parsed.data.exposeClaudeDiscoveryAliases !== undefined) {
    setSetting('expose_cc_discovery_aliases', parsed.data.exposeClaudeDiscoveryAliases ? '1' : '0');
  }
  res.json({
    ollamaEmulation: getOllamaEmulationMode(),
    exposeClaudeDiscoveryAliases: getSetting('expose_cc_discovery_aliases') === '1',
  });
});

settingsRouter.get('/url-tokens', (_req: Request, res: Response) => {
  res.json({ tokens: listUrlTokens() });
});

settingsRouter.post('/url-tokens', (req: Request, res: Response) => {
  const parsed = z.object({ label: z.string().max(120).optional() }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid URL token label', type: 'invalid_request_error' } });
    return;
  }
  res.status(201).json(mintUrlToken(parsed.data.label ?? ''));
});

settingsRouter.delete('/url-tokens/:id', (req: Request, res: Response) => {
  const id = Number.parseInt(String(req.params.id), 10);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid URL token id', type: 'invalid_request_error' } });
    return;
  }
  if (!revokeUrlToken(id)) {
    res.status(404).json({ error: { message: 'Active URL token not found', type: 'not_found_error' } });
    return;
  }
  res.status(204).end();
});

// The unified output-token cap as the dashboard sees it. `mode` is exactly
// what PUT accepts back — 'off', 'auto', or the integer itself, never a
// stringified number — so a read/modify/write round trip can't 400 on its own
// output. A stored value that unifiedMaxTokensCap() doesn't understand is
// reported as 'off', which is how it actually behaves (effectiveCap null).
function outputLimitState(): { mode: 'off' | 'auto' | number; effectiveCap: number | null; autoValue: number } {
  const raw = (getSetting(UNIFIED_MAX_TOKENS_SETTING) ?? '').trim().toLowerCase();
  const effectiveCap = unifiedMaxTokensCap();
  const mode = raw === 'auto' ? 'auto' as const : (effectiveCap ?? 'off' as const);
  return { mode, effectiveCap, autoValue: UNIFIED_MAX_TOKENS_AUTO };
}

// Get the unified output-token cap ('off' = disabled, 'auto' = 32768, or an
// explicit integer). See lib/sampling-params.ts unifiedMaxTokensCap().
settingsRouter.get('/output-limit', (_req: Request, res: Response) => {
  res.json(outputLimitState());
});

const outputLimitPutSchema = z.object({
  mode: z.union([
    z.literal('off'),
    z.literal('auto'),
    z.number().int().min(1),
  ]),
});

// Update the unified output-token cap. 'off' restores pass-through behaviour;
// 'auto' clamps every request's max_tokens to UNIFIED_MAX_TOKENS_AUTO; an
// integer clamps to that value. Takes effect on the next request.
settingsRouter.put('/output-limit', (req: Request, res: Response) => {
  const parsed = outputLimitPutSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(e => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message))
      .slice(0, 5)
      .join(', ');
    res.status(400).json({ error: { message: `Invalid output limit: ${detail}`, type: 'invalid_request_error' } });
    return;
  }
  setSetting(UNIFIED_MAX_TOKENS_SETTING, String(parsed.data.mode));
  res.json(outputLimitState());
});

// Get the min-context-window pool floor ('off' = disabled, or a preset key
// like '128k'). See lib/min-context-window.ts minContextWindowFloor().
settingsRouter.get('/min-context-window', (_req: Request, res: Response) => {
  let value = 'off';
  try {
    value = getSetting(MIN_CONTEXT_WINDOW_SETTING) || 'off';
  } catch {
    // DB not ready — report the disabled default rather than failing.
  }
  res.json({ value, presets: MIN_CONTEXT_WINDOW_PRESETS });
});

const minContextWindowPutSchema = z.object({
  value: z.union([
    z.literal('off'),
    z.string().regex(/^(32k|128k|512k|1m)$/i),
  ]),
});

// Update the min-context-window pool floor. Upward-compatible by construction:
// '128k' keeps every model at or above 128k (including 512k and 1M). Takes
// effect on the next routed request — no restart.
settingsRouter.put('/min-context-window', (req: Request, res: Response) => {
  const parsed = minContextWindowPutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: "Invalid min context window: value must be 'off', '32k', '128k', '512k', or '1m'", type: 'invalid_request_error' } });
    return;
  }
  setSetting(MIN_CONTEXT_WINDOW_SETTING, parsed.data.value.toLowerCase());
  res.json({ value: parsed.data.value.toLowerCase(), presets: MIN_CONTEXT_WINDOW_PRESETS });
});

// Get the request guardrails (per-request token budget + failover circuit
// breaker + failover hop cap). The first two default to 0 = disabled; the
// hop cap defaults to 20 and is validated to [1, 100]; see lib/guardrails.ts.
settingsRouter.get('/guardrails', (_req: Request, res: Response) => {
  res.json({
    requestMaxTokensBudget: getRequestMaxTokensBudget(),
    maxConsecutiveUpstreamFails: getMaxConsecutiveUpstreamFails(),
    fallbackMaxAttempts: getFallbackMaxAttempts(),
  });
});

const guardrailsPutSchema = z.object({
  requestMaxTokensBudget: z.number().int().min(0).optional(),
  maxConsecutiveUpstreamFails: z.number().int().min(0).optional(),
  fallbackMaxAttempts: z.number().int().min(FALLBACK_MAX_ATTEMPTS_MIN).max(FALLBACK_MAX_ATTEMPTS_MAX).optional(),
});

// Get the headroom guardrail thresholds (#899): the remaining-budget fraction
// at which proactive demotion begins and the score floor at 0 remaining. Both
// are decimals (0.2 = 20%). null = the scoring.ts default is in effect.
settingsRouter.get('/headroom', (_req: Request, res: Response) => {
  const { rampStart, floor } = getHeadroomThresholds();
  res.json({ rampStart: rampStart ?? null, floor: floor ?? null });
});

const headroomPutSchema = z.object({
  rampStart: z.number().min(0).max(1).nullable().optional(),
  floor: z.number().min(0).max(1).nullable().optional(),
});

// Update the headroom guardrail thresholds. null clears a threshold back to the
// scoring.ts default. Takes effect on the next request — no restart needed.
settingsRouter.put('/headroom', (req: Request, res: Response) => {
  const parsed = headroomPutSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(e => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message))
      .slice(0, 5)
      .join(', ');
    res.status(400).json({ error: { message: `Invalid headroom thresholds: ${detail}`, type: 'invalid_request_error' } });
    return;
  }
  try {
    setHeadroomThresholds(parsed.data.rampStart, parsed.data.floor);
    const { rampStart, floor } = getHeadroomThresholds();
    res.json({ rampStart: rampStart ?? null, floor: floor ?? null });
  } catch (err: any) {
    res.status(400).json({ error: { message: `Invalid headroom thresholds: ${err.message}`, type: 'invalid_request_error' } });
  }
});

// Task-type weight share (#1127 follow-up): the fraction of one bandit axis
// moved onto the other when a request declares/derives a task type (code →
// intelligence; chat → speed). 0 = bias disabled. null = scoring.ts default.
settingsRouter.get('/task-weight-share', (_req: Request, res: Response) => {
  res.json({ share: getTaskWeightShare() });
});

const taskWeightSharePutSchema = z.object({
  share: z.number().min(0).max(1).nullable().optional(),
});

// Update the task-type weight share. null clears back to the default. Takes
// effect on the next request — no restart needed.
settingsRouter.put('/task-weight-share', (req: Request, res: Response) => {
  const parsed = taskWeightSharePutSchema.safeParse(req.body);
  if (!parsed.success || parsed.data.share === undefined) {
    res.status(400).json({ error: { message: 'Invalid task-weight-share: send {"share": 0..1 | null}', type: 'invalid_request_error' } });
    return;
  }
  try {
    setTaskWeightShare(parsed.data.share);
    res.json({ share: getTaskWeightShare() });
  } catch (err: any) {
    res.status(400).json({ error: { message: `Invalid task-weight-share: ${err.message}`, type: 'invalid_request_error' } });
  }
});

// Minimum reliability floor (#filter): drop models whose observed success rate
// falls below this decimal (0.8 = 80%) from routing. Under-observed models stay
// in the exploration pool, and the floor never empties the whole chain. null =
// disabled (the default for existing installs).
settingsRouter.get('/min-reliability-floor', (_req: Request, res: Response) => {
  res.json({ floor: getMinReliabilityFloor() ?? null });
});

const minReliabilityFloorPutSchema = z.object({
  floor: z.number().min(0).max(1).nullable().optional(),
});

// Update the minimum reliability floor. null clears back to disabled. Takes
// effect on the next request — no restart needed.
settingsRouter.put('/min-reliability-floor', (req: Request, res: Response) => {
  const parsed = minReliabilityFloorPutSchema.safeParse(req.body);
  if (!parsed.success || parsed.data.floor === undefined) {
    res.status(400).json({ error: { message: 'Invalid min-reliability-floor: send {"floor": 0..1 | null}', type: 'invalid_request_error' } });
    return;
  }
  try {
    setMinReliabilityFloor(parsed.data.floor);
    res.json({ floor: getMinReliabilityFloor() ?? null });
  } catch (err: any) {
    res.status(400).json({ error: { message: `Invalid min-reliability-floor: ${err.message}`, type: 'invalid_request_error' } });
  }
});

// Provider-moment failure attribution (opt-in, #1347): tag 429 / 5xx /
// timeout / transport failures as the provider's bad minute so they steer the
// key without counting against the model's reliability. Off by default; the
// ROUTER_PROVIDER_MOMENT_ATTRIBUTION env var pins the behaviour when set.
settingsRouter.get('/provider-moment-attribution', (_req: Request, res: Response) => {
  res.json({ enabled: isProviderMomentAttributionEnabled() });
});

const providerMomentAttributionPutSchema = z.object({
  enabled: z.boolean(),
});

// Update the failure-attribution toggle. Takes effect immediately — the
// setter force-refreshes the stats cache that bakes the filter in.
settingsRouter.put('/provider-moment-attribution', (req: Request, res: Response) => {
  const parsed = providerMomentAttributionPutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid provider-moment-attribution: send {"enabled": true|false}', type: 'invalid_request_error' } });
    return;
  }
  setProviderMomentAttribution(parsed.data.enabled);
  res.json({ enabled: isProviderMomentAttributionEnabled() });
});

// Update the guardrails. Partial: send just the knob you want to change.
// Takes effect on the next request — no restart needed. 0 disables the
// token-budget/breaker knobs; the hop cap must stay within [1, 100].
settingsRouter.put('/guardrails', (req: Request, res: Response) => {
  const parsed = guardrailsPutSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(e => (e.path.length ? `${e.path.join('.')}: ${e.message}` : e.message)).slice(0, 5).join(', ');
    res.status(400).json({ error: { message: `Invalid guardrail settings: ${detail}`, type: 'invalid_request_error' } });
    return;
  }
  if (parsed.data.requestMaxTokensBudget !== undefined) {
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, String(parsed.data.requestMaxTokensBudget));
  }
  if (parsed.data.maxConsecutiveUpstreamFails !== undefined) {
    setSetting(MAX_CONSECUTIVE_UPSTREAM_FAILS_SETTING, String(parsed.data.maxConsecutiveUpstreamFails));
  }
  if (parsed.data.fallbackMaxAttempts !== undefined) {
    setSetting(FALLBACK_MAX_ATTEMPTS_SETTING, String(parsed.data.fallbackMaxAttempts));
  }
  res.json({
    requestMaxTokensBudget: getRequestMaxTokensBudget(),
    maxConsecutiveUpstreamFails: getMaxConsecutiveUpstreamFails(),
    fallbackMaxAttempts: getFallbackMaxAttempts(),
  });
});

// Get the unified API key
settingsRouter.get('/api-key', (_req: Request, res: Response) => {
  res.json({ apiKey: getUnifiedApiKey() });
});

// Regenerate the unified API key
settingsRouter.post('/api-key/regenerate', (_req: Request, res: Response) => {
  const newKey = regenerateUnifiedKey();
  res.json({ apiKey: newKey });
});

// The proxy settings as the dashboard shows them. `proxyUrl` is the proxy in
// effect (kept for older clients); `storedProxyUrl` is only what the dashboard
// saved, and `proxySource` says where the effective one comes from. A form
// that saved `proxyUrl` back would pin an inherited HTTPS_PROXY, ALL_PROXY or
// OS proxy as the dashboard setting (#2384).
function proxySettingsBody() {
  return {
    proxyUrl: getProxyUrl(),
    storedProxyUrl: (getSetting('proxy_url') ?? '').trim(),
    proxySource: getProxyUrlSource(),
    proxyMode: getProxyMode(),
    fetchRelayTokenConfigured: Boolean(getFetchRelayToken()),
    enabled: isProxyEnabled(),
    bypassPlatforms: getProxyBypassPlatforms(),
    active: isProxyActive(),
  };
}

// Get the proxy settings
settingsRouter.get('/proxy', (_req: Request, res: Response) => {
  res.json(proxySettingsBody());
});

// A forward proxy only tunnels the TLS session, so plain http to the proxy is
// fine. A relay is the opposite: the provider API key and the relay token ride
// inside the request it forwards, in the clear, so the hop to the relay has to
// be https unless the relay is on this machine. fetchRelayUrlError owns that
// rule and the boot-time env guard applies the same one.
function proxyUrlError(proxyUrl: string, proxyMode: ProxyMode): string | undefined {
  if (!proxyUrl) return undefined;
  if (proxyMode === 'fetch-relay') return fetchRelayUrlError(proxyUrl);
  try {
    const protocol = new URL(proxyUrl).protocol;
    if (!PROXY_SCHEMES.includes(protocol)) {
      return 'Proxy URL must use http, https, socks5, socks5h, socks4, or socks4a scheme';
    }
  } catch {
    return 'Invalid proxy URL — must be a valid URL like socks5://host:port';
  }
  return undefined;
}

// Set the proxy settings. Accepts partial updates.
// Refuse a dashboard-supplied proxy or relay URL on a blocked address class
// (cloud metadata, link-local; loopback/private when
// FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS is set). Sends the 400 and returns false.
async function proxyAddressAllowed(proxyUrl: string, res: Response): Promise<boolean> {
  if (!proxyUrl) return true;
  const verdict = await assessProxyUrl(proxyUrl);
  if (verdict.allowed) return true;
  res.status(400).json({ error: { message: `Proxy URL is not allowed: ${verdict.reason}`, type: 'invalid_request_error' } });
  return false;
}

settingsRouter.put('/proxy', async (req: Request, res: Response) => {
  const { proxyUrl, proxyMode, fetchRelayToken, enabled, bypassPlatforms } = req.body as {
    proxyUrl?: string;
    proxyMode?: ProxyMode;
    fetchRelayToken?: string;
    enabled?: boolean;
    bypassPlatforms?: string[];
  };

  if (proxyMode !== undefined && !PROXY_MODES.includes(proxyMode)) {
    res.status(400).json({
      error: { message: 'Proxy mode must be forward or fetch-relay', type: 'invalid_request_error' },
    });
    return;
  }

  // Only validate the URL when this request actually decides it. A body that
  // touches neither proxyUrl nor proxyMode — the enabled switch, the
  // per-platform bypass list — must not 400 on an ambient ALL_PROXY value the
  // dashboard never set and cannot fix (getProxyUrl may return exactly that).
  if (typeof proxyUrl === 'string' || proxyMode !== undefined) {
    const nextMode = proxyMode ?? getProxyMode();
    const nextUrl = typeof proxyUrl === 'string' ? proxyUrl.trim() : getProxyUrl();
    const urlError = proxyUrlError(nextUrl, nextMode);
    if (urlError) {
      res.status(400).json({ error: { message: urlError, type: 'invalid_request_error' } });
      return;
    }

    // A new proxy URL or mode decides where every provider request, with its
    // API key, goes next. In fetch-relay mode the relay reads the key in the
    // clear. So this needs the password, like a key export does: a stolen
    // session must not be able to point the keys at its own relay. Saving the
    // same URL and mode again (the form sends both), or clearing the URL,
    // needs nothing.
    const urlChanges = typeof proxyUrl === 'string' && nextUrl !== '' && nextUrl !== getProxyUrl();
    const modeChanges = proxyMode !== undefined && proxyMode !== getProxyMode();
    if (urlChanges || modeChanges) {
      if (typeof proxyUrl === 'string' && !(await proxyAddressAllowed(nextUrl, res))) return;
      if (!passesReauth(req, res, 'change the proxy')) return;
    }
  }

  // --- proxyUrl ---
  if (typeof proxyUrl === 'string') {
    const trimmed = proxyUrl.trim();
    setSetting('proxy_url', trimmed);
    applyProxyUrl(trimmed);
  }

  // --- proxyMode ---
  if (proxyMode !== undefined) {
    setSetting('proxy_mode', proxyMode);
    applyProxyMode(proxyMode);
  }

  // --- fetchRelayToken ---
  // Never return this value from the API. Undefined retains the saved token;
  // an explicit empty string clears it.
  if (typeof fetchRelayToken === 'string') {
    const trimmed = fetchRelayToken.trim();
    setSetting('fetch_relay_token', encodeFetchRelayToken(trimmed));
    applyFetchRelayToken(trimmed);
  }

  // --- enabled ---
  if (typeof enabled === 'boolean') {
    setSetting('proxy_enabled', enabled ? '1' : '0');
    applyProxyEnabled(enabled);
  }

  // --- bypassPlatforms ---
  if (Array.isArray(bypassPlatforms)) {
    const csv = bypassPlatforms.map(s => s.trim()).filter(Boolean).join(',');
    setSetting('proxy_bypass', csv);
    applyProxyBypass(csv);
  }

  res.json(proxySettingsBody());
});

// Test proxy connectivity WITHOUT saving (#863). The dashboard's "Test" button
// sends the DRAFT value; an empty body falls back to the saved proxy URL. The
// probe never persists anything — it only builds a throwaway dispatcher and
// measures a round trip through the (draft or saved) proxy.
/**
 * What the proxy probe should call.
 *
 * The question the Test button answers is "can outbound traffic from THIS
 * install reach the upstreams it routes to", so the target is the /models
 * endpoint of a provider the operator actually holds an enabled key for —
 * preferring one that is not bypassing the proxy, since a bypassed platform
 * would not exercise the proxy at all. PROXY_TEST_URL overrides everything for
 * air-gapped or mirror-only deployments. With no keys at all there is no
 * upstream to name, and only then does the neutral fallback apply.
 */
function proxyProbeTarget(): string {
  const override = (process.env.PROXY_TEST_URL ?? '').trim();
  if (override) return override;

  let platforms: { platform: string }[] = [];
  try {
    platforms = getDb().prepare(
      `SELECT DISTINCT platform FROM api_keys WHERE enabled = 1 ORDER BY platform`,
    ).all() as { platform: string }[];
  } catch {
    return DEFAULT_PROXY_PROBE_TARGET;
  }

  const bypassed = new Set(getProxyBypassPlatforms());
  const candidates = [
    ...platforms.filter(row => !bypassed.has(row.platform)),
    ...platforms.filter(row => bypassed.has(row.platform)),
  ];
  for (const row of candidates) {
    // 'custom' has no single registered base URL, and a provider may expose no
    // OpenAI-style catalog route at all; skip rather than invent one.
    if (row.platform === 'custom') continue;
    const url = (getProvider(row.platform as Platform) as { modelsUrl?: string } | undefined)?.modelsUrl;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url;
  }
  return DEFAULT_PROXY_PROBE_TARGET;
}

settingsRouter.post('/proxy/test', async (req: Request, res: Response) => {
  const { proxyUrl, proxyMode, fetchRelayToken } = (req.body ?? {}) as {
    proxyUrl?: string;
    proxyMode?: ProxyMode;
    fetchRelayToken?: string;
  };
  if (proxyMode !== undefined && !PROXY_MODES.includes(proxyMode)) {
    res.status(400).json({ error: { message: 'Proxy mode must be forward or fetch-relay', type: 'invalid_request_error' } });
    return;
  }
  const mode = proxyMode ?? getProxyMode();
  const url = (proxyUrl ?? '').trim() || getProxyUrl();
  const urlError = proxyUrlError(url, mode);
  if (urlError) {
    res.status(400).json({ error: { message: urlError, type: 'invalid_request_error' } });
    return;
  }
  // The probe reports reachability and latency for the host it is given, so a
  // draft URL gets the same address policy as a saved one. The saved or
  // env-inherited proxy (no draft in the body) is the operator's own setting.
  if ((proxyUrl ?? '').trim() && !(await proxyAddressAllowed(url, res))) return;
  const result = await probeProxyUrl(proxyUrl, {
    targetUrl: proxyProbeTarget(),
    mode,
    relayToken: typeof fetchRelayToken === 'string' && fetchRelayToken.trim()
      ? fetchRelayToken.trim()
      : getFetchRelayToken(),
  });
  res.json(result);
});
