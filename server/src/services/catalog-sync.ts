import { specialistTask, type SpecialistRow } from './specialist-text.js';
import { isToolcallDecision } from '../lib/specialist-ids.js';
import crypto from 'crypto';
import type { Db } from '../db/types.js';
import { getDb, getSetting, setSetting } from '../db/index.js';
import { hasProvider } from '../providers/index.js';
import { MEDIA_PLATFORMS, TRANSCRIPTION_PLATFORMS, VIDEO_PLATFORMS } from './media.js';
import { SEARCH_ENGINE_PLATFORMS, SEARCH_MODALITY } from './search.js';
import { DECISION_MODALITY, CATALOG_DECISION_PLATFORMS } from './decision.js';
import { EMBEDDING_PLATFORMS } from './embeddings.js';
import type { Platform } from '@freellmapi/shared/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import {
  applyAllModelOverrides,
  refreshModelOverrideBaselines,
  applyModelOverrides,
  deleteTombstonedCatalogModels,
  isCatalogModelTombstoned,
  reinstateUpstreamRetiredCatalogModel,
  acknowledgeUpstreamRetirements,
} from './model-state.js';
import { ensureAllModelsInProfiles } from './profile-models.js';
import { applyKeylessDefaults } from './keyless-defaults.js';
import { resolveCatalogCapabilities } from '../lib/model-capabilities.js';

// Generative-media modalities are routed into the separate media_models table
// (see services/media.ts), never into the chat `models` table.
const MEDIA_MODALITIES = new Set(['image', 'audio']);

/**
 * catalog-sync — keeps the local model catalog in step with the published one.
 *
 * Twice a day (and on demand) the server pulls the signed catalog from the
 * catalog service. A valid Premium license key (Bearer) gets the live tier,
 * refreshed every 2-3 days; everyone else gets the monthly snapshot — so free
 * installs still self-heal, just on a slower cadence. The response is verified
 * against a pinned Ed25519 public key over the exact bytes received; anything
 * unsigned or tampered with is discarded, which means a compromised CDN or
 * MITM cannot inject models or quirks into the router.
 *
 * The bundled migrations remain the baseline: a fetched catalog is applied
 * only when it is NEWER than what the binary shipped with (MIN_CATALOG_VERSION
 * below), so a stale monthly snapshot can never roll back models that a newer
 * app version added via migrations.
 */

const DEFAULT_BASE_URL = 'https://api.freellmapi.co';

