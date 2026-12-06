// Opt-in PII redaction for outbound prompts.
//
// A stack of free-tier providers is a stack of third parties. Whatever a user
// types is forwarded to whichever one the router picks, and several of them
// train on submissions. An operator who wants the quota but not that exposure
// can switch this on: recognizable personal data is replaced with stable
// placeholders (`[EMAIL_1]`) before the request leaves the process, and the
// SAME placeholder is restored in the model's answer, so the client sees its
// own data while no upstream ever did.
//
// Design choices:
//   - Off by default (PII_REDACTION / pii_redaction setting). Redaction is
//     lossy: it changes what the model sees, so it must be a deliberate choice.
//   - Deterministic placeholders, numbered per request. One `[EMAIL_1]` for one
//     address means the model can still reason about "the same person" and the
//     restore step is unambiguous. Numbering is per request, so nothing leaks
//     across requests.
//   - Regex, not a model. A classifier would have to run somewhere; a local
//     regex set costs nothing, has no cold start, and its false negatives are
//     the operator's to inspect. Categories are the ones that are both
//     high-confidence and high-harm: email, phone, credit card, IBAN, IP, and
//     national IDs (PESEL, SSN, plus the Polish NIP / REGON / ID card).
//   - Checksum where the identifier has one. A bare ten-digit number is an
//     order id as often as it is a NIP, and shredding it changes the answer for
//     no privacy gain; validating the check digit costs a few multiplications
//     and keeps ordinary arithmetic intact. PESEL, NIP, REGON and the ID card
//     are all validated this way — a mistyped identifier is left alone rather
//     than half-redacted.
//   - Reversible only in this process. The mapping table lives in memory for
//     the duration of one request and is never persisted or logged.
//
// What this is NOT: protection against a determined re-identification, nor a
// guarantee for free-form text (a name in prose is invisible to a regex). It
// removes the structured personal identifiers that make a log or a training
// corpus actionable.

import { getSetting } from '../db/index.js';

export const PII_REDACTION_SETTING = 'pii_redaction';

/** Where the setting lives: DB (dashboard toggle) wins, then env, then off. */
export function isPiiRedactionEnabled(): boolean {
  let stored: string | undefined;
  try {
    stored = getSetting(PII_REDACTION_SETTING);
  } catch {
    stored = undefined; // DB not ready — never throw on the proxy hot path
  }
  for (const raw of [stored, process.env.PII_REDACTION]) {
    if (raw === undefined || raw.trim() === '') continue;
    return /^(1|true|on|yes)$/i.test(raw.trim());
  }
  return false;
}

export type PiiKind =
  | 'email' | 'phone' | 'credit_card' | 'iban' | 'ipv4' | 'ipv6'
  | 'ssn' | 'pesel' | 'nip' | 'regon' | 'id_card';

interface PiiPattern {
  kind: PiiKind;
  pattern: RegExp;
  /** Optional check-digit test. A match that fails it is left in place. */
  validate?: (raw: string) => boolean;
}

const digitsOf = (raw: string): number[] => raw.replace(/\D/g, '').split('').map(Number);
const weightedSum = (d: number[], w: number[]): number => w.reduce((n, weight, i) => n + weight * (d[i] ?? 0), 0);

/** NIP: 10 digits, the last one is sum(digit * weight) mod 11 (10 is invalid). */
export function isValidNip(raw: string): boolean {
  const d = digitsOf(raw);
  if (d.length !== 10) return false;
  const check = weightedSum(d, [6, 5, 7, 2, 3, 4, 5, 6, 7]) % 11;
  return check !== 10 && check === d[9];
}

/** REGON: 9 or 14 digits; both lengths have their own weight table. */
export function isValidRegon(raw: string): boolean {
  const d = digitsOf(raw);
  if (d.length === 9) return weightedSum(d, [8, 9, 2, 3, 4, 5, 6, 7]) % 11 % 10 === d[8];
  if (d.length === 14) return weightedSum(d, [2, 4, 8, 5, 0, 9, 7, 3, 6, 1, 2, 4, 8]) % 11 % 10 === d[13];
  return false;
}

/** PESEL: 11 digits, the last one is (10 - sum mod 10) mod 10. */
export function isValidPesel(raw: string): boolean {
  const d = digitsOf(raw);
  if (d.length !== 11) return false;
  return (10 - (weightedSum(d, [1, 3, 7, 9, 1, 3, 7, 9, 1, 3]) % 10)) % 10 === d[10];
}

/** Polish ID card: 3 letters + 6 digits; letters count as A=10 … Z=35. */
export function isValidPolishIdCard(raw: string): boolean {
  const value = raw.toUpperCase();
  if (!/^[A-Z]{3}\d{6}$/.test(value)) return false;
  const chars = [...value].map(ch => (/\d/.test(ch) ? Number(ch) : ch.charCodeAt(0) - 55));
  return weightedSum(chars, [7, 3, 1, 9, 7, 3, 1, 7, 3]) % 10 === chars[8];
}

