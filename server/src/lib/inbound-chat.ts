import type { Request, Response } from 'express';
import type {
  ChatMessage,
  ChatToolCall,
  ChatToolChoice,
  ChatToolDefinition,
} from '@freellmapi/shared/types.js';
import { getDb } from '../db/index.js';
import {
  routeRequest,
  resolveStickyPreference,
  routingReserveTokens,
  resolveModelGroupCandidates,
  type ChainRow,
  type RouteResult,
} from '../services/router.js';
import {
  getModelGroups,
  isUnifyEnabled,
  resolveRequestedIdForDispatch,
} from '../services/model-groups.js';
import {
  fallbackRoutingTokens,
  newFallbackState,
  noProviderKeyError,
  recordUpstreamSuccess,
  runFallbackLoop,
  setExhaustionHeaders,
  setFallbackHeaders,
  REASONING_HOLD_MAX_MS,
  type AttemptRecord,
  type ExhaustionBody,
} from './fallback-loop.js';
import { routedViaValue } from './header-value.js';
import { applyTokenBudget, tokenBudgetMessage } from './guardrails.js';
import {
  contentToString,
  estimateInputTokens,
  messageHasImage,
} from './content.js';
import { routeOutputBudget } from './output-cap.js';
import { normalizeMessageImages } from './image-normalize.js';
import { repairToolArguments, toolSchemaMap } from './tool-args.js';
import { invalidToolArgumentsError, invalidToolCallReasons, isToolArgumentValidationEnabled } from './tool-validate.js';
import {
  containsDialectMarker,
  couldBecomeDialectMarker,
  rescueInlineToolCalls,
  startsWithDialectMarker,
} from './tool-call-rescue.js';
import { sanitizeProviderErrorMessage } from './error-redaction.js';
import { newClientAbortError, isUpstreamClassificationOutput } from './error-classify.js';
import { extractUpstreamStatus, logRequest } from './request-log.js';
import { startStreamKeepalive, streamKeepaliveMs } from './stream-keepalive.js';
import { getStickyModel, setStickyModel } from '../routes/proxy.js';
import type { CompletionOptions } from '../providers/base.js';
import { ToolCallAccumulator, type ToolCallAcc } from './tool-call-accumulator.js';
import { emptyCompletionError, isReasoningOnlyEmptyCompletion } from './empty-turn.js';

export interface InboundChatRequest {
  model?: string;
  messages: ChatMessage[];
  stream: boolean;
  maxTokens?: number;
  /** Output cap when the client asks for none (after the token budget check). */
  defaultMaxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  tools?: ChatToolDefinition[];
  toolChoice?: ChatToolChoice;
  parallelToolCalls?: boolean;
  topK?: number;
  responseFormat?: CompletionOptions['response_format'];
  reasoningEffort?: CompletionOptions['reasoning_effort'];
  sessionId?: string;
  endpoint: string;
}

export interface InboundChatResult {
  route: RouteResult;
  text: string;
  reasoning: string;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
  promptTokens: number;
  completionTokens: number;
}

export interface InboundChatWire {
  sendError(res: Response, status: number, message: string, code?: string): void;
  sendNonStream(res: Response, result: InboundChatResult): void;
  startStream(res: Response, route?: RouteResult): void;
  /** Flush streaming transport headers early with no body bytes (non-SSE and SSE). */
  flushEarlyHeaders?(res: Response): void;
  /** Emit a content-free SSE keep-alive frame (SSE formats only; omitted for NDJSON/JSON). */
  sendKeepalive?(res: Response): void;
  sendTextDelta(res: Response, route: RouteResult, text: string): void;
  sendReasoningDelta?(res: Response, route: RouteResult, text: string): void;
  sendToolCalls?(res: Response, route: RouteResult, calls: ChatToolCall[]): void;
  finishStream(res: Response, result: InboundChatResult): void;
  sendStreamError?(res: Response, message: string, status?: number, code?: string): void;
}

interface ResolvedPin {
  preferredModel?: number;
  strictChain?: ChainRow[];
  pinnedLabel: string | null;
}