// The Ed25519 public key the production catalog is signed with. The private
// half was generated on the catalog host and has never left it. Self-hosters
// running their own catalog server can override both via env.
const PINNED_CATALOG_PUBKEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAq9yv4+3EeyMHKsfVYBhkcz1lYgIXSUeHNnN6tNgYX3k=
-----END PUBLIC KEY-----
`;

// Catalogs older than this are ignored. Bump to today's date whenever a model
// migration lands, so the bundled DB is always the floor.
export const MIN_CATALOG_VERSION = '2026.06.07';

const SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // twice daily
const BOOT_DELAY_MS = 10 * 1000; // let the server settle before first sync
const NETWORK_RETRY_DELAY_MS = 1000;
// After a failed scheduled sync, try again sooner than the 12h poll:
// 15 min, 30 min, 1h, 2h, 4h, then the regular interval takes over.
const FAILED_SYNC_RETRY_MS = [15, 30, 60, 120, 240].map((m) => m * 60 * 1000);
const FETCH_TIMEOUT_MS = 20 * 1000;

// settings table keys
export const SETTING_LICENSE_KEY = 'premium_license_key';
export const SETTING_LICENSE_STATUS = 'premium_license_status'; // JSON LicenseStatus
const SETTING_APPLIED_VERSION = 'catalog_applied_version';
const SETTING_APPLIED_TIER = 'catalog_applied_tier';
const SETTING_APPLIED_JSON = 'catalog_applied_json';
const SETTING_LAST_SYNC_MS = 'catalog_last_sync_ms';
const SETTING_LAST_ERROR = 'catalog_last_error';

export function catalogBaseUrl(): string {
  return (process.env.CATALOG_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

let fallbackFetch: FetchLike | null = null;

/**
 * Register a second network stack for calls to the catalog service. The
 * desktop app passes Electron's net.fetch (Chromium: the OS certificate
 * verifier and system proxy, same as a browser). On some Windows PCs Node's
 * fetch could not complete the TLS handshake to api.freellmapi.co, so license
 * activation always showed "HTTP 502" while the same URL opened fine in a
 * browser. Server and Docker installs never set this.
 */
export function setCatalogFallbackFetch(fn: FetchLike | null): void {
  fallbackFetch = fn;
}

function describeFetchError(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } } | undefined;
  const cause = e?.cause?.code ?? e?.cause?.message;
  return cause ? `${e?.message ?? 'fetch failed'} (${cause})` : String(e?.message ?? err);
}

/**
 * fetch() for catalog-service calls. Tries Node's fetch first; when that
 * fails at the network level (not a timeout) and a fallback is registered,
 * retries once through it.
 */
export async function catalogFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (err) {
    if (init?.signal?.aborted) throw err;
    if (fallbackFetch) {
      console.warn(`[catalog-sync] ${describeFetchError(err)}; retrying through the desktop network stack`);
      return fallbackFetch(input, init);
    }
    // Server and Docker installs: one short retry. A dropped keep-alive
    // socket or a brief network blip otherwise fails the license check right
    // after a successful activation, and the next poll is 12h away.
    console.warn(`[catalog-sync] ${describeFetchError(err)}; retrying once`);
    await new Promise((resolve) => setTimeout(resolve, NETWORK_RETRY_DELAY_MS));
    if (init?.signal?.aborted) throw err;
    return fetch(input, init);
  }
}

function catalogPublicKey(): crypto.KeyObject {
  const pem = process.env.CATALOG_PUBKEY ? process.env.CATALOG_PUBKEY.replace(/\\n/g, '\n') : PINNED_CATALOG_PUBKEY;
  return crypto.createPublicKey({ key: pem, format: 'pem' });
}

export interface LicenseStatus {
  valid: boolean;
  plan: 'annual' | 'lifetime' | null;
  status: string | null;
  expiresAt: string | null;
  cancelAtPeriodEnd?: boolean;
  reason?: string;
  checkedAtMs: number;
}

interface CatalogQuirk {
  slug: string;
  title: string;
  body: string;
  severity: 'blocker' | 'warning' | 'info';
  targets: { platform: string | null; modelGlob: string | null }[];
}

interface CatalogModel {
  platform: string;
  modelId: string;
  displayName: string;
  intelligenceRank: number;
  speedRank: number;
  sizeLabel: string;
  limits: { rpm: number | null; rpd: number | null; tpm: number | null; tpd: number | null };
  monthlyTokenBudget: string | null;
  contextWindow: number | null;
  enabled: boolean;
  /** Per platform+model. Absent/null = not checked for this row (#2260): the
   *  app then fills it from lib/model-capabilities.ts, true only where the
   *  vendor documents it. An explicit false always stays false. */
  supportsVision?: boolean | null;
  supportsTools?: boolean | null;
  /** 'text' (default/absent) routes to the chat `models` table; 'image'/'audio'
   *  route to the separate `media_models` table. */
  modality?: string;
  /** Short display note for media models (e.g. "Keyless - up to 1024x1024"). */
  mediaNote?: string;
  /** Adapter request flavor for media rows, where one platform hosts more than
   *  one deployment style (cloudflare images: absent/'json' = JSON body,
   *  'multipart' = form-data, which the FLUX.2 family requires). Mirrors the
   *  same field on CatalogTranscriptionModel and lands in meta_json. */
  requestStyle?: string | null;
}

interface CatalogEmbedding {
  family: string;
  platform: string;
  modelId: string;
  displayName: string;
  dimensions: number;
  maxInputTokens: number | null;
  priority: number;
  enabled: boolean;
  quotaLabel: string;
  /** Optional per-model rate-limit windows, the embedding counterpart of
   *  `CatalogModel.limits`. The chat catalogue carries these under a nested
   *  `limits` object because one chat model has one row; an embedding entry is
   *  already per-provider, so the four windows sit flat on the entry and stay
   *  absent until the catalogue actually knows them. Absent/null = "no
   *  opinion", i.e. the column stays NULL and nothing is throttled — which is
   *  exactly how every row behaved before these columns existed, so an older
   *  catalogue that never publishes them keeps syncing unchanged. */
  rpm?: number | null;
  rpd?: number | null;
  tpm?: number | null;
  tpd?: number | null;
}

interface CatalogTranscriptionModel {
  platform: string;
  modelId: string;
  displayName: string;
  /** Failover order within the STT chain, lower first. */
  priority: number;
  enabled: boolean;
  /** Subtitle formats the provider returns natively (e.g. ['vtt']). */
  subtitleFormats?: string[];
  /** Provider upload ceiling in bytes; absent = the route-wide 25 MB cap. */
  maxBytes?: number | null;
  /** Adapter request flavor where one platform hosts more than one deployment
   *  style (cloudflare: 'json' = base64 JSON body, 'binary' = raw bytes). */
  requestStyle?: string | null;
  /** Short display note, mirrored into media_models.quota_label. */
  quotaLabel?: string;
}

interface CatalogVideoModel {
  platform: string;
  modelId: string;
  displayName: string;
  /** Failover order within the video chain, lower first. */
  priority: number;
  enabled: boolean;
  /** Short display note, mirrored into media_models.quota_label. */
  quotaLabel?: string;
  /** Provider-native deployment id when it differs from the public model id
   *  (for example Hugging Face's fal.ai mapping). */
  providerModelId?: string;
}

interface CatalogSearchEngine {
  platform: string;
  /** Engine id, stored as media_models.model_id (e.g. 'tavily-search'). */
  engineId: string;
  displayName: string;
  /** Failover order within the search chain, lower first. */
  priority: number;
  enabled: boolean;
  /** Short display note, mirrored into media_models.quota_label. */
  quotaLabel?: string;
  creditsPerQuery?: number | null;
  features?: { news?: boolean; answer?: boolean; fullContent?: boolean };
  /** When the engine entered the live (Premium) tier; free installs get it
   *  30 days later through the monthly snapshot. */
  premiumSince?: string;
}

interface CatalogDecisionModel {
  platform: string;
  /** Provider model id, stored as media_models.model_id
   *  (e.g. '@cf/cloudflare/clef-flash', 'inception/mercury-decide:free'). */
  modelId: string;
  displayName: string;
  /** Order within the decision chain for model 'auto', lower first. */
  priority: number;
  enabled: boolean;
  /** Short display note, mirrored into media_models.quota_label. */
  quotaLabel?: string;
  contextWindow?: number;
  /** When the model entered the live (Premium) tier. */
  premiumSince?: string;
}

interface Catalog {
  specialistTextModels?: SpecialistRow[];
  version: string;
  generatedAt: string;
  tier: 'live' | 'monthly';
  models: CatalogModel[];
  /** Optional for backward compatibility with catalogs published before the
   * embedding registry joined the signed freshness feed. */
  embeddings?: CatalogEmbedding[];
  /** Speech-to-text registry, landing in media_models with
   * modality='transcription'. Deliberately a NEW top-level key rather than
   * more `models` entries: deployed binaries that predate the transcription
   * modality would ingest unknown-modality `models` entries as CHAT models,
   * while an unknown optional key is simply ignored by their isCatalog. */
  transcriptionModels?: CatalogTranscriptionModel[];
  /** Text-to-video registry. Kept out of `models` so pre-video binaries ignore
   *  it rather than routing unknown-modality rows through chat. */
  videoModels?: CatalogVideoModel[];
  /** Web search engine registry (#1174), landing in media_models with
   *  modality='search'. A separate optional key for the same reason as
   *  videoModels: binaries that predate search ignore it. */
  searchEngines?: CatalogSearchEngine[];
  /** Decision model registry, landing in media_models with
   *  modality='decision'. Its own optional key, like searchEngines, so
   *  binaries that predate decision models ignore it. */
  decisionModels?: CatalogDecisionModel[];
  /** Platforms the catalog service manages even when this tier ships no rows
   *  for them (#1348): a provider still inside its Premium window, or one the
   *  audit deliberately keeps at zero rows. Names only, never model rows, so
   *  the monthly snapshot can carry it without leaking Premium models. Any
   *  platform listed here is off limits to built-in model discovery. Optional:
   *  older catalogs omit it and older binaries ignore it. */
  managedPlatforms?: string[];
  quirks: CatalogQuirk[];
}

export interface SyncResult {
  ok: boolean;
  action: 'applied' | 'up_to_date' | 'skipped_older' | 'error';
  version?: string;
  tier?: string;
  detail?: string;
  counts?: { updated: number; inserted: number; removed: number; skippedUnknownPlatform: number; quirks: number };
}

/**
 * Why a payload is not a Catalog (#1566): the bare boolean behind isCatalog
 * made every rejected publish read as the same one-line warning — "catalog
 * payload has unexpected shape" — which told an operator nothing about WHICH
 * section broke and made field reports impossible to triage. This runs the
 * same checks as isCatalog but collects a path-labeled reason per failed
 * check (e.g. `embeddings[3].dimensions is not a number`), capped so a
 * garbage body cannot turn the warning into a megabyte of log.
 */
export function catalogShapeProblems(value: unknown): string[] {
  const problems: string[] = [];
  const CAP = 8;
  const fail = (msg: string) => {
    if (problems.length < CAP) problems.push(msg);
  };
  const c = value as Catalog;
  if (!c || typeof c !== 'object') return ['payload is not an object'];
  if (typeof c.version !== 'string') fail('version is not a string');
  if (c.tier !== 'live' && c.tier !== 'monthly') fail(`tier is ${JSON.stringify(c.tier)} (expected "live" or "monthly")`);
  if (!Array.isArray(c.models)) fail('models is not an array');
  if (!Array.isArray(c.quirks)) fail('quirks is not an array');

  const str = (v: unknown) => typeof v === 'string';
  const num = (v: unknown) => typeof v === 'number';
  const bool = (v: unknown) => typeof v === 'boolean';
  // Optional fields split into two null-semantics families, mirroring the
  // original &&-chain exactly: `opt*` accepts only an absent field
  // (null FAILS — e.g. `quotaLabel: null` is a shape error), while `nul*`
  // tolerates an explicit null too (e.g. `maxBytes: null`).
  const optStr = (v: unknown) => v === undefined || str(v);
  const optNum = (v: unknown) => v === undefined || num(v);
  const nulStr = (v: unknown) => v === undefined || v === null || str(v);
  const nulNum = (v: unknown) => v === undefined || v === null || num(v);

  const each = (name: string, check: (m: any) => string | null) => {
    const arr = (c as any)[name];
    if (arr === undefined) return;
    if (!Array.isArray(arr)) {
      fail(`${name} is present but not an array`);
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      const why = check(arr[i]);
      if (why) {
        fail(`${name}[${i}] ${why}`);
        // One bad entry condemns the payload; report a few more, then stop.
        if (problems.length >= CAP) return;
      }
    }
  };

  each('embeddings', (m) => {
    if (!str(m?.family)) return 'family is not a string';
    if (!str(m?.platform)) return 'platform is not a string';
    if (!str(m?.modelId)) return 'modelId is not a string';
    if (!str(m?.displayName)) return 'displayName is not a string';
    if (!num(m?.dimensions)) return 'dimensions is not a number';
    if (!num(m?.priority)) return 'priority is not a number';
    if (!bool(m?.enabled)) return 'enabled is not a boolean';
    // The four rate-limit windows are OPTIONAL (an older catalogue omits them
    // entirely) and nullable (the catalogue may know a model has no published
    // cap). A present value has to be a whole, non-negative count of
    // requests/tokens — a string here would land in an INTEGER column and
    // silently coerce, so reject the payload instead of storing nonsense.
    for (const key of ['rpm', 'rpd', 'tpm', 'tpd'] as const) {
      const value = m?.[key];
      if (value === undefined || value === null) continue;
      if (!num(value) || !Number.isInteger(value) || value < 0) {
        return `${key} is not a non-negative integer`;
      }
    }
    return null;
  });
  each('transcriptionModels', (m) => {
    if (!str(m?.platform)) return 'platform is not a string';
    if (!str(m?.modelId)) return 'modelId is not a string';
    if (!str(m?.displayName)) return 'displayName is not a string';
    if (!num(m?.priority)) return 'priority is not a number';
    if (!bool(m?.enabled)) return 'enabled is not a boolean';
    if (m?.subtitleFormats !== undefined && !(Array.isArray(m.subtitleFormats) && m.subtitleFormats.every((f: unknown) => typeof f === 'string'))) return 'subtitleFormats is not a string array';
    if (!nulNum(m?.maxBytes)) return 'maxBytes is not a number';
    if (!nulStr(m?.requestStyle)) return 'requestStyle is not a string';
    return null;
  });
  each('videoModels', (m) => {
    if (!str(m?.platform)) return 'platform is not a string';
    if (!str(m?.modelId)) return 'modelId is not a string';
    if (!str(m?.displayName)) return 'displayName is not a string';
    if (!num(m?.priority)) return 'priority is not a number';
    if (!bool(m?.enabled)) return 'enabled is not a boolean';
    if (!optStr(m?.quotaLabel)) return 'quotaLabel is not a string';
    if (!optStr(m?.providerModelId)) return 'providerModelId is not a string';
    return null;
  });
  // `models` and `quirks` are required: only walk them when the array check
  // above passed, mirroring the original &&-chain's short-circuit.
  if (Array.isArray(c.models)) {
    each('models', (m) => {
      if (!str(m?.platform)) return 'platform is not a string';
      if (!str(m?.modelId)) return 'modelId is not a string';
      if (!str(m?.displayName)) return 'displayName is not a string';
      if (!bool(m?.enabled)) return 'enabled is not a boolean';
      if (!nulStr(m?.requestStyle)) return 'requestStyle is not a string';
      if (!m?.limits || typeof m.limits !== 'object') return 'limits is missing';
      return null;
    });
  }
  each('searchEngines', (m) => {
    if (!str(m?.platform)) return 'platform is not a string';
    if (!str(m?.engineId)) return 'engineId is not a string';
    if (!str(m?.displayName)) return 'displayName is not a string';
    if (!num(m?.priority)) return 'priority is not a number';
    if (!bool(m?.enabled)) return 'enabled is not a boolean';
    if (!optStr(m?.quotaLabel)) return 'quotaLabel is not a string';
    if (!nulNum(m?.creditsPerQuery)) return 'creditsPerQuery is not a number';
    if (m?.features !== undefined && !(typeof m.features === 'object' && m.features !== null)) return 'features is not an object';
    if (!optStr(m?.premiumSince)) return 'premiumSince is not a string';
    return null;
  });
  each('specialistTextModels', (m) => !str(m?.platform) || !str(m?.modelId) || !str(m?.displayName) || typeof m?.enabled !== 'boolean' || !['translation','summarization'].includes(m?.task) ? 'invalid specialist model' : null);
  each('decisionModels', (m) => {
    if (!str(m?.platform)) return 'platform is not a string';
    if (!str(m?.modelId)) return 'modelId is not a string';
    if (!str(m?.displayName)) return 'displayName is not a string';
    if (!num(m?.priority)) return 'priority is not a number';
    if (!bool(m?.enabled)) return 'enabled is not a boolean';
    if (!optStr(m?.quotaLabel)) return 'quotaLabel is not a string';
    if (!optNum(m?.contextWindow)) return 'contextWindow is not a number';
    if (!optStr(m?.premiumSince)) return 'premiumSince is not a string';
    return null;
  });
  if (c.managedPlatforms !== undefined) {
    if (!Array.isArray(c.managedPlatforms)) fail('managedPlatforms is not an array');
    else if (!c.managedPlatforms.every((p) => typeof p === 'string')) fail('managedPlatforms contains a non-string entry');
  }
  if (Array.isArray(c.quirks)) {
    each('quirks', (q) => {
      if (!str(q?.slug)) return 'slug is not a string';
      if (!Array.isArray(q?.targets)) return 'targets is not an array';
      return null;
    });
  }
  return problems;
}

/** Minimal structural check — enough to fail loudly on a wrong/garbled body.
 *  catalogShapeProblems is the diagnostic twin; keep them in lockstep. */
function isCatalog(value: unknown): value is Catalog {
  return catalogShapeProblems(value).length === 0;
}

/**
 * Apply a verified catalog to the local DB inside one transaction.
 *
 * Rules of engagement with user data:
 *  - metadata (name, ranks, limits, context, capabilities) tracks the catalog
 *    unless the user has an explicit local override;
 *  - catalog enabled=false force-disables (the model is dead upstream) when
 *    the catalog turns it off: the row is new to this install, or the
 *    previously applied catalog listed it enabled or not at all. A catalog
 *    that already listed it disabled has nothing new to say, so a user who
 *    turned it on since keeps it on (#2518), across boot re-applies and new
 *    versions alike. enabled=true never re-enables a model the user turned
 *    off themselves;
 *  - rows the user created (models.source = 'user': custom providers,
 *    declarative config, admin adds) are never updated, never deleted, and
 *    never adopted — on a platform:model_id collision the user row wins and
 *    the catalog entry is skipped outright; the same rule now applies to
 *    embedding_models.source, so an embedding model the operator registered
 *    on a native platform survives a catalog that does not list it;
 *    media_models.source follows the same rule for every media modality;
 *  - catalog models the user deleted stay deleted via tombstones, while models
 *    auto-retired from an upstream 410/end-of-life response (#634) are only
 *    disabled — a catalog that still lists them does NOT lift the retirement
 *    (it can be behind the provider); one that lists them enabled again after
 *    an earlier catalog dropped or disabled them does;
 *  - models that vanished from the catalog are deleted, exactly like the
 *    dead-model migrations do (fallback_config row first, FK order);
 *  - rows found by built-in model discovery (models.source = 'discovered',
 *    #1348) are a stopgap for platforms the catalog does not manage. The
 *    catalog outranks them: a listed platform:model_id adopts the discovered
 *    row as a catalog row, and once the catalog manages a platform at all,
 *    every other discovered row on it is retired.
 */
/** models.source for rows written by built-in model discovery (#1348). */
export const DISCOVERED_MODEL_SOURCE = 'discovered';

/** Every platform a catalog document manages: any row in any registry, plus
 *  the names-only managedPlatforms list. */
function catalogPlatforms(catalog: Catalog): Set<string> {
  const platforms = new Set<string>();
  for (const m of catalog.models) platforms.add(m.platform);
  for (const m of catalog.embeddings ?? []) platforms.add(m.platform);
  for (const m of catalog.transcriptionModels ?? []) platforms.add(m.platform);
  for (const m of catalog.videoModels ?? []) platforms.add(m.platform);
  for (const e of catalog.searchEngines ?? []) platforms.add(e.platform);
  for (const m of catalog.decisionModels ?? []) platforms.add(m.platform);
  for (const m of catalog.specialistTextModels ?? []) platforms.add(m.platform);
  for (const p of catalog.managedPlatforms ?? []) platforms.add(p);
  return platforms;
}

let appliedPlatformsCache: { raw: string; platforms: Set<string> } | null = null;

/**
 * Platforms the catalog applied on this install manages (see catalogPlatforms),
 * read from the cached verified document. Empty when no catalog has been
 * applied yet. Built-in model discovery treats every platform in here as off
 * limits, so the audited catalog, not an upstream /models list, decides what
 * those providers serve.
 */
export function appliedCatalogPlatforms(db: Db): Set<string> {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING_APPLIED_JSON) as { value: string } | undefined;
  const raw = row?.value ?? '';
  if (appliedPlatformsCache && appliedPlatformsCache.raw === raw) return appliedPlatformsCache.platforms;
  let platforms = new Set<string>();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isCatalog(parsed)) platforms = catalogPlatforms(parsed);
    } catch { /* an unreadable cache manages nothing; the DB checks still apply */ }
  }
  appliedPlatformsCache = { raw, platforms };
  return platforms;
}

export function applyCatalog(db: Db, catalog: Catalog): NonNullable<SyncResult['counts']> {
  // One transaction for the whole apply (#1047): the body runs hundreds of
  // individual statements, and under WAL each one outside a transaction is its
  // own commit + fsync executed on the event loop. On slow storage that made
  // the 12-hourly sync freeze every in-flight request — including the 3-query
  // profile-activate POST — for minutes.
  return db.transaction(() => applyCatalogInner(db, catalog))();
}

/**
 * True when this document can say anything we have not already acted on.
 *
 * `reapplyCachedCatalog` deliberately re-applies the very document that is
 * already marked applied — its job is to undo the baseline drift that boot
 * migrations reintroduce. A replay therefore re-presents stale data as if it
 * were a fresh verdict. The fetched path reaches `applyCatalog` only behind
 * `syncCatalog`'s own same-as-applied guard, so for that path the check is
 * always true and nothing changes.
 */
function catalogBringsNewEvidence(catalog: Catalog): boolean {
  return getSetting(SETTING_APPLIED_VERSION) !== catalog.version || getSetting(SETTING_APPLIED_TIER) !== catalog.tier;
}

/** Catalog sections that carry rows with an `enabled` flag. */
const ENABLED_SECTIONS = [
  'models', 'embeddings', 'transcriptionModels', 'videoModels',
  'searchEngines', 'decisionModels', 'specialistTextModels',
] as const;
type EnabledSection = typeof ENABLED_SECTIONS[number];

/**
 * Rows the previously applied catalog (the cached document, still the old one
 * while an apply runs) listed as disabled, keyed `section|platform:id`. For
 * these the catalog's "off" is old news: the local row already went through it,
 * so its current state is the user's own choice (#2518).
 */
function previouslyDisabledRows(db: Db): Set<string> {
  const keys = new Set<string>();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING_APPLIED_JSON) as { value: string } | undefined;
  if (!row?.value) return keys;
  let prev: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object') return keys;
    prev = parsed as Record<string, unknown>;
  } catch { return keys; }
  for (const section of ENABLED_SECTIONS) {
    const rows = prev[section];
    if (!Array.isArray(rows)) continue;
    for (const r of rows as Array<Record<string, unknown>>) {
      const id = section === 'searchEngines' ? r?.engineId : r?.modelId;
      if (r?.enabled === false && typeof r.platform === 'string' && typeof id === 'string') {
        keys.add(`${section}|${r.platform}:${id}`);
      }
    }
  }
  return keys;
}

function applyCatalogInner(db: Db, catalog: Catalog): NonNullable<SyncResult['counts']> {
  const counts = { updated: 0, inserted: 0, removed: 0, skippedUnknownPlatform: 0, quirks: 0 };
  // Read once: the applied-version settings are only written after this
  // transaction returns, so they cannot change underneath the loop.
  const newEvidence = catalogBringsNewEvidence(catalog);
  // `enabled` for a row that already exists: a local disable always survives;
  // a catalog disable wins only when it is news (see previouslyDisabledRows).
  const prevDisabled = previouslyDisabledRows(db);
  const keepEnabled = (section: EnabledSection, platform: string, id: string, listed: boolean, current: number) =>
    listed || prevDisabled.has(`${section}|${platform}:${id}`) ? current : 0;

  const selectModel = db.prepare('SELECT id, enabled, source FROM models WHERE platform = ? AND model_id = ?');
  const updateModel = db.prepare(`
    UPDATE models SET
      display_name = @displayName, intelligence_rank = @intelligenceRank, speed_rank = @speedRank,
      size_label = @sizeLabel, rpm_limit = @rpm, rpd_limit = @rpd, tpm_limit = @tpm, tpd_limit = @tpd,
      monthly_token_budget = @monthlyTokenBudget, context_window = @contextWindow,
      supports_vision = @supportsVision, supports_tools = @supportsTools,
      enabled = @enabled
    WHERE id = @id
  `);
  const adoptModel = db.prepare("UPDATE models SET source = 'catalog' WHERE id = ?");
  const insertModel = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window,
                        enabled, supports_vision, supports_tools, source)
    VALUES (@platform, @modelId, @displayName, @intelligenceRank, @speedRank, @sizeLabel,
            @rpm, @rpd, @tpm, @tpd, @monthlyTokenBudget, @contextWindow,
            @enabled, @supportsVision, @supportsTools, 'catalog')
  `);

  // Generative-media models go to their own table (never the chat router's pool).
  const selectMedia = db.prepare('SELECT id, enabled, source FROM media_models WHERE platform = ? AND model_id = ?');
  const updateMedia = db.prepare(`
    UPDATE media_models SET
      display_name = @displayName, modality = @modality, priority = @priority,
      quota_label = @quotaLabel, enabled = @enabled, meta_json = @metaJson
    WHERE id = @id
  `);
  const insertMedia = db.prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, meta_json, source)
    VALUES (@platform, @modelId, @displayName, @modality, @priority, @enabled, @quotaLabel, @metaJson, 'catalog')
  `);
  // Transcription rows share media_models but carry adapter metadata in
  // meta_json (subtitle capability, upload ceiling, request flavor).
  const updateTranscription = db.prepare(`
    UPDATE media_models SET
      display_name = @displayName, modality = 'transcription', priority = @priority,
      quota_label = @quotaLabel, enabled = @enabled, meta_json = @metaJson
    WHERE id = @id
  `);
  const insertTranscription = db.prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, meta_json, source)
    VALUES (@platform, @modelId, @displayName, 'transcription', @priority, @enabled, @quotaLabel, @metaJson, 'catalog')
  `);
  const selectEmbedding = db.prepare(
    'SELECT id, enabled, source FROM embedding_models WHERE platform = ? AND model_id = ?',
  );
  const updateEmbedding = db.prepare(`
    UPDATE embedding_models SET
      family = @family, display_name = @displayName, dimensions = @dimensions,
      max_input_tokens = @maxInputTokens, priority = @priority,
      quota_label = @quotaLabel, enabled = @enabled,
      rpm_limit = @rpm, rpd_limit = @rpd, tpm_limit = @tpm, tpd_limit = @tpd
    WHERE id = @id
  `);
  const insertEmbedding = db.prepare(`
    INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, max_input_tokens,
       priority, enabled, quota_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit, source)
    VALUES
      (@family, @platform, @modelId, @displayName, @dimensions, @maxInputTokens,
       @priority, @enabled, @quotaLabel, @rpm, @rpd, @tpm, @tpd, 'catalog')
  `);

  const apply = db.transaction(() => {
    const inCatalog = new Set<string>();
    const listedEnabled = new Set<string>();
    const inMediaCatalog = new Set<string>();
    const inEmbeddingCatalog = new Set<string>();
    const inTranscriptionCatalog = new Set<string>();
    const inVideoCatalog = new Set<string>();
    const inSearchCatalog = new Set<string>();
    const inDecisionCatalog = new Set<string>();
    // Historical audio entries can duplicate a dedicated STT row. The STT
    // registry is authoritative; a disabled legacy listing must not disable
    // its still-enabled transcription route in the shared media table.
    const dedicatedTranscriptions = new Set((catalog.transcriptionModels ?? [])
      .filter(m => TRANSCRIPTION_PLATFORMS.has(m.platform)).map(m => `${m.platform}:${m.modelId}`));

    for (const m of catalog.models) {
      // Media modalities are gated on MEDIA_PLATFORMS (decoupled from the chat
      // provider registry) and routed to media_models, then skip the chat path.
      const modality = m.modality ?? 'text';
      if (modality === 'audio' && dedicatedTranscriptions.has(`${m.platform}:${m.modelId}`)) continue;
      if (MEDIA_MODALITIES.has(modality)) {
        if (!MEDIA_PLATFORMS.has(m.platform)) {
          counts.skippedUnknownPlatform++;
          continue;
        }
        if (isCatalogModelTombstoned(db, 'media', m.platform, m.modelId)) continue;
        inMediaCatalog.add(`${m.platform}:${m.modelId}`);
        const mrow = selectMedia.get(m.platform, m.modelId) as { id: number; enabled: number; source: string } | undefined;
        if (mrow && mrow.source === 'user') continue;
        // Generative-media meta carries only the adapter request flavor today;
        // a row without one stores NULL so the adapter keeps its default.
        const mmeta: Record<string, unknown> = {};
        if (typeof m.requestStyle === 'string') mmeta.requestStyle = m.requestStyle;
        const mfields = {
          displayName: m.displayName,
          modality,
          priority: m.intelligenceRank ?? 0,
          quotaLabel: m.mediaNote ?? '',
          metaJson: Object.keys(mmeta).length > 0 ? JSON.stringify(mmeta) : null,
        };
        if (mrow) {
          const enabled = keepEnabled('models', m.platform, m.modelId, m.enabled, mrow.enabled); // local disable wins
          updateMedia.run({ ...mfields, id: mrow.id, enabled });
          counts.updated++;
        } else {
          insertMedia.run({ ...mfields, platform: m.platform, modelId: m.modelId, enabled: m.enabled ? 1 : 0 });
          counts.inserted++;
        }
        continue;
      }

      if (specialistTask(m.modelId, m.platform) || isToolcallDecision(m.platform,m.modelId) || m.platform === 'custom' || !hasProvider(m.platform as Platform)) {
        // An older binary may receive models for providers it cannot route yet;
        // skip them — they will appear after the user updates the app.
        counts.skippedUnknownPlatform++;
        continue;
      }
      if (isCatalogModelTombstoned(db, 'chat', m.platform, m.modelId)) continue;
      // A model auto-retired from a 410/end-of-life response (#634) is disabled,
      // not deleted. A catalog that still lists it enabled does not lift that:
      // the catalog can be behind the provider. Only a catalog that lists it
      // enabled AGAIN, after an earlier one since the retirement listed it
      // disabled or left it out, lifts it (see acknowledgeUpstreamRetirements
      // below). Only for a catalog we have not applied yet: `reapplyCachedCatalog`
      // replays the snapshot the retirement already came after.
      if (m.enabled) listedEnabled.add(`${m.platform}:${m.modelId}`);
      if (m.enabled && newEvidence) reinstateUpstreamRetiredCatalogModel(db, m.platform, m.modelId);
      inCatalog.add(`${m.platform}:${m.modelId}`);

      const row = selectModel.get(m.platform, m.modelId) as
        | { id: number; enabled: number; source: string }
        | undefined;
      // Collision rule: if the user hand-added a model and the catalog later
      // ships the same platform:model_id, the user row wins — the catalog
      // neither clobbers its metadata nor adopts it (same spirit as the
      // never-touch rule for custom-provider models). The row also survives
      // the prune below because the delete pass only considers source='catalog'.
      if (row && row.source === 'user') continue;
      // #1348: a DISCOVERED row is the opposite case. Discovery only fills a
      // gap the catalog left, so once the catalog lists the model it takes the
      // row over: the metadata below replaces discovery's guesses and the row
      // becomes catalog-owned (pruned with the catalog from then on). Local
      // disables survive, like on any catalog row.
      if (row && row.source === DISCOVERED_MODEL_SOURCE) adoptModel.run(row.id);
      const fields = {
        displayName: m.displayName,
        intelligenceRank: m.intelligenceRank,
        speedRank: m.speedRank,
        sizeLabel: m.sizeLabel,
        rpm: m.limits.rpm,
        rpd: m.limits.rpd,
        tpm: m.limits.tpm,
        tpd: m.limits.tpd,
        monthlyTokenBudget: m.monthlyTokenBudget,
        contextWindow: m.contextWindow,
        ...resolveCatalogCapabilities(m),
      };
      if (row) {
        // A new catalog disable wins (dead upstream); a local choice also wins.
        const enabled = keepEnabled('models', m.platform, m.modelId, m.enabled, row.enabled);
        updateModel.run({ ...fields, id: row.id, enabled });
        refreshModelOverrideBaselines(db, m.platform, m.modelId);
        applyModelOverrides(db, m.platform, m.modelId);
        counts.updated++;
      } else {
        insertModel.run({ ...fields, platform: m.platform, modelId: m.modelId, enabled: m.enabled ? 1 : 0 });
        refreshModelOverrideBaselines(db, m.platform, m.modelId);
        applyModelOverrides(db, m.platform, m.modelId);
        counts.inserted++;
      }
    }

    // Video models use their own optional full snapshot. Older catalogs omit
    // the key and leave existing video rows untouched; older binaries ignore
    // the key entirely, which is why these rows must not live in models[].
    if (catalog.videoModels) {
      for (const m of catalog.videoModels) {
        if (!VIDEO_PLATFORMS.has(m.platform)) {
          counts.skippedUnknownPlatform++;
          continue;
        }
        if (isCatalogModelTombstoned(db, 'media', m.platform, m.modelId)) continue;
        inVideoCatalog.add(`${m.platform}:${m.modelId}`);
        const meta = typeof m.providerModelId === 'string'
          ? JSON.stringify({ providerModelId: m.providerModelId })
          : null;
        const fields = {
          displayName: m.displayName,
          modality: 'video',
          priority: m.priority,
          quotaLabel: m.quotaLabel ?? '',
          metaJson: meta,
        };
        const row = selectMedia.get(m.platform, m.modelId) as { id: number; enabled: number; source: string } | undefined;
        if (row && row.source === 'user') continue;
        if (row) {
          const enabled = keepEnabled('videoModels', m.platform, m.modelId, m.enabled, row.enabled);
          updateMedia.run({ ...fields, id: row.id, enabled });
          counts.updated++;
        } else {
          insertMedia.run({ ...fields, platform: m.platform, modelId: m.modelId, enabled: m.enabled ? 1 : 0 });
          counts.inserted++;
        }
      }
    }

    // Search engines (#1174): their own optional full snapshot, exactly like
    // video. A catalog without the key leaves existing engine rows alone.
    // A local disable survives (catalog enable never overrides it) and the
    // dashboard's local engine order lives in settings, not in `priority`.
    if (catalog.searchEngines) {
      for (const e of catalog.searchEngines) {
        if (!SEARCH_ENGINE_PLATFORMS.has(e.platform)) {
          counts.skippedUnknownPlatform++;
          continue;
        }
        if (isCatalogModelTombstoned(db, 'media', e.platform, e.engineId)) continue;
        inSearchCatalog.add(`${e.platform}:${e.engineId}`);
        const meta: Record<string, unknown> = {};
        if (e.creditsPerQuery !== undefined) meta.creditsPerQuery = e.creditsPerQuery;
        if (e.features && typeof e.features === 'object') {
          meta.features = {
            ...(typeof e.features.news === 'boolean' ? { news: e.features.news } : {}),
            ...(typeof e.features.answer === 'boolean' ? { answer: e.features.answer } : {}),
            ...(typeof e.features.fullContent === 'boolean' ? { fullContent: e.features.fullContent } : {}),
          };
        }
        if (typeof e.premiumSince === 'string') meta.premiumSince = e.premiumSince;
        const fields = {
          displayName: e.displayName,
          modality: SEARCH_MODALITY,
          priority: e.priority,
          quotaLabel: e.quotaLabel ?? '',
          metaJson: JSON.stringify(meta),
        };
        const row = selectMedia.get(e.platform, e.engineId) as { id: number; enabled: number; source: string } | undefined;
        if (row && row.source === 'user') continue;
        if (row) {
          const enabled = keepEnabled('searchEngines', e.platform, e.engineId, e.enabled, row.enabled);
          updateMedia.run({ ...fields, id: row.id, enabled });
          counts.updated++;
        } else {
          insertMedia.run({ ...fields, platform: e.platform, modelId: e.engineId, enabled: e.enabled ? 1 : 0 });
          counts.inserted++;
        }
      }
    }

    // A separate registry: older binaries ignore it rather than treating it as chat.
    const specialistIds = new Set<string>();
    for (const m of catalog.specialistTextModels ?? []) {
      if (specialistTask(m.modelId, m.platform) !== m.task) { counts.skippedUnknownPlatform++; continue; }
      if (isCatalogModelTombstoned(db, 'media', m.platform, m.modelId)) continue;
      specialistIds.add(m.platform+':'+m.modelId);
      const row = selectMedia.get(m.platform, m.modelId) as {id:number;enabled:number;source:string}|undefined;
      if (row && row.source === 'user') continue;
      const fields = {displayName:m.displayName, modality:m.task, priority:0, quotaLabel:m.quotaLabel ?? '', metaJson:null};
      if (row) { updateMedia.run({...fields, id:row.id, enabled:keepEnabled('specialistTextModels', m.platform, m.modelId, m.enabled, row.enabled)}); counts.updated++; }
      else { insertMedia.run({...fields, platform:m.platform, modelId:m.modelId, enabled:m.enabled ? 1 : 0}); counts.inserted++; }
    }
    // A downgrade to a free snapshot lacking the registry must revoke these rows.
    for (const row of db.prepare("SELECT id,platform,model_id FROM media_models WHERE modality IN ('translation','summarization') AND source = 'catalog'").all() as {id:number;platform:string;model_id:string}[]) {
      if (!specialistIds.has(row.platform+':'+row.model_id)) { db.prepare('DELETE FROM media_models WHERE id=?').run(row.id); counts.removed++; }
    }

    // Decision models: their own optional full snapshot, like search engines.
    // They ride on the platform's existing keys and never enter chat routing.
    if (catalog.decisionModels) {
      for (const m of catalog.decisionModels) {
        if (!CATALOG_DECISION_PLATFORMS.has(m.platform)) {
          counts.skippedUnknownPlatform++;
          continue;
        }
        if (isCatalogModelTombstoned(db, 'media', m.platform, m.modelId)) continue;
        inDecisionCatalog.add(`${m.platform}:${m.modelId}`);
        const meta: Record<string, unknown> = {};
        if (typeof m.contextWindow === 'number') meta.contextWindow = m.contextWindow;
        if (typeof m.premiumSince === 'string') meta.premiumSince = m.premiumSince;
        const fields = {
          displayName: m.displayName,
          modality: DECISION_MODALITY,
          priority: m.priority,
          quotaLabel: m.quotaLabel ?? '',
          metaJson: JSON.stringify(meta),
        };
        const row = selectMedia.get(m.platform, m.modelId) as { id: number; enabled: number; source: string } | undefined;
        if (row && row.source === 'user') continue;
        if (row) {
          const enabled = keepEnabled('decisionModels', m.platform, m.modelId, m.enabled, row.enabled);
          updateMedia.run({ ...fields, id: row.id, enabled });
          counts.updated++;
        } else {
          insertMedia.run({ ...fields, platform: m.platform, modelId: m.modelId, enabled: m.enabled ? 1 : 0 });
          counts.inserted++;
        }
      }
    }

    // Embeddings are their own full snapshot. Older catalogs omit this field;
    // in that case retain the app's bundled embedding baseline untouched.
    if (catalog.embeddings) {
      for (const m of catalog.embeddings) {
        if (!EMBEDDING_PLATFORMS.has(m.platform)) {
          counts.skippedUnknownPlatform++;
          continue;
        }
        inEmbeddingCatalog.add(`${m.platform}:${m.modelId}`);
        const row = selectEmbedding.get(m.platform, m.modelId) as { id: number; enabled: number; source: string } | undefined;
        // A row the operator owns wins outright, exactly like the chat path:
        // the catalog neither clobbers its metadata nor adopts it, and the
        // prune below leaves it alone because it is not source='catalog'.
        if (row && row.source === 'user') continue;
        const fields = {
          family: m.family,
          displayName: m.displayName,
          dimensions: m.dimensions,
          maxInputTokens: m.maxInputTokens,
          priority: m.priority,
          quotaLabel: m.quotaLabel,
          // Catalogue metadata always wins, exactly like the chat path: a
          // published cap replaces whatever the row carried, and an omitted
          // one writes NULL ("no opinion") rather than reviving an old value.
          rpm: m.rpm ?? null,
          rpd: m.rpd ?? null,
          tpm: m.tpm ?? null,
          tpd: m.tpd ?? null,
        };
        if (row) {
          const enabled = keepEnabled('embeddings', m.platform, m.modelId, m.enabled, row.enabled); // new catalog and local disables both win
          updateEmbedding.run({ ...fields, id: row.id, enabled });
          counts.updated++;
        } else {
          insertEmbedding.run({
            ...fields,
            platform: m.platform,
            modelId: m.modelId,
            enabled: m.enabled ? 1 : 0,
          });
          counts.inserted++;
        }
      }
    }

    // Transcription models are their own full snapshot, routed into
    // media_models with modality='transcription' and gated on
    // TRANSCRIPTION_PLATFORMS the way MEDIA_PLATFORMS gates the generative
    // rows. Older catalogs omit this key; keep existing rows untouched then.
    if (catalog.transcriptionModels) {
      for (const m of catalog.transcriptionModels) {
        if (!TRANSCRIPTION_PLATFORMS.has(m.platform)) {
          counts.skippedUnknownPlatform++;
          continue;
        }
        if (isCatalogModelTombstoned(db, 'media', m.platform, m.modelId)) continue;
        inTranscriptionCatalog.add(`${m.platform}:${m.modelId}`);
        const meta: Record<string, unknown> = {};
        if (m.subtitleFormats?.length) meta.subtitleFormats = m.subtitleFormats;
        if (typeof m.maxBytes === 'number') meta.maxBytes = m.maxBytes;
        if (typeof m.requestStyle === 'string') meta.requestStyle = m.requestStyle;
        const fields = {
          displayName: m.displayName,
          priority: m.priority,
          quotaLabel: m.quotaLabel ?? '',
          metaJson: Object.keys(meta).length > 0 ? JSON.stringify(meta) : null,
        };
        const row = selectMedia.get(m.platform, m.modelId) as { id: number; enabled: number; source: string } | undefined;
        if (row && row.source === 'user') continue;
        if (row) {
          const enabled = keepEnabled('transcriptionModels', m.platform, m.modelId, m.enabled, row.enabled); // new catalog and local disables both win
          updateTranscription.run({ ...fields, id: row.id, enabled });
          counts.updated++;
        } else {
          insertTranscription.run({ ...fields, platform: m.platform, modelId: m.modelId, enabled: m.enabled ? 1 : 0 });
          counts.inserted++;
        }
      }
    }

    counts.removed += deleteTombstonedCatalogModels(db);
    applyAllModelOverrides(db);

    // Ensure every model has a fallback_config row (same invariant migrations keep).
    const missingFb = db
      .prepare(
        `SELECT m.id FROM models m LEFT JOIN fallback_config f ON m.id = f.model_db_id WHERE f.id IS NULL`,
      )
      .all() as { id: number }[];
    if (missingFb.length > 0) {
      const maxPriority = (db.prepare('SELECT COALESCE(MAX(priority), 0) AS mx FROM fallback_config').get() as { mx: number }).mx;
      const addFb = db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)');
      missingFb.forEach((r, i) => addFb.run(r.id, maxPriority + 1 + i));
    }
    ensureAllModelsInProfiles(db);

    // A newer catalog that lists an upstream-retired model disabled, or not at
    // all, agrees it is gone. Mark that, so a later catalog that lists it
    // enabled again can lift the retirement. Runs after the loop above, so this
    // catalog's own listing never both acknowledges and lifts.
    if (newEvidence) acknowledgeUpstreamRetirements(db, listedEnabled);

    // Remove catalog-managed models that the catalog no longer lists.
    // Ownership is decided by the `source` provenance column: only rows the
    // catalog itself created are prune candidates. Rows with source='user'
    // (declarative config, admin adds, custom endpoints) are never deleted
    // here, no matter what their size_label or platform says — that replaces
    // the old size_label NOT IN ('User','Custom') heuristic, which lost user
    // rows whose label didn't follow the convention. The platform/key_id
    // predicates stay as belt and braces.
    const candidates = db
      .prepare(`
        SELECT id, platform, model_id
          FROM models
         WHERE platform != 'custom'
           AND key_id IS NULL
           AND source = 'catalog'
      `)
      .all() as { id: number; platform: string; model_id: string }[];
    const deleteFb = db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?');
    const deleteModel = db.prepare('DELETE FROM models WHERE id = ?');
    for (const c of candidates) {
      if (!hasProvider(c.platform as Platform)) continue; // not catalog-managed by this binary
      if (!inCatalog.has(`${c.platform}:${c.model_id}`)) {
        deleteFb.run(c.id);
        deleteModel.run(c.id);
        counts.removed++;
      }
    }

    // #1348: retire discovered rows on every platform the catalog now
    // manages. A platform counts as managed when this catalog carries ANY row
    // for it (chat, media, embedding, STT or video; enabled or disabled, since
    // a disabled row is still an audit verdict) or names it in
    // managedPlatforms. Rows the catalog listed were adopted above and are
    // source='catalog' by now, so what is left is exactly the discovered
    // stopgap the catalog has superseded.
    const managed = catalogPlatforms(catalog);
    const discoveredRows = db
      .prepare('SELECT id, platform FROM models WHERE source = ?')
      .all(DISCOVERED_MODEL_SOURCE) as { id: number; platform: string }[];
    for (const d of discoveredRows) {
      if (!managed.has(d.platform)) continue;
      deleteFb.run(d.id);
      deleteModel.run(d.id);
      counts.removed++;
    }

    // #1516: sweep rows pinned to keys that no longer exist. The DELETE-key
    // cascade in routes/keys.ts removes these at delete time; this is the
    // backstop for orphans from older builds or manual DB edits. Shared rows
    // (key_id NULL) are never touched — only key-bound rows whose key is gone.
    const orphanChat = db
      .prepare('SELECT id FROM models WHERE key_id IS NOT NULL AND key_id NOT IN (SELECT id FROM api_keys)')
      .all() as { id: number }[];
    for (const o of orphanChat) {
      deleteFb.run(o.id);
      deleteModel.run(o.id);
      counts.removed++;
    }
    counts.removed += (db.prepare('DELETE FROM embedding_models WHERE key_id IS NOT NULL AND key_id NOT IN (SELECT id FROM api_keys)').run().changes as number);
    counts.removed += (db.prepare('DELETE FROM media_models WHERE key_id IS NOT NULL AND key_id NOT IN (SELECT id FROM api_keys)').run().changes as number);

    // Every media prune below only considers source='catalog' rows: a media
    // row the operator registered on a native platform is never deleted here.
    // Remove media models the catalog no longer lists (own table, no
    // fallback_config). Deliberately an ALLOWLIST of the two modalities that
    // `models[]` maintains, not "everything except transcription": video and
    // transcription rows come from their own optional snapshots below, so a
    // catalog that omits those keys must leave them alone. Widening this back
    // to a `!=` filter would silently delete every video row on the first sync
    // from an older catalog.
    const mediaCandidates = db
      .prepare("SELECT id, platform, model_id FROM media_models WHERE modality IN ('image', 'audio') AND source = 'catalog'")
      .all() as { id: number; platform: string; model_id: string }[];
    const deleteMedia = db.prepare('DELETE FROM media_models WHERE id = ?');
    for (const c of mediaCandidates) {
      if (!MEDIA_PLATFORMS.has(c.platform)) continue; // not media-managed by this binary
      if (!inMediaCatalog.has(`${c.platform}:${c.model_id}`)) {
        deleteMedia.run(c.id);
        counts.removed++;
      }
    }

    // Prune video rows only when this catalog actually carries the dedicated
    // snapshot. An older catalog cannot know whether a video row was retired.
    if (catalog.videoModels) {
      const videoCandidates = db
        .prepare("SELECT id, platform, model_id FROM media_models WHERE modality = 'video' AND source = 'catalog'")
        .all() as { id: number; platform: string; model_id: string }[];
      for (const c of videoCandidates) {
        if (!VIDEO_PLATFORMS.has(c.platform)) continue;
        if (!inVideoCatalog.has(`${c.platform}:${c.model_id}`)) {
          deleteMedia.run(c.id);
          counts.removed++;
        }
      }
    }

    // Prune search engines only when the catalog carries the searchEngines
    // snapshot. Custom search relays (platform 'custom') are the user's own
    // and never pruned.
    if (catalog.searchEngines) {
      const searchCandidates = db
        .prepare("SELECT id, platform, model_id FROM media_models WHERE modality = ? AND source = 'catalog'")
        .all(SEARCH_MODALITY) as { id: number; platform: string; model_id: string }[];
      for (const c of searchCandidates) {
        if (!SEARCH_ENGINE_PLATFORMS.has(c.platform)) continue;
        if (!inSearchCatalog.has(`${c.platform}:${c.model_id}`)) {
          deleteMedia.run(c.id);
          counts.removed++;
        }
      }
    }

    // Prune decision models only when the catalog carries the decisionModels
    // snapshot (same rule as search engines).
    if (catalog.decisionModels) {
      const decisionCandidates = db
        .prepare("SELECT id, platform, model_id FROM media_models WHERE modality = ? AND source = 'catalog'")
        .all(DECISION_MODALITY) as { id: number; platform: string; model_id: string }[];
      for (const c of decisionCandidates) {
        if (!CATALOG_DECISION_PLATFORMS.has(c.platform)) continue;
        if (!inDecisionCatalog.has(`${c.platform}:${c.model_id}`)) {
          deleteMedia.run(c.id);
          counts.removed++;
        }
      }
    }

    // Prune transcription rows only when the catalog actually carries the
    // snapshot (mirrors the embeddings rule), scoped to the modality so
    // image/audio rows are never touched by it.
    if (catalog.transcriptionModels) {
      const sttCandidates = db
        .prepare("SELECT id, platform, model_id FROM media_models WHERE modality = 'transcription' AND source = 'catalog'")
        .all() as { id: number; platform: string; model_id: string }[];
      for (const c of sttCandidates) {
        if (!TRANSCRIPTION_PLATFORMS.has(c.platform)) continue;
        if (!inTranscriptionCatalog.has(`${c.platform}:${c.model_id}`)) {
          deleteMedia.run(c.id);
          counts.removed++;
        }
      }
    }

    // Embeddings are their own full snapshot. Older catalogs omit this field,
    // AND catalogs may publish `embeddings: []` while still shipping model
    // rows — both cases mean "retain the app's bundled embedding baseline
    // untouched". The JS truthy check on a non-empty array object would
    // misfire on `[]`, wiping the seeded rows; gate on length instead.
    if (catalog.embeddings && catalog.embeddings.length > 0) {
      // Ownership is decided by the `source` provenance column, exactly as it
      // is for the chat `models` table: only rows the catalog itself created
      // are prune candidates. A row the operator registered on a NATIVE
      // platform (source='user') is never deleted here, no matter what its
      // platform or key_id says.
      //
      // The old guard could only fall back on `platform != 'custom' AND
      // key_id IS NULL`, because embedding_models had no size_label and so no
      // way to tell a hand-added row from a catalog row. That made every
      // natively-registered embedding model indistinguishable from a
      // catalog-owned one, and the next sync deleted it if the signed catalog
      // did not list it — which is how nvidia/nemotron-3.5-embed-1b was lost.
      // That model could not even be registered as a custom endpoint (NVIDIA's
      // 3.5 family is asymmetric and rejects the custom probe with HTTP 400
      // "'input_type' parameter is required for asymmetric models"), so
      // binding it to a key was the only way to keep it alive.
      const embeddingCandidates = db
        .prepare(`
          SELECT id, platform, model_id
            FROM embedding_models
           WHERE platform != 'custom'
             AND key_id IS NULL
             AND source = 'catalog'
        `)
        .all() as { id: number; platform: string; model_id: string }[];
      const deleteEmbedding = db.prepare('DELETE FROM embedding_models WHERE id = ?');
      for (const c of embeddingCandidates) {
        if (!EMBEDDING_PLATFORMS.has(c.platform)) continue;
        if (!inEmbeddingCatalog.has(`${c.platform}:${c.model_id}`)) {
          deleteEmbedding.run(c.id);
          counts.removed++;
        }
      }
    }

    // Quirks are pure content: replace wholesale.
    db.prepare('DELETE FROM quirk_targets').run();
    db.prepare('DELETE FROM quirks').run();
    const insertQuirk = db.prepare(
      `INSERT INTO quirks (slug, title, body, severity, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertTarget = db.prepare(
      `INSERT INTO quirk_targets (quirk_id, platform, model_glob) VALUES (?, ?, ?)`,
    );
    const now = Date.now();
    for (const q of catalog.quirks) {
      const info = insertQuirk.run(q.slug, q.title, q.body, q.severity, now, now);
      for (const t of q.targets) insertTarget.run(info.lastInsertRowid, t.platform ?? null, t.modelGlob ?? null);
      counts.quirks++;
    }
  });

  apply();
  return counts;
}

/**
 * Fetch the catalog, verify its signature, and apply it if it moves us forward.
 * `force` skips the `since` short-circuit — used right after a license key is
 * added or removed, where the tier can change without the version changing.
 */
export async function syncCatalog(force = false): Promise<SyncResult> {
  const db = getDb();
  const key = getSetting(SETTING_LICENSE_KEY);
  const applied = getSetting(SETTING_APPLIED_VERSION);

  try {
    const headers: Record<string, string> = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const url = new URL(`${catalogBaseUrl()}/v1/latest`);
    if (applied && !force) url.searchParams.set('since', applied);

    const res = await catalogFetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

    if (res.status === 304) {
      setSetting(SETTING_LAST_SYNC_MS, String(Date.now()));
      setSetting(SETTING_LAST_ERROR, '');
      return { ok: true, action: 'up_to_date', version: applied };
    }
    if (!res.ok) throw new Error(`catalog fetch failed: HTTP ${res.status}`);

    const signature = res.headers.get('x-catalog-signature');
    if (!signature) throw new Error('catalog response missing signature');
    const bytes = Buffer.from(await res.arrayBuffer());
    const verified = crypto.verify(null, bytes, catalogPublicKey(), Buffer.from(signature, 'base64'));
    if (!verified) throw new Error('catalog signature verification FAILED — discarding response');

    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    const shapeProblems = catalogShapeProblems(parsed);
    if (shapeProblems.length > 0) {
      // #1566: name the failing path(s) so the operator's log line (and the
      // dashboard's "Last sync problem") says WHAT is malformed, not just
      // that something is.
      throw new Error(`catalog payload has unexpected shape: ${shapeProblems.join('; ')}`);
    }
    const catalog = parsed as Catalog;
    // #1870: a new install enables the no-key providers this catalog lists.
    // Runs on the fetched document (whichever branch below), so the tier the
    // catalog server picked decides: Premium now, free after the 30-day lag.
    try { applyKeylessDefaults(catalog, db); } catch (err) {
      console.warn(`[keyless] could not enable no-key providers: ${(err as Error).message}`);
    }

    if (catalog.version < MIN_CATALOG_VERSION) {
      // Older than the bundled baseline (e.g. monthly snapshot lagging a fresh
      // app release) — applying it would roll back migrations. Wait it out.
      setSetting(SETTING_LAST_SYNC_MS, String(Date.now()));
      setSetting(SETTING_LAST_ERROR, '');
      return { ok: true, action: 'skipped_older', version: catalog.version, tier: catalog.tier };
    }

    const sameAsApplied = applied === catalog.version && getSetting(SETTING_APPLIED_TIER) === catalog.tier;
    if (!sameAsApplied) {
      const counts = applyCatalog(db, catalog);
      setSetting(SETTING_APPLIED_VERSION, catalog.version);
      setSetting(SETTING_APPLIED_TIER, catalog.tier);
      // Cache the verified document so boots can re-apply it offline (see
      // reapplyCachedCatalog). Stored post-verification: anything that could
      // tamper this row could tamper the models table directly, so the cache
      // adds no new trust surface.
      setSetting(SETTING_APPLIED_JSON, bytes.toString('utf8'));
      console.log(
        `[catalog-sync] applied ${catalog.tier} v${catalog.version}: ` +
          `${counts.updated} updated, ${counts.inserted} new, ${counts.removed} removed, ` +
          `${counts.quirks} quirks` +
          (counts.skippedUnknownPlatform ? `, ${counts.skippedUnknownPlatform} skipped (unknown platform)` : ''),
      );
      setSetting(SETTING_LAST_SYNC_MS, String(Date.now()));
      setSetting(SETTING_LAST_ERROR, '');
      return { ok: true, action: 'applied', version: catalog.version, tier: catalog.tier, counts };
    }

    setSetting(SETTING_LAST_SYNC_MS, String(Date.now()));
    setSetting(SETTING_LAST_ERROR, '');
    return { ok: true, action: 'up_to_date', version: catalog.version, tier: catalog.tier };
  } catch (err) {
    // describeFetchError adds the network cause (ECONNRESET, ENOTFOUND, ...)
    // so "Last sync problem" says more than a bare "fetch failed".
    const message = describeFetchError(err);
    console.warn(`[catalog-sync] ${message}`);
    setSetting(SETTING_LAST_ERROR, message);
    return { ok: false, action: 'error', detail: message };
  }
}

/** Raw response from the catalog service's license activation endpoint. */
export interface LicenseActivation {
  valid: boolean;
  plan: string | null;
  status: string | null;
  expiresAt: string | null;
  reason?: string;
}

/**
 * Validate a key with the license service. Returns null when the service is
 * unreachable — distinguishable from a rejected key, so a transient outage can
 * be warned about instead of reported as a bad key. Shared by the dashboard's
 * POST /api/premium/key and declarative `license` config.
 */
export async function validateLicenseKey(key: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<LicenseActivation | null> {
  try {
    const res = await catalogFetch(`${catalogBaseUrl()}/v1/license/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return (await res.json()) as LicenseActivation;
  } catch (err) {
    console.warn(`[catalog-sync] license activation unreachable: ${describeFetchError(err)}`);
    return null;
  }
}

