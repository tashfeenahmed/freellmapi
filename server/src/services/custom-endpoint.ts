import { encrypt, decrypt } from '../lib/crypto.js';
import type { Db } from '../db/types.js';

// ── Custom OpenAI-compatible endpoints: keys per endpoint ────────────────────
// A custom endpoint is identified by its base_url and can hold SEVERAL
// credentials — relay services routinely hand out one key per plan/group, and
// pooling them is the whole point of adding more than one (#619). Registration
// therefore matches on (base_url, secret), never on base_url alone: a new
// secret for a known endpoint INSERTs, it does not overwrite the key already
// stored. Models still bind to one api_keys row via key_id (#212); the router
// treats every key sharing that row's base_url as an alternative for the same
// model, so the binding names the ENDPOINT and the pool rotates underneath it.

// Stored for endpoints that need no credential (llama.cpp / LM Studio / vLLM
// with auth off). It is a placeholder, not a secret, so a real key may replace
// it in place instead of piling up a second row. Shared with the declarative
// config (#2271), so both registration paths store and recognise the same value.
export const NO_KEY = 'no-key';

interface StoredKeyRow {
  id: number;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
}

export interface ResolvedEndpointKey {
  keyId: number;
  /** Plaintext of the key now bound to this endpoint — for masking in responses. */
  storedKey: string;
  /** True when this call added a credential rather than updating one. */
  created: boolean;
}

function endpointKeyRows(db: Db, baseUrl: string): StoredKeyRow[] {
  return db.prepare(`
    SELECT id, encrypted_key, iv, auth_tag
      FROM api_keys
     WHERE platform = 'custom' AND base_url = ?
     ORDER BY id
  `).all(baseUrl) as StoredKeyRow[];
}

function plaintextOf(row: StoredKeyRow): string | null {
  try {
    return decrypt(row.encrypted_key, row.iv, row.auth_tag);
  } catch {
    return null;
  }
}

/**
 * Every credential row of one custom endpoint, oldest first, with its
 * decrypted secret (null when the ciphertext cannot be decrypted).
 */
export function customEndpointSecrets(db: Db, baseUrl: string): Array<{ id: number; secret: string | null }> {
  return endpointKeyRows(db, baseUrl).map(row => ({ id: row.id, secret: plaintextOf(row) }));
}

// Re-binding an endpoint the operator already has never renames its key: the
// add form's "Display name" names the MODEL and travels as the label too, so
// adding a second model to a known endpoint must not rename the endpoint
// (#2207). A label only names a key row when that row is created; renaming is
// PATCH /api/keys/:id.
function touch(db: Db, id: number): void {
  db.prepare("UPDATE api_keys SET status = 'unknown', enabled = 1 WHERE id = ?").run(id);
}

/**
 * The name a custom endpoint takes when the operator did not give it one: its
 * host and port. Every endpoint used to default to the literal 'Custom', so the
 * panels that identify a key by label alone (analytics, cooldowns, quota
 * signals) showed a column of identical rows once you ran more than one relay
 * (#705). The host is what actually tells two endpoints apart.
 */
function defaultCustomEndpointLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host || 'Custom';
  } catch {
    return 'Custom';
  }
}

