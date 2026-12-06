import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  redactText, restoreText, redactMessages, isPiiRedactionEnabled, piiPlaceholder,
} from '../../lib/pii.js';

const ORIGINAL = process.env.PII_REDACTION;

describe('PII redaction', () => {
  beforeEach(() => { delete process.env.PII_REDACTION; });
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.PII_REDACTION;
    else process.env.PII_REDACTION = ORIGINAL;
  });

  it('is off unless explicitly enabled', () => {
    expect(isPiiRedactionEnabled()).toBe(false);
    process.env.PII_REDACTION = 'on';
    expect(isPiiRedactionEnabled()).toBe(true);
  });

  it('redacts an email and restores it verbatim', () => {
    const { text, mapping, counts } = redactText('write to piotr@example.com please');
    expect(text).toBe('write to [EMAIL_1] please');
    expect(counts.email).toBe(1);
    expect(restoreText('Sure — mailed [EMAIL_1] now.', mapping)).toBe('Sure — mailed piotr@example.com now.');
  });

  it('keeps one placeholder per distinct value and numbers the rest', () => {
    const { text, mapping } = redactText('a@x.io b@x.io a@x.io');
    expect(text).toBe('[EMAIL_1] [EMAIL_2] [EMAIL_1]');
    expect(mapping.get('[EMAIL_1]')).toBe('a@x.io');
    expect(mapping.get('[EMAIL_2]')).toBe('b@x.io');
  });

  it('redacts cards, SSNs, IPs and phone numbers', () => {
    const card = redactText('pay with 4111 1111 1111 1111');
    expect(card.text).toContain('[CREDIT_CARD_1]');
    expect(card.mapping.get('[CREDIT_CARD_1]')).toBe('4111 1111 1111 1111');

    const ssn = redactText('ssn 123-45-6789');
    expect(ssn.text).toContain('[SSN_1]');

    const ip = redactText('connect to 10.20.30.40');
    expect(ip.text).toBe('connect to [IPV4_1]');

    const phone = redactText('call +48 123 456 789');
    expect(phone.text).toContain('[PHONE_1]');
  });

  it('leaves ordinary text and existing placeholders untouched', () => {
    const plain = redactText('explain quicksort in three lines');
    expect(plain.text).toBe('explain quicksort in three lines');
    expect(plain.mapping.size).toBe(0);
    expect(redactText('the value [EMAIL_1] is already redacted').text).toBe('the value [EMAIL_1] is already redacted');
  });

  it('redacts a whole conversation with one shared numbering', () => {
    const messages = [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: 'my mail is a@x.io' },
      { role: 'assistant', content: 'noted a@x.io' },
      { role: 'user', content: [{ type: 'text', text: 'and b@x.io too' }] },
    ];
    const { mapping, counts } = redactMessages(messages);
    expect(messages[1].content).toBe('my mail is [EMAIL_1]');
    expect(messages[2].content).toBe('noted [EMAIL_1]');
    expect((messages[3].content as any)[0].text).toBe('and [EMAIL_2] too');
    expect(counts.email).toBe(2);
    expect(mapping.size).toBe(2);
  });

  it('builds placeholders in one consistent shape', () => {
    expect(piiPlaceholder('email', 3)).toBe('[EMAIL_3]');
    expect(piiPlaceholder('credit_card', 1)).toBe('[CREDIT_CARD_1]');
  });

  it('leaves an unknown placeholder in an answer alone', () => {
    const { mapping } = redactText('a@x.io');
    expect(restoreText('ok [EMAIL_9] and [EMAIL_1]', mapping)).toBe('ok [EMAIL_9] and a@x.io');
  });
});