function resolvePin(model: string | undefined, messages: ChatMessage[], sessionId?: string): ResolvedPin {
  const requested = model?.trim();
  const auto = !requested || requested.toLowerCase() === 'auto' || requested.toLowerCase().startsWith('auto:');
  if (auto) {
    return {
      preferredModel: resolveStickyPreference(getStickyModel(messages, sessionId)),
      pinnedLabel: null,
    };
  }

  const db = getDb();
  const resolved = isUnifyEnabled()
    ? resolveRequestedIdForDispatch(requested, getModelGroups())
    : null;
  const members = resolved?.memberDbIds ?? null;
  if (members?.length) {
    const strictChain = resolveModelGroupCandidates(members, resolved!.demotedDbIds);
    if (strictChain.length === 0) {
      const err = new Error(`Model '${requested}' has no enabled provider with a usable key`) as Error & { status?: number; code?: string };
      const { status, code } = noProviderKeyError();
      err.status = status;
      err.code = code;
      throw err;
    }
    const sticky = getStickyModel(messages, sessionId, requested);
    return {
      preferredModel: sticky != null && strictChain.some(row => row.model_db_id === sticky)
        ? sticky
        : undefined,
      strictChain,
      pinnedLabel: requested,
    };
  }

  const enabled = db.prepare(
    'SELECT id FROM models WHERE model_id = ? AND enabled = 1',
  ).get(requested) as { id: number } | undefined;
  if (!enabled) {
    const err = new Error(`Model '${requested}' is disabled or is not in the catalog`) as Error & { status?: number; code?: string };
    err.status = 404;
    err.code = 'model_not_found';
    throw err;
  }
  return { preferredModel: enabled.id, pinnedLabel: requested };
}

function sendExhaustion(
  res: Response,
  wire: InboundChatWire,
  exhaustion: ExhaustionBody,
  attempts: AttemptRecord[],
  streamOpened: boolean,
): void {
  if (streamOpened || res.headersSent) {
    try { wire.sendStreamError?.(res, exhaustion.message, exhaustion.status, exhaustion.code); } catch { /* socket gone */ }
    try { if (!res.writableEnded) res.end(); } catch { /* socket gone */ }
    return;
  }
  setFallbackHeaders(res, attempts.length, attempts);
  setExhaustionHeaders(res, exhaustion);
  wire.sendError(res, exhaustion.status, exhaustion.message, exhaustion.code);
}

/**
 * Provider-neutral execution for non-OpenAI inbound protocols. The protocol
 * router owns validation and wire translation; this function owns the same
 * routing, retry, cooldown, accounting, pinning, and disconnect behavior as
 * the established OpenAI/Anthropic/Responses surfaces.
 */