function insertKey(db: Db, baseUrl: string, secret: string, label: string | undefined): ResolvedEndpointKey {
  const { encrypted, iv, authTag } = encrypt(secret);
  const maxRow = db.prepare("SELECT MAX(priority) AS maxP FROM api_keys WHERE platform = 'custom' AND base_url = ?")
    .get(baseUrl) as { maxP: number | null } | undefined;
  const nextPriority = maxRow?.maxP && maxRow.maxP > 0 ? maxRow.maxP + 1 : 0;
  // A second credential joins the endpoint's group (#1176): the group names the
  // endpoint, not the row, so a new key must not land back in the "Custom" pile.
  const r = db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, group_label, priority)
    VALUES ('custom', ?, ?, ?, ?, 'unknown', 1, ?, ?, ?)
  `).run(label ?? defaultCustomEndpointLabel(baseUrl), encrypted, iv, authTag, baseUrl, customEndpointGroup(db, baseUrl), nextPriority);
  return { keyId: Number(r.lastInsertRowid), storedKey: secret, created: true };
}

// ── Endpoint groups (#1176) ──────────────────────────────────────────────────
// An operator-chosen label that sorts custom endpoints into named groups on the
// Keys page AND lets a request pin a model to that group: `custom:<model>#<group>`
// routes across every endpoint in the group serving that model (see
// model-groups.ts). NULL is the legacy single "Custom" group.
//
// The label belongs to the ENDPOINT (base_url), like models do (#640): every key
// in an endpoint's pool carries the same value, so moving one key moves them all
// and a model can never sit in two groups at once.

/** Trim and collapse whitespace; blank means "no group" (null). */
export function normalizeGroupLabel(raw: string | null | undefined): string | null {
  const label = (raw ?? '').trim().replace(/\s+/g, ' ');
  return label || null;
}

/** The group an endpoint's keys carry, or null when it has none. */
export function customEndpointGroup(db: Db, baseUrl: string): string | null {
  const row = db.prepare(`
    SELECT group_label FROM api_keys
     WHERE platform = 'custom' AND base_url = ? AND group_label IS NOT NULL
     ORDER BY id LIMIT 1
  `).get(baseUrl) as { group_label: string } | undefined;
  return row?.group_label ?? null;
}

/**
 * Put the endpoint `keyId` belongs to into `label` (null = back to "Custom"),
 * across its whole key pool. Returns the number of key rows updated.
 */
export function setCustomEndpointGroup(db: Db, keyId: number, label: string | null): number {
  const ids = [...customEndpointKeyIds(db, keyId)];
  const placeholders = ids.map(() => '?').join(', ');
  return db.prepare(`UPDATE api_keys SET group_label = ? WHERE platform = 'custom' AND id IN (${placeholders})`)
    .run(label, ...ids).changes;
}

/**
 * Resolve the api_keys row a custom-endpoint registration should bind to,
 * creating or updating it as needed. Never destroys a stored credential:
 *  - no key submitted        → reuse the endpoint's first key (re-enable only)
 *  - a key already on record  → re-enable that row (label untouched, #2207)
 *  - a new key, placeholder-only endpoint → replace the placeholder in place
 *  - a new key, endpoint already has one → INSERT a second credential (#619)
 *
 * `pinnedKeyId` lets a caller that already knows WHICH credential of the pool
 * it is acting for name it — the bulk registration of discovered models (#488)
 * comes back holding the key row the user fetched the list with. It only
 * applies when that row really serves this base_url and no new secret was
 * submitted; a new secret still goes through the rules above.
 */
export function resolveCustomEndpointKey(
  db: Db,
  baseUrl: string,
  providedKey: string | undefined,
  label: string | undefined,
  pinnedKeyId?: number,
): ResolvedEndpointKey {
  const rows = endpointKeyRows(db, baseUrl);
  const stored = rows.map(row => ({ row, secret: plaintextOf(row) }));

  if (!providedKey) {
    const pinned = pinnedKeyId === undefined
      ? undefined
      : stored.find(s => s.row.id === pinnedKeyId);
    const first = pinned ?? stored[0];
    if (!first) return insertKey(db, baseUrl, NO_KEY, label);
    touch(db, first.row.id);
    return { keyId: first.row.id, storedKey: first.secret ?? NO_KEY, created: false };
  }

  const same = stored.find(s => s.secret === providedKey);
  if (same) {
    touch(db, same.row.id);
    return { keyId: same.row.id, storedKey: providedKey, created: false };
  }

  // Only placeholders on record: the endpoint was registered without auth and
  // is being given a key now, so upgrade rather than leave a dead sentinel row.
  if (stored.length > 0 && stored.every(s => s.secret === NO_KEY)) {
    const target = stored[0]!.row;
    const { encrypted, iv, authTag } = encrypt(providedKey);
    db.prepare(`
      UPDATE api_keys
         SET label = COALESCE(?, label), encrypted_key = ?, iv = ?, auth_tag = ?,
             status = 'unknown', enabled = 1
       WHERE id = ?
    `).run(label ?? null, encrypted, iv, authTag, target.id);
    return { keyId: target.id, storedKey: providedKey, created: false };
  }

  return insertKey(db, baseUrl, providedKey, label);
}