/**
 * Store a key the license service just accepted. The activation answer is
 * cached as the license status first, so the Premium page shows the plan
 * even when the follow-up check cannot reach the service (it then only
 * refreshes the cache). Without this the page said "Inactive" for a paid key.
 */
export async function storeActivatedLicense(key: string, activation: LicenseActivation): Promise<LicenseStatus | null> {
  setSetting(SETTING_LICENSE_KEY, key);
  const plan = activation.plan === 'annual' || activation.plan === 'lifetime' ? activation.plan : null;
  const seeded: LicenseStatus = {
    valid: activation.valid,
    plan,
    status: activation.status ?? null,
    expiresAt: activation.expiresAt ?? null,
    ...(activation.reason ? { reason: activation.reason } : {}),
    checkedAtMs: Date.now(),
  };
  setSetting(SETTING_LICENSE_STATUS, JSON.stringify(seeded));
  return refreshLicenseStatus();
}

/** Revalidate the stored license against the catalog service and cache the result. */
export async function refreshLicenseStatus(): Promise<LicenseStatus | null> {
  const key = getSetting(SETTING_LICENSE_KEY);
  if (!key) return null;
  try {
    const res = await catalogFetch(`${catalogBaseUrl()}/v1/license/check`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok && res.status !== 401) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as Omit<LicenseStatus, 'checkedAtMs'>;
    const status: LicenseStatus = { ...body, checkedAtMs: Date.now() };
    setSetting(SETTING_LICENSE_STATUS, JSON.stringify(status));
    return status;
  } catch (err) {
    // Offline or service down: keep the cached status. Entitlement is enforced
    // server-side at /v1/latest anyway — this cache is informational UI state.
    console.warn(`[catalog-sync] license check unreachable: ${err instanceof Error ? err.message : err}`);
    return getCachedLicenseStatus();
  }
}

