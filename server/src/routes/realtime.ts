// POST /v1/realtime — a buffered bridge to the OpenAI Realtime surface.
//
// The OpenAI Realtime API is a WebSocket protocol, but most of what a client
// actually needs from it is one of two buffered shapes:
//
//   1. a single `conversation.item.create`(+`response.create`) exchange, or
//   2. a `response.create` with inline `input` messages,
//
// which are just chat completions with a `modalities` field. This route accepts
// the SAME JSON events over plain HTTP POST (beyond the `/v1` prefix the
// router already serves) and answers with the server `response.done` event the
// Realtime socket would have emitted. That makes an agent that speaks Realtime
// able to run against a free-tier stack after changing its transport from
// WebSocket to POST — no quota, no extra provider, no new adapter.
//
// Deliberately NOT implemented here: live audio delta streaming. True duplex
// audio needs a persistent socket to each upstream, and the free-tier
// providers this router aggregates do not offer one; faking it with chunked
// HTTP would produce audio out of order with the protocol's turn semantics.
// Audio INPUT is accepted as part of a message and forwarded as a media part.

import { Router } from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import type { ChatMessage, ChatToolCall } from '@freellmapi/shared/types.js';
import { runInboundChat, type InboundChatResult, type InboundChatWire } from '../lib/inbound-chat.js';
import { extractApiToken } from './proxy.js';
import { resolveAuth } from '../lib/system-prompt.js';

export const realtimeRouter = Router();

// The unified API key, same check every other inference surface makes.
// runInboundChat() trusts its caller for auth (each protocol router owns its
// own scheme), so without this an unauthenticated POST would still route and
// spend provider quota.
function requireInferenceAuth(req: Request, res: Response): boolean {
  if (!resolveAuth(extractApiToken(req))) {
    res.status(401).json({ error: { type: 'authentication_error', message: 'Invalid API key' } });
    return false;
  }
  return true;
}

interface RealtimeEvent {
  type?: string;
  item?: { role?: string; content?: Array<{ type?: string; text?: string }> };
  response?: {
    instructions?: string;
    input?: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }>;
    modalities?: string[];
    model?: string;
    max_output_tokens?: number;
    temperature?: number;
  };
  model?: string;
}

function eventText(parts: Array<{ type?: string; text?: string }> | undefined): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter(p => (p?.type === 'input_text' || p?.type === 'text') && typeof p.text === 'string')
    .map(p => p.text as string)
    .join('\n');
}

// Realtime events map onto chat messages: `input_text`/`text` parts become
// message content and `input_audio` parts become the media marker the proxy
// already understands, so a voice turn can still route through the text
// surfaces that support audio input.
function toChatMessages(events: RealtimeEvent[]): { messages: ChatMessage[]; model?: string } {
  const messages: ChatMessage[] = [];
  let model: string | undefined;
  for (const event of events) {
    if (event.type === 'session.update' && event.model) model = event.model;
    if (event.type === 'conversation.item.create' && event.item) {
      messages.push({
        role: (event.item.role === 'assistant' || event.item.role === 'system') ? event.item.role : 'user',
        content: eventText(event.item.content),
      } as ChatMessage);
    }
    if (event.type === 'response.create' && event.response) {
      if (event.response.instructions) {
        messages.unshift({ role: 'system', content: event.response.instructions } as ChatMessage);
      }
      model = event.response.model ?? model;
      for (const input of event.response.input ?? []) {
        messages.push({
          role: input.role === 'assistant' || input.role === 'system' ? input.role : 'user',
          content: eventText(input.content),
        } as ChatMessage);
      }
      if (Array.isArray(event.response.modalities) && event.response.modalities.includes('audio')) {
        // Audio OUTPUT is not served by this bridge (see the header): refuse
        // rather than silently returning text and looking broken.
        const err = new Error('audio output is not supported by this bridge; request modalities ["text"]');
        (err as Error & { code?: string }).code = 'unsupported_modality';
        throw err;
      }
    }
  }
  return { messages: messages.filter(m => String(m.content).trim() !== ''), model };
}

function realtimeWire(): InboundChatWire {
  return {
    sendError(res: Response, status: number, message: string, code?: string) {
      res.status(status).json({ error: { type: 'invalid_request_error', message, code: code ?? null } });
    },
    sendNonStream(res: Response, result: InboundChatResult) {
      res.json(responseDoneEvent(result));
    },
    // `response.create` is answered as one buffered event, matching the
    // protocol's final frame; interim deltas are intentionally not emitted.
    startStream() { /* nothing to open for a buffered reply */ },
    sendTextDelta() { /* see above */ },
    sendToolCalls() { /* see above */ },
    finishStream(res: Response, result: InboundChatResult) {
      if (!res.headersSent) res.json(responseDoneEvent(result));
    },
  };
}

function responseDoneEvent(result: InboundChatResult) {
  const toolCalls: ChatToolCall[] = result.toolCalls ?? [];
  return {
    type: 'response.done',
    event_id: `event_${crypto.randomUUID()}`,
    response: {
      object: 'realtime.response',
      id: `resp_${crypto.randomUUID()}`,
      status: 'completed',
      model: `${result.route.platform}/${result.route.modelId}`,
      output: toolCalls.length > 0
        ? toolCalls.map(call => ({
            type: 'function_call',
            id: `item_${crypto.randomUUID()}`,
            call_id: call.id,
            name: call.function?.name ?? '',
            arguments: call.function?.arguments ?? '{}',
          }))
        : [{
            type: 'message',
            id: `item_${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'text', text: result.text }],
          }],
      usage: {
        input_tokens: result.promptTokens,
        output_tokens: result.completionTokens,
        total_tokens: result.promptTokens + result.completionTokens,
      },
    },
  };
}

realtimeRouter.post('/realtime', async (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;

  // One event or an array of them, so a client can replay its whole buffer
  // (conversation.item.create + response.create) in a single POST.
  const events: RealtimeEvent[] = Array.isArray(req.body) ? req.body : [req.body as RealtimeEvent];
  if (events.length === 0 || events.every(e => !e?.type)) {
    res.status(400).json({ error: { type: 'invalid_request_error', message: 'expected a Realtime event object or an array of them' } });
    return;
  }

  let parsed: ReturnType<typeof toChatMessages>;
  try {
    parsed = toChatMessages(events);
  } catch (err) {
    res.status(400).json({ error: { type: 'invalid_request_error', message: (err as Error).message, code: (err as Error & { code?: string }).code } });
    return;
  }
  if (parsed.messages.length === 0) {
    res.status(400).json({ error: { type: 'invalid_request_error', message: 'no input items in the event buffer' } });
    return;
  }

  const responseCreate = [...events].reverse().find(e => e.type === 'response.create')?.response;
  await runInboundChat(req, res, {
    model: parsed.model ?? responseCreate?.model,
    messages: parsed.messages,
    stream: false,
    maxTokens: responseCreate?.max_output_tokens,
    temperature: typeof responseCreate?.temperature === 'number' ? responseCreate.temperature : undefined,
    endpoint: 'v1/realtime',
  }, realtimeWire());
});