export async function runInboundChat(
  req: Request,
  res: Response,
  input: InboundChatRequest,
  wire: InboundChatWire,
): Promise<void> {
  const start = Date.now();
  // Downscale over-threshold inline images BEFORE estimation and routing so
  // token budgets, payload limits, and upstream transfers all see the shrunk
  // bytes (see lib/image-normalize.ts). Mutates the image blocks in place.
  await normalizeMessageImages(input.messages);
  const estimatedInputTokens = estimateInputTokens(input.messages, input.tools);
  const budget = applyTokenBudget(estimatedInputTokens, input.maxTokens);
  if (budget.rejection) {
    wire.sendError(res, 413, tokenBudgetMessage(budget.rejection), 'request_token_budget');
    return;
  }
  const defaultMaxTokens = input.defaultMaxTokens ?? 1024;
  const maxTokens = input.maxTokens
    ?? (budget.maxTokens != null ? Math.min(defaultMaxTokens, budget.maxTokens) : defaultMaxTokens);

  let pin: ResolvedPin;
  try {
    pin = resolvePin(input.model, input.messages, input.sessionId);
  } catch (error: any) {
    wire.sendError(res, error.status ?? 404, error.message, error.code ?? 'model_not_found');
    return;
  }

  const state = newFallbackState();
  const attemptLog: AttemptRecord[] = [];
  const wantsTools = (input.tools?.length ?? 0) > 0;
  // Lets the failover loop learn which models reject tool calls (#1230).
  state.wantsTools = wantsTools;
  const imageRequest = messageHasImage(input.messages);
  // Capped reserve (#470); threaded to the router separately because it is an
  // exact count and must not be inflated by the context-window safety margin
  // (#956 review).
  const outputReserve = routingReserveTokens(maxTokens);
  const estimatedTotal = estimatedInputTokens + outputReserve;
  state.estimatedTotalTokens = estimatedTotal;
  const schemas = toolSchemaMap(input.tools);
  let clientGone = false;
  const clientAbort = new AbortController();
  let stopKeepalive = () => {};
  res.on('close', () => {
    stopKeepalive();
    if (!res.writableEnded) {
      clientGone = true;
      clientAbort.abort(newClientAbortError());
    }
  });

  // Request-scoped pre-content keep-alive (#1642, #2217): flushes early 200
  // headers (and emits SSE comments for SSE formats only; non-SSE formats
  // flush headers once with no body bytes). Stops at the first real commit.
  let requestSettled = false;
  let contentCommitted = false;
  let headersFlushedEarly = false;
  let bodyOpened = false;
  if (input.stream && (wire.sendKeepalive || wire.flushEarlyHeaders)) {
    stopKeepalive = startStreamKeepalive(
      streamKeepaliveMs(),
      () => requestSettled || contentCommitted || clientGone || res.writableEnded || res.destroyed,
      () => {
        if (!headersFlushedEarly && !res.headersSent) {
          wire.flushEarlyHeaders?.(res);
          headersFlushedEarly = true;
        }
        if (wire.sendKeepalive) {
          wire.sendKeepalive(res);
        } else {
          // Non-SSE formats (Ollama NDJSON, Gemini JSON-array): header flush
          // once only, zero body bytes.
          stopKeepalive();
        }
      },
    );
  }

  const options: CompletionOptions = {
    temperature: input.temperature,
    max_tokens: maxTokens,
    top_p: input.topP,
    top_k: input.topK,
    stop: input.stop,
    tools: input.tools,
    tool_choice: input.toolChoice,
    parallel_tool_calls: input.parallelToolCalls,
    response_format: input.responseFormat,
    reasoning_effort: input.reasoningEffort,
    signal: clientAbort.signal,
  };

  try {
  await runFallbackLoop({
    state,
    attemptLog,
    requireVision: imageRequest,
    logIdentity: { surface: 'inbound chat', requestedModel: input.model ?? 'auto' },
    clientGone: () => clientGone,
    route: () => {
      // #507: after the first 413 / context-length rejection the parser
      // latches the provider-reported REQUESTED size onto state. Inflate the
      // routing estimate on the next attempt so low-tpm / small-window models
      // are skipped by the existing gates in router.ts instead of re-firing.
      const routingTotal = fallbackRoutingTokens(state, estimatedTotal, outputReserve);
      return routeRequest(
        routingTotal,
        state.skipKeys.size ? state.skipKeys : undefined,
        pin.preferredModel,
        imageRequest,
        wantsTools,
        state.skipModels.size ? state.skipModels : undefined,
        pin.strictChain,
        input.responseFormat !== undefined,
        state.skipPlatforms.size ? state.skipPlatforms : undefined,
        outputReserve,
        undefined, undefined, input.model,
      );
    },
    dispatch: async (route, attempt) => {
      if (!input.stream) {
        const result = await route.provider.chatCompletion(
          route.apiKey,
          input.messages,
          route.modelId,
          { ...options, contextBudget: routeOutputBudget(route, estimatedInputTokens) },
        );
        const message = result.choices?.[0]?.message;
        let text = contentToString(message?.content ?? '');
        const reasoning = message?.reasoning_content ?? '';
        let toolCalls = message?.tool_calls ?? [];
        // Reasoning-only is an empty turn to the caller — coding agents stall
        // on a blank reply — so it fails over like an empty completion,
        // mirroring the Anthropic surface's non-streaming check (#1184).
        // Reasoning-only skips the model for this request (#2519).
        if (!text && toolCalls.length === 0) {
          throw emptyCompletionError(route.displayName, { reasoning, finishReason: result.choices?.[0]?.finish_reason });
        }
        // #809: a bare "safe"/"unsafe" classification word from a relay is an
        // upstream filter, not the requested model — fail over like an empty
        // completion.
        if (isUpstreamClassificationOutput(text, route.platform) && toolCalls.length === 0) {
          throw Object.assign(
            new Error(`empty completion from ${route.displayName} (upstream classification output)`),
            result.choices?.[0]?.finish_reason === 'length' ? { skipBench: true } : {},
          );
        }
        if (wantsTools && text && toolCalls.length === 0) {
          const rescue = rescueInlineToolCalls(
            text,
            new Set((input.tools ?? []).map(tool => tool.function.name)),
          );
          if (rescue.detected && !rescue.calls) {
            throw new Error(`unparseable inline tool-call dialect from ${route.displayName}`);
          }
          if (rescue.detected && rescue.calls) {
            toolCalls = rescue.calls.map((call, index) => ({
              id: `call_${Date.now()}_${index}`,
              type: 'function' as const,
              function: {
                name: call.name,
                arguments: repairToolArguments(
                  call.arguments,
                  schemas.get(call.name),
                ),
              },
            }));
            text = rescue.cleanText;
          }
        }
        for (const call of toolCalls) {
          call.function.arguments = repairToolArguments(
            call.function.arguments,
            schemas.get(call.function.name),
          );
        }
        // Opt-in schema verdict on what the repair could not fix. Nothing has
        // been written yet on this path, so the failover hop is invisible.
        if (isToolArgumentValidationEnabled() && toolCalls.length > 0) {
          const invalid = invalidToolCallReasons(toolCalls, schemas);
          if (invalid.length > 0) throw invalidToolArgumentsError(route.displayName, invalid);
        }
        const promptTokens = result.usage?.prompt_tokens ?? estimatedInputTokens;
        const completionTokens = result.usage?.completion_tokens
          ?? Math.ceil((text.length + reasoning.length + toolCalls.reduce(
            (n, call) => n + call.function.name.length + call.function.arguments.length,
            0,
          )) / 4);
        const normalized: InboundChatResult = {
          route,
          text,
          reasoning,
          toolCalls,
          finishReason: result.choices?.[0]?.finish_reason ?? null,
          promptTokens,
          completionTokens,
        };
        recordUpstreamSuccess(route, result.usage?.total_tokens ?? promptTokens + completionTokens, state);
        if (pin.pinnedLabel == null) setStickyModel(input.messages, route.modelDbId, input.sessionId);
        res.setHeader('X-Routed-Via', routedViaValue(route.platform, route.modelId));
        setFallbackHeaders(res, attempt, attemptLog);
        logRequest(
          route.platform,
          route.modelId,
          route.keyId,
          'success',
          promptTokens,
          completionTokens,
          Date.now() - start,
          null,
          null,
          pin.pinnedLabel,
          null,
          'http',
        );
        wire.sendNonStream(res, normalized);
        return 'done';
      }

      let committed = false;
      let text = '';
      let reasoning = '';
      let finishReason: string | null = null;
      let outputTokens = 0;
      let upstreamUsage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
      // #2241: ToolCallAccumulator, not `index ?? 0`, so a delta that packs
      // several complete calls without a valid index stays several calls.
      const toolCallAcc = new ToolCallAccumulator();
      const thoughtSignatures = new Map<ToolCallAcc, string>();
      const rescuedCalls: Array<{ id?: string; name: string; args: string; thoughtSignature?: string }> = [];
      let dialectMode: 'undecided' | 'passthrough' | 'dialect' = 'undecided';
      let heldText = '';
      // Thinking deltas held until something commit-worthy arrives (#1184) —
      // the same buffer the Anthropic surface keeps: a stream that produces
      // ONLY reasoning stays uncommitted through to stream end and fails over
      // invisibly, instead of locking the ladder on a blank reply. Flushed in
      // order (before the text/tool output) the moment the stream commits.
      let heldReasoning = '';
      const attemptStart = Date.now();
      const commit = () => {
        if (committed) return;
        contentCommitted = true;
        stopKeepalive();
        if (!bodyOpened) {
          if (!headersFlushedEarly && !res.headersSent) {
            res.setHeader('X-Routed-Via', routedViaValue(route.platform, route.modelId));
            setFallbackHeaders(res, attempt, attemptLog);
          }
          wire.startStream(res, route);
          bodyOpened = true;
        }
        committed = true;
        if (heldReasoning) {
          wire.sendReasoningDelta?.(res, route, heldReasoning);
          heldReasoning = '';
        }
      };

      try {
        const stream = route.provider.streamChatCompletion(
          route.apiKey,
          input.messages,
          route.modelId,
          { ...options, contextBudget: routeOutputBudget(route, estimatedInputTokens) },
        );
        for await (const chunk of stream) {
          if (clientGone) break;
          const anyChunk = chunk as Record<string, any>;
          if (anyChunk.error && !anyChunk.choices) {
            throw new Error(anyChunk.error.message ?? `in-band provider error from ${route.displayName}`);
          }
          // Usage comes on its own choice-less frame or on the last choice
          // frame, as on /chat/completions.
          if (anyChunk.usage) upstreamUsage = anyChunk.usage;
          const choice = anyChunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const deltaText = typeof choice.delta?.content === 'string' ? choice.delta.content : '';
          const deltaReasoning = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
          if (deltaText) {
            text += deltaText;
            outputTokens += Math.ceil(deltaText.length / 4);
            if (!wantsTools || dialectMode === 'passthrough') {
              commit();
              wire.sendTextDelta(res, route, deltaText);
            } else {
              heldText += deltaText;
              const probe = heldText.trimStart();
              if (startsWithDialectMarker(probe)) {
                dialectMode = 'dialect';
              } else if (!couldBecomeDialectMarker(probe) || heldText.length > 256) {
                dialectMode = 'passthrough';
                commit();
                wire.sendTextDelta(res, route, heldText);
                heldText = '';
              }
            }
          }
          if (typeof deltaReasoning === 'string' && deltaReasoning) {
            reasoning += deltaReasoning;
            outputTokens += Math.ceil(deltaReasoning.length / 4);
            // #1642: long reasoning with nothing sent yet: commit, then stream it live.
            if (!committed && wire.sendReasoningDelta && Date.now() - attemptStart >= REASONING_HOLD_MAX_MS) commit();
            if (committed) {
              wire.sendReasoningDelta?.(res, route, deltaReasoning);
            } else {
              // Hold rather than commit: thinking alone is not proof the turn
              // will produce a usable answer (#1184).
              heldReasoning += deltaReasoning;
            }
          }
          for (const call of choice.delta?.tool_calls ?? []) {
            const acc = toolCallAcc.add(call);
            const signature = call.thought_signature ?? call.thoughtSignature;
            if (typeof signature === 'string' && signature && !thoughtSignatures.has(acc)) thoughtSignatures.set(acc, signature);
          }
        }

        if (heldText) {
          const rescue = (dialectMode === 'dialect' || containsDialectMarker(heldText))
            ? rescueInlineToolCalls(
              heldText,
              new Set((input.tools ?? []).map(tool => tool.function.name)),
            )
            : { detected: false as const, calls: null, cleanText: heldText };
          if (rescue.detected && !rescue.calls) {
            throw new Error(`unparseable inline tool-call dialect from ${route.displayName}`);
          }
          if (rescue.detected && rescue.calls) {
            text = text.slice(0, Math.max(0, text.length - heldText.length)) + rescue.cleanText;
            if (rescue.cleanText) {
              commit();
              wire.sendTextDelta(res, route, rescue.cleanText);
            }
            for (const call of rescue.calls) rescuedCalls.push({ name: call.name, args: call.arguments });
          } else {
            commit();
            wire.sendTextDelta(res, route, heldText);
          }
          heldText = '';
        }

        const toolCalls: ChatToolCall[] = [
          ...toolCallAcc.entries().map(call => ({ ...call, thoughtSignature: thoughtSignatures.get(call) })),
          ...rescuedCalls,
        ]
          .filter(call => call.name)
          .map((call, index) => ({
            id: call.id || `call_${Date.now()}_${index}`,
            type: 'function' as const,
            function: {
              name: call.name,
              arguments: repairToolArguments(call.args || '{}', schemas.get(call.name)),
            },
            ...(call.thoughtSignature ? { thought_signature: call.thoughtSignature } : {}),
          }));
        // Opt-in schema verdict, before the tool calls are committed. Tool
        // calls are buffered to the end of the stream on this path, so a
        // tool-only turn has sent nothing yet and can still fail over. A turn
        // that already streamed real text is past its commit point — leave it
        // alone rather than tearing down a stream the client is reading.
        // Whitespace or an early reasoning commit (#1642) is not real text.
        if (isToolArgumentValidationEnabled() && toolCalls.length > 0 && (!committed || !text.trim())) {
          const invalid = invalidToolCallReasons(toolCalls, schemas);
          if (invalid.length > 0) throw invalidToolArgumentsError(route.displayName, invalid);
        }
        if (toolCalls.length) {
          commit();
          wire.sendToolCalls?.(res, route, toolCalls);
          outputTokens += Math.ceil(toolCalls.reduce(
            (n, call) => n + call.function.name.length + call.function.arguments.length,
            0,
          ) / 4);
        }
        // Reasoning-only is an empty turn to the caller (#1184) — same rule as
        // the non-streaming path above; nothing was committed, so the failover
        // hop is invisible to the client.
        if (!text && toolCalls.length === 0) {
          if (clientGone) return 'committed';
          throw emptyCompletionError(route.displayName, { reasoning, finishReason });
        }
        // #809: bare "safe"/"unsafe" classification output from a relay is an
        // upstream filter, not the requested model — fail over like an empty
        // completion.
        if (isUpstreamClassificationOutput(text, route.platform) && toolCalls.length === 0) {
          if (clientGone) return 'committed';
          throw Object.assign(
            new Error(`empty completion from ${route.displayName} (upstream classification output)`),
            finishReason === 'length' ? { skipBench: true } : {},
          );
        }

        const promptTokens = upstreamUsage?.prompt_tokens ?? estimatedInputTokens;
        const completionTokens = upstreamUsage?.completion_tokens ?? outputTokens;
        const normalized: InboundChatResult = {
          route,
          text,
          reasoning,
          toolCalls,
          finishReason,
          promptTokens,
          completionTokens,
        };
        wire.finishStream(res, normalized);
        recordUpstreamSuccess(route, upstreamUsage?.total_tokens ?? promptTokens + completionTokens, state);
        if (pin.pinnedLabel == null) setStickyModel(input.messages, route.modelDbId, input.sessionId);
        logRequest(
          route.platform,
          route.modelId,
          route.keyId,
          'success',
          promptTokens,
          completionTokens,
          Date.now() - start,
          null,
          null,
          pin.pinnedLabel,
          null,
          'http',
        );
        return 'done';
      } catch (error: any) {
        // After a #1642 commit a reasoning-only turn sent thinking, never an
        // answer: the next model answers on this stream (#2519).
        if (!committed || isReasoningOnlyEmptyCompletion(error)) throw error;
        wire.sendStreamError?.(res, sanitizeProviderErrorMessage(error.message));
        if (!res.writableEnded) res.end();
        logRequest(
          route.platform,
          route.modelId,
          route.keyId,
          'error',
          estimatedInputTokens,
          outputTokens,
          Date.now() - start,
          sanitizeProviderErrorMessage(error.message),
          null,
          pin.pinnedLabel,
          null,
          'http',
          null,
          extractUpstreamStatus(error),
        );
        return 'committed';
      }
    },
    logFailure: (route, error) => {
      logRequest(
        route.platform,
        route.modelId,
        route.keyId,
        'error',
        estimatedInputTokens,
        0,
        Date.now() - start,
        sanitizeProviderErrorMessage(error.message),
        null,
        pin.pinnedLabel,
        null,
        'http',
        null,
        extractUpstreamStatus(error),
      );
    },
    onFatal: (route, error, attempt) => {
      const message = `Provider error (${route.displayName}): ${sanitizeProviderErrorMessage(error.message)}`;
      if (headersFlushedEarly || bodyOpened || res.headersSent) {
        try { wire.sendStreamError?.(res, message, 502, 'upstream_error'); } catch { /* socket gone */ }
        try { if (!res.writableEnded) res.end(); } catch { /* socket gone */ }
        return;
      }
      setFallbackHeaders(res, attempt, attemptLog);
      wire.sendError(
        res,
        502,
        message,
        'upstream_error',
      );
    },
    onRoutingExhausted: (_lastError, _routeError, exhaustion, info) => {
      sendExhaustion(res, wire, exhaustion, info.attempts, headersFlushedEarly || bodyOpened);
    },
    onExhausted: (exhaustion, info) => {
      sendExhaustion(res, wire, exhaustion, info.attempts, headersFlushedEarly || bodyOpened);
    },
  });
  } catch (err: any) {
    if (input.stream && (headersFlushedEarly || bodyOpened || res.headersSent) && !res.writableEnded && !clientGone) {
      console.error('[InboundChat] Unexpected error after streaming headers flushed:', err);
      const message = (process.env.NODE_ENV ?? 'development') === 'production'
        ? 'Internal server error'
        : sanitizeProviderErrorMessage(err?.message ?? 'Internal server error');
      try { wire.sendStreamError?.(res, message, 500, 'INTERNAL'); } catch { /* socket gone */ }
      try { if (!res.writableEnded) res.end(); } catch { /* socket gone */ }
      return;
    }
    throw err;
  } finally {
    requestSettled = true;
    stopKeepalive();
  }
}