export function getCachedLicenseStatus(): LicenseStatus | null {
  const raw = getSetting(SETTING_LICENSE_STATUS);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LicenseStatus;
  } catch {
    return null;
  }
}

export interface CatalogSyncState {
  baseUrl: string;
  appliedVersion: string | null;
  appliedTier: string | null;
  lastSyncMs: number | null;
  lastError: string | null;
}

export function getSyncState(): CatalogSyncState {
  return {
    baseUrl: catalogBaseUrl(),
    appliedVersion: getSetting(SETTING_APPLIED_VERSION) ?? null,
    appliedTier: getSetting(SETTING_APPLIED_TIER) ?? null,
    lastSyncMs: Number(getSetting(SETTING_LAST_SYNC_MS)) || null,
    lastError: getSetting(SETTING_LAST_ERROR) || null,
  };
}

const LEAD_TTL_MS = 60 * 60 * 1000;
const LEAD_TIMEOUT_MS = 5 * 1000;
let cachedLead: { baseUrl: string; newModels: number; atMs: number } | null = null;

/**
 * How many models the live feed has that the free catalog does not have yet.
 * Read from the catalog service's public metadata, only when the Premium page
 * of an install on the free feed asks for it. Null when it is unknown: the page
 * then leaves the number out.
 */
export async function getCatalogLead(now = Date.now()): Promise<number | null> {
  if (process.env.CATALOG_SYNC_DISABLED === '1' || getCachedLicenseStatus()?.valid) return null;
  const baseUrl = catalogBaseUrl();
  if (cachedLead?.baseUrl === baseUrl && now - cachedLead.atMs < LEAD_TTL_MS) return cachedLead.newModels;
  try {
    const res = await catalogFetch(`${baseUrl}/v1/meta`, { signal: AbortSignal.timeout(LEAD_TIMEOUT_MS) });
    if (!res.ok) return null;
    const newModels = ((await res.json()) as { lead?: { newModels?: unknown } } | null)?.lead?.newModels;
    if (typeof newModels !== 'number' || !Number.isSafeInteger(newModels) || newModels < 0) return null;
    cachedLead = { baseUrl, newModels, atMs: now };
    return newModels;
  } catch {
    return null;
  }
}