/** True when this endpoint already stores this exact secret. Lets a caller tell
 *  a genuinely new credential from a re-submit of one already in the pool, which
 *  `resolveCustomEndpointKey` deliberately treats the same way. */
export function endpointHasCredential(db: Db, baseUrl: string, secret: string): boolean {
  return endpointKeyRows(db, baseUrl).some(row => plaintextOf(row) === secret);
}

/**
 * Every api_keys id that serves the SAME custom endpoint as `keyId` — i.e. the
 * credential pool a model bound to `keyId` may rotate across. Falls back to the
 * key itself when the row is gone or carries no base_url.
 */
export function customEndpointKeyIds(db: Db, keyId: number): Set<number> {
  const row = db.prepare("SELECT base_url FROM api_keys WHERE id = ?").get(keyId) as
    { base_url: string | null } | undefined;
  if (!row?.base_url) return new Set([keyId]);
  const siblings = db.prepare("SELECT id FROM api_keys WHERE platform = 'custom' AND base_url = ?")
    .all(row.base_url) as { id: number }[];
  return new Set(siblings.map(s => s.id));
}

/**
 * The other key still serving this endpoint once `keyId` is gone, or null when
 * it was the last one. Used to re-home an endpoint's models instead of deleting
 * them with the key.
 */
export function siblingEndpointKeyId(db: Db, keyId: number, baseUrl: string | null): number | null {
  if (!baseUrl) return null;
  const row = db.prepare(`
    SELECT id FROM api_keys
     WHERE platform = 'custom' AND base_url = ? AND id != ?
     ORDER BY id LIMIT 1
  `).get(baseUrl, keyId) as { id: number } | undefined;
  return row?.id ?? null;
}

export interface CustomEndpointCredential {
  keyId: number;
  baseUrl: string;
  /** Decrypted secret, or null when the row's ciphertext cannot be decrypted. */
  apiKey: string | null;
}

/**
 * Every ENABLED custom endpoint, one entry per distinct base_url, carrying its
 * first stored credential. Used by the scheduled model sync (#674/#663/#656)
 * to refresh model lists unattended: the manual route asks the operator for a
 * key mid-typing, but a scheduled pass can only use what the endpoint already
 * has on record.
 *
 * Disabled keys are excluded: turning an endpoint off means "stop using this",
 * so an unattended pass must not keep polling it and registering new (enabled)
 * model rows behind the operator's back.
 */
export function listCustomEndpoints(db: Db): CustomEndpointCredential[] {
  const rows = db.prepare(`
    SELECT base_url, id, encrypted_key, iv, auth_tag
      FROM api_keys
     WHERE platform = 'custom' AND base_url IS NOT NULL AND enabled = 1
     ORDER BY base_url, CASE WHEN priority > 0 THEN 0 ELSE 1 END, priority ASC, id
  `).all() as Array<{
    base_url: string;
    id: number;
    encrypted_key: string;
    iv: string;
    auth_tag: string;
  }>;

  const seen = new Set<string>();
  const out: CustomEndpointCredential[] = [];
  for (const row of rows) {
    if (seen.has(row.base_url)) continue;
    seen.add(row.base_url);
    out.push({ keyId: row.id, baseUrl: row.base_url, apiKey: plaintextOf(row) });
  }
  return out;
}
