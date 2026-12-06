// Admin surface for outbound webhooks: list, add, delete, and a delivery
// counter so an operator can tell 'no events happened' from 'delivery is
// broken'. Dashboard-session gated like every other /api route.

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  listWebhookEndpoints,
  addWebhookEndpoint,
  removeWebhookEndpoint,
  getWebhookStats,
  WEBHOOK_EVENT_TYPES,
  isDeliverableUrl,
} from '../services/webhooks.js';

export const webhooksRouter = Router();

webhooksRouter.get('/', (_req: Request, res: Response) => {
  res.json({
    endpoints: listWebhookEndpoints(),
    eventTypes: WEBHOOK_EVENT_TYPES,
    stats: getWebhookStats(),
  });
});

webhooksRouter.post('/', (req: Request, res: Response) => {
  const { url, events, enabled } = req.body ?? {};
  if (typeof url !== 'string' || !isDeliverableUrl(url)) {
    res.status(400).json({ error: { message: '`url` must be an http(s) URL', type: 'invalid_request_error' } });
    return;
  }
  if (events !== undefined && (!Array.isArray(events) || events.some(e => typeof e !== 'string'))) {
    res.status(400).json({ error: { message: '`events` must be an array of event types', type: 'invalid_request_error' } });
    return;
  }
  try {
    res.status(201).json(addWebhookEndpoint({ url, events, enabled }));
  } catch (err) {
    res.status(400).json({ error: { message: (err as Error).message, type: 'invalid_request_error' } });
  }
});

webhooksRouter.delete('/:id', (req: Request, res: Response) => {
  const raw = req.params.id;
  const id = Array.isArray(raw) ? (raw[0] ?? '') : raw;
  if (!removeWebhookEndpoint(id)) {
    res.status(404).json({ error: { message: `No webhook endpoint ${id}`, type: 'invalid_request_error' } });
    return;
  }
  res.json({ id, deleted: true });
});