/**
 * Re-apply the cached (already signature-verified) catalog after boot.
 *
 * Migrations run on every boot and re-assert the bundled baseline — they
 * INSERT OR IGNORE baseline models the catalog may have deleted and re-run
 * the family-rule resets — while the boot-time network sync 304s on an
 * unchanged version and so would NOT re-apply. Without this step every
 * restart drifts the DB back toward the baseline until the next catalog
 * version bump. Re-applying from the local cache is synchronous, needs no
 * network, and keeps the catalog authoritative even offline.
 *
 * Legacy upgrade path: installs that applied a catalog before the cache
 * existed have an applied-version setting but no cached document. Clearing
 * the applied version makes the next poll fetch the full catalog (no `since`
 * short-circuit), which re-applies it and populates the cache.
 */
export function reapplyCachedCatalog(): { reapplied: boolean; version?: string } {
  try {
    const raw = getSetting(SETTING_APPLIED_JSON);
    if (!raw) {
      if (getSetting(SETTING_APPLIED_VERSION)) {
        getDb().prepare('DELETE FROM settings WHERE key = ?').run(SETTING_APPLIED_VERSION);
      }
      return { reapplied: false };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isCatalog(parsed) || parsed.version < MIN_CATALOG_VERSION) return { reapplied: false };
    applyCatalog(getDb(), parsed);
    console.log(`[catalog-sync] re-applied cached ${parsed.tier} v${parsed.version} after boot`);
    return { reapplied: true, version: parsed.version };
  } catch (err) {
    console.warn(`[catalog-sync] cached catalog re-apply failed: ${err instanceof Error ? err.message : err}`);
    return { reapplied: false };
  }
}