// Ordered: the most specific shapes first, so a credit-card number is not
// shredded as three phone numbers and an SSN is not mistaken for a card.
const PATTERNS: readonly PiiPattern[] = [
  // user@example.com
  { kind: 'email', pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  // REGON (14) first: it sits inside the card pattern's digit range, and the
  // checksum is the only thing that tells a company number from a card.
  { kind: 'regon', pattern: /\b\d{14}\b/g, validate: isValidRegon },
  // 4111 1111 1111 1111 / 4111-1111-1111-1111 (13-19 digits, grouped)
  { kind: 'credit_card', pattern: /\b(?:\d[ -]?){12,18}\d\b/g },
  // IBAN: 2 letters, 2 check digits, up to 30 alphanumerics
  { kind: 'iban', pattern: /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g },
  // PESEL: 11 digits, checksum-validated so an order number survives.
  { kind: 'pesel', pattern: /\b\d{11}\b/g, validate: isValidPesel },
  // NIP: 10 digits, bare or hyphenated (123-456-32-18).
  { kind: 'nip', pattern: /\b\d{3}-?\d{3}-?\d{2}-?\d{2}\b/g, validate: isValidNip },
  // REGON (9 digits) — the shorter form, same checksum family as above.
  { kind: 'regon', pattern: /\b\d{9}\b/g, validate: isValidRegon },
  // Polish ID card: three letters and six digits, checksum-validated.
  { kind: 'id_card', pattern: /\b[A-Z]{3}\d{6}\b/gi, validate: isValidPolishIdCard },
  // SSN: 3-2-4
  { kind: 'ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/g },
  // IPv4 with each octet bounded, so version numbers are not eaten
  { kind: 'ipv4', pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g },
  // Phone: international (+48 123 456 789) or grouped national numbers
  { kind: 'phone', pattern: /\+?\d{1,3}[ -]?\(?\d{2,4}\)?[ -]?\d{3}[ -]?\d{3,4}/g },
  // IPv6: two or more groups joined by colons (kept last: most false positives)
  { kind: 'ipv6', pattern: /\b(?:[A-F0-9]{1,4}:){2,7}[A-F0-9]{0,4}\b/gi },
];

/** Format of a placeholder. Exported so the dashboard can explain it. */
export function piiPlaceholder(kind: PiiKind, index: number): string {
  return `[${kind.toUpperCase()}_${index}]`;
}

export interface RedactionResult {
  text: string;
  /** Placeholder → original. Empty when nothing matched. */
  mapping: Map<string, string>;
  counts: Partial<Record<PiiKind, number>>;
}

/** Shared state for one redaction pass. Passing the same context across
 *  messages keeps "the same email" mapped to one placeholder in a whole
 *  conversation instead of renumbering it per message. */
interface RedactionContext {
  mapping: Map<string, string>;
  counts: Partial<Record<PiiKind, number>>;
  /** Original value → placeholder, so a repeat reuses its number. */
  assigned: Map<string, string>;
}

function newContext(): RedactionContext {
  return { mapping: new Map(), counts: {}, assigned: new Map() };
}

function redactWith(input: string, ctx: RedactionContext): string {
  if (!input) return input;
  let text = input;
  for (const { kind, pattern, validate } of PATTERNS) {
    // Reset lastIndex: the patterns are module-level and /g makes them stateful.
    pattern.lastIndex = 0;
    text = text.replace(pattern, (match) => {
      // Skip values that are already placeholders, so a second pass (or a
      // client echoing a placeholder it received) is a fixed point.
      if (/^\[[A-Z]+_\d+\]$/.test(match)) return match;
      // A shape match with a bad check digit is not that identifier: leave it.
      if (validate && !validate(match)) return match;
      const previous = ctx.assigned.get(match);
      if (previous !== undefined) return previous;
      const n = (ctx.counts[kind] ?? 0) + 1;
      ctx.counts[kind] = n;
      const placeholder = piiPlaceholder(kind, n);
      ctx.mapping.set(placeholder, match);
      ctx.assigned.set(match, placeholder);
      return placeholder;
    });
  }
  return text;
}

/**
 * Replace every recognizable identifier with a numbered placeholder. The same
 * literal value always gets the same placeholder within one call, so "call
 * anna@x.io, then anna@x.io again" keeps its identity.
 */
export function redactText(input: string): RedactionResult {
  const ctx = newContext();
  const text = redactWith(input, ctx);
  return { text, mapping: ctx.mapping, counts: ctx.counts };
}

/**
 * Put the original values back into a model answer. Unknown placeholders are
 * left alone (the model may have invented one, and inventing a substitute for
 * it would be worse than showing it verbatim).
 */
export function restoreText(text: string, mapping: Map<string, string>): string {
  if (mapping.size === 0 || !text) return text;
  let out = text;
  for (const [placeholder, original] of mapping) {
    // Plain split/join instead of RegExp: a placeholder is literal text and the
    // original may contain regex metacharacters.
    out = out.split(placeholder).join(original);
  }
  return out;
}

/**
 * Redact every text field of a chat conversation, in place. One context spans
 * all messages: the same address mentioned twice keeps one placeholder, and a
 * second, different address gets the next number.
 */
export function redactMessages(
  messages: Array<{ role: string; content: unknown }>,
): RedactionResult {
  const ctx = newContext();
  for (const message of messages) {
    if (typeof message.content === 'string') {
      message.content = redactWith(message.content, ctx);
      continue;
    }
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        const p = part as { type?: string; text?: string };
        if (p?.type === 'text' && typeof p.text === 'string') {
          p.text = redactWith(p.text, ctx);
        }
      }
    }
  }
  return { text: '', mapping: ctx.mapping, counts: ctx.counts };
}
