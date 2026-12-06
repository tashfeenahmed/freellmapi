import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  addWebhookEndpoint, removeWebhookEndpoint, listWebhookEndpoints, buildWebhookEvent,
  emitWebhookEvent, endpointsFor, isDeliverableUrl, getWebhookStats,
  __resetWebhooksForTests, __drainWebhooksForTests, WEBHOOK_ENDPOINTS_SETTING,
} from '../../services/webhooks.js';

const ORIGINAL_URL = process.env.WEBHOOK_URL;

describe('webhook event bus', () => {
  beforeEach(() => {
    initDb(':memory:');
    delete process.env.WEBHOOK_URL;
    __resetWebhooksForTests();
    getDb().prepare(`DELETE FROM settings WHERE key = ?`).run(WEBHOOK_ENDPOINTS_SETTING);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetWebhooksForTests();
    if (ORIGINAL_URL === undefined) delete process.env.WEBHOOK_URL;
    else process.env.WEBHOOK_URL = ORIGINAL_URL;
  });

  it('accepts only http(s) urls', () => {
    expect(isDeliverableUrl('https://example.com/hook')).toBe(true);
    expect(isDeliverableUrl('http://localhost:9000/x')).toBe(true);
    expect(isDeliverableUrl('file:///etc/passwd')).toBe(false);
    expect(isDeliverableUrl('not a url')).toBe(false);
  });

  it('stores, lists and removes endpoints', () => {
    const created = addWebhookEndpoint({ url: 'https://example.com/hook', events: ['batch.completed'] });
    expect(created.id).toMatch(/^wh_/);
    expect(listWebhookEndpoints()).toHaveLength(1);
    expect(created.events).toEqual(['batch.completed']);
    expect(removeWebhookEndpoint(created.id)).toBe(true);
    expect(removeWebhookEndpoint(created.id)).toBe(false);
    expect(listWebhookEndpoints()).toHaveLength(0);
  });

  it('drops unknown event names instead of storing typos', () => {
    const created = addWebhookEndpoint({ url: 'https://example.com/hook', events: ['batch.completed', 'nope'] });
    expect(created.events).toEqual(['batch.completed']);
  });

  it('seeds a single env endpoint when nothing is configured', () => {
    process.env.WEBHOOK_URL = 'https://env.example/hook';
    const list = listWebhookEndpoints();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('env');
    // A stored endpoint takes over once the operator adds one.
    addWebhookEndpoint({ url: 'https://ui.example/hook' });
    expect(listWebhookEndpoints().map(e => e.url)).toEqual(['https://ui.example/hook']);
  });

  it('matches endpoints by subscription', () => {
    addWebhookEndpoint({ url: 'https://a.example/hook', events: ['batch.completed'] });
    addWebhookEndpoint({ url: 'https://b.example/hook', events: [] });
    expect(endpointsFor('batch.completed')).toHaveLength(2);
    expect(endpointsFor('request.failed')).toHaveLength(1);
    expect(endpointsFor('request.failed')[0].url).toBe('https://b.example/hook');
  });

  it('builds the OpenAI-style envelope', () => {
    const event = buildWebhookEvent('batch.completed', { batch_id: 'b1' }, 1_700_000_000_000);
    expect(event.id).toMatch(/^evt_/);
    expect(event.type).toBe('batch.completed');
    expect(event.created).toBe(1_700_000_000);
    expect(event.data).toEqual({ batch_id: 'b1' });
  });

  it('posts the event to every subscriber and counts the delivery', async () => {
    const seen: any[] = [];
    vi.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      seen.push(JSON.parse(String(init?.body)));
      return new Response('', { status: 200 }) as any;
    });
    addWebhookEndpoint({ url: 'https://a.example/hook', events: ['batch.completed'] });
    addWebhookEndpoint({ url: 'https://b.example/hook', events: ['batch.completed'] });
    const scheduled = emitWebhookEvent('batch.completed', { batch_id: 'b1', total: 2 });
    expect(scheduled).toBe(2);
    await __drainWebhooksForTests();
    expect(seen).toHaveLength(2);
    expect(seen[0].type).toBe('batch.completed');
    expect(seen[0].data.total).toBe(2);
    expect(getWebhookStats().delivered).toBe(2);
    expect(getWebhookStats().queued).toBe(0);
  });

  it('schedules nothing when no endpoint subscribed', async () => {
    addWebhookEndpoint({ url: 'https://a.example/hook', events: ['batch.completed'] });
    expect(emitWebhookEvent('provider.down', { platform: 'groq' })).toBe(0);
    await __drainWebhooksForTests();
    expect(getWebhookStats().delivered).toBe(0);
  });

  it('gives up after three failed attempts without throwing', async () => {
    const spy = vi.spyOn(global, 'fetch').mockImplementation(async () => {
      throw new Error('connection refused');
    });
    addWebhookEndpoint({ url: 'https://down.example/hook' });
    emitWebhookEvent('request.failed', { status: 503 });
    await __drainWebhooksForTests();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(getWebhookStats().failed).toBe(1);
  });

  it('retries a non-2xx answer and then drops it', async () => {
    const spy = vi.spyOn(global, 'fetch').mockImplementation(async () =>
      new Response('nope', { status: 500 }) as any);
    addWebhookEndpoint({ url: 'https://flaky.example/hook' });
    emitWebhookEvent('request.failed', { status: 500 });
    await __drainWebhooksForTests();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(getWebhookStats().failed).toBe(1);
  });
});