let cancelBootTimer: (() => void) | null = null;
let cancelInterval: (() => void) | null = null;
let cancelRetryTimer: (() => void) | null = null;

export function startCatalogSync(scheduler: Scheduler): void {
  if (cancelInterval) return;
  if (process.env.CATALOG_SYNC_DISABLED === '1') {
    console.log('[catalog-sync] disabled via CATALOG_SYNC_DISABLED=1');
    return;
  }
  reapplyCachedCatalog();
  let failures = 0;
  const run = async () => {
    cancelRetryTimer?.();
    cancelRetryTimer = null;
    void refreshLicenseStatus();
    const result = await syncCatalog();
    if (result.ok) {
      failures = 0;
      return;
    }
    if (failures < FAILED_SYNC_RETRY_MS.length && cancelInterval) {
      const delay = FAILED_SYNC_RETRY_MS[failures++];
      console.warn(`[catalog-sync] retrying in ${delay / 60000} min`);
      cancelRetryTimer = scheduler.after(delay, run);
    }
  };
  cancelBootTimer = scheduler.after(BOOT_DELAY_MS, run);
  cancelInterval = scheduler.every(SYNC_INTERVAL_MS, run);
  console.log(`[catalog-sync] polling ${catalogBaseUrl()} every ${SYNC_INTERVAL_MS / 3600000}h`);
}

export function stopCatalogSync(): void {
  if (cancelBootTimer) {
    cancelBootTimer();
    cancelBootTimer = null;
  }
  if (cancelInterval) {
    cancelInterval();
    cancelInterval = null;
  }
  if (cancelRetryTimer) {
    cancelRetryTimer();
    cancelRetryTimer = null;
  }
}
