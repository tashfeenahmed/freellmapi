// The agent loop: send the conversation to the gateway's `/chat/completions`,
// run whatever tools the reply asks for, feed the results back, and repeat
// until the model answers without calling a tool.

import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { resolveInWorkspace } from './workspace.js';
import type {
  AgentLoopEvents,
  AgentLoopOptions,
  AgentMessage,
  AgentRunResult,
  OpenAIToolCall,
  ParsedToolCall,
  TodoItem,
  ToolContext,
  ToolResult,
} from './types.js';
import { createDefaultTools, ToolRegistry } from './tools.js';
import { formatOpenAITools, formatSystemPromptWithTools, parseToolCalls } from './parser.js';
import { ContextManager, estimateTokens } from './context.js';
import { fallbackDigest, summarizeConversation } from './compaction.js';
import { splitThinkTag, ThinkTagStreamFilter } from '../lib/think-tags.js';
import { isVerifyCommand, sameCommand } from './guardrails.js';

export const DENIED_RESULT = 'The user denied this command.';
export const CANCELLED_RESULT = 'Cancelled by the user.';
export const DEFAULT_MAX_ITERATIONS = 200;
/** Identical failing calls in a row before the loop steps in. */
const REPEAT_FAILURE_LIMIT = 3;
const REPEAT_NOTE =
  'This exact call has now failed several times in a row. Stop repeating it: read the error, check your assumptions (paths, arguments, the command itself) and try a different approach, or explain what is blocking you.';
/** Prefix of a tool result a guardrail refused. */
export const BLOCKED_PREFIX = 'Blocked by a guardrail: ';
/** Prefix of the user-role message the harness adds when its own check fails. */
export const CHECK_PREFIX = '[Harness check]';
const HYPOTHESIS_NOTE =
  'Your fixes have not made this pass yet. Before editing again: re-read the failing code and the whole error output, then state in one or two sentences your hypothesis about the root cause, and only then change the code.';
/** Identical calls, with no file written in between, before the loop warns and then pauses. */
const NO_PROGRESS_WARN = 3;
const NO_PROGRESS_STOP = 6;
const NO_PROGRESS_NOTE =
  'You have made this exact call several times without changing any file in between, so its result will not change. Use what you already have, or try a different approach.';
/** Calls that legitimately repeat: polling a background job, updating the plan, asking the user. */
const REPEATABLE = new Set(['command_output', 'update_todos', 'ask_user', 'remember', 'forget']);
const FILE_WRITERS = new Set(['write_file', 'edit_file']);
const CHECK_OUTPUT_CHARS = 4000;

function tailChars(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max)}`;
}

/** Tools whose effects can change files a cached read refers to. */
const INVALIDATES_READS = new Set(['write_file', 'edit_file', 'run_command']);

/** A gateway error that means the request did not fit the model's window. */
export function isContextOverflowError(message: string): boolean {
  return /context(_| )?(length|window)|too (long|large)|maximum (context|prompt)|max(imum)?_?tokens|reduce the length|HTTP 413|prompt is too long|input.*exceeds|token limit/i.test(message);
}

/** Read-only tools with zero side effects on disk or workspace state that may run concurrently. */
const PARALLEL_READ_TOOLS = new Set([
  'read_file',
  'glob_search',
  'grep_search',
  'list_directory',
  'spawn_subagent',
]);

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  cache_read_input_tokens?: number;
}

interface Completion {
  content: string;
  tool_calls?: OpenAIToolCall[];
  model?: string;
  reasoning?: string;
}

function toOpenAIToolCall(call: ParsedToolCall): OpenAIToolCall {
  return {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.raw || JSON.stringify(call.arguments) },
  };
}

export class AgentLoop extends EventEmitter<AgentLoopEvents> {
  readonly toolRegistry: ToolRegistry;

  private readonly gatewayUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly workspaceDir: string;
  private readonly systemPrompt?: string;
  private readonly maxIterations: number;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly approve?: (call: ParsedToolCall) => Promise<boolean>;
  private readonly requireApproval: Set<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly contextBudget?: number;
  private readonly initialContextStart: number;
  private readonly initialDigest: string;
  private readonly getTodos: () => TodoItem[];
  private readonly autoCompact: boolean;
  private readonly sessionId?: string;
  private readonly needsApproval?: (call: ParsedToolCall) => boolean;
  private readonly checkCall?: (call: ParsedToolCall) => string | null;
  private readonly maxTurnTokens: number;
  private readonly verify?: AgentLoopOptions['verify'];
  private readonly maxVerifyRounds: number;
  /** Prompt tokens and refused calls in the current run. */
  private runPromptTokens = 0;
  private runBlocked = 0;

  constructor(opts: AgentLoopOptions) {
    super();
    this.gatewayUrl = opts.gatewayUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.workspaceDir = opts.workspaceDir;
    this.systemPrompt = opts.systemPrompt;
    this.maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.maxTokens = opts.maxTokens ?? 8192;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.approve = opts.approve;
    this.requireApproval = opts.requireApproval;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.toolRegistry = new ToolRegistry(opts.tools ?? createDefaultTools());
    this.contextBudget = opts.contextBudget;
    this.initialContextStart = opts.contextStart ?? 0;
    this.initialDigest = opts.digest ?? '';
    this.getTodos = opts.getTodos ?? (() => []);
    this.autoCompact = opts.autoCompact ?? true;
    this.sessionId = opts.sessionId;
    this.needsApproval = opts.needsApproval;
    this.checkCall = opts.checkCall;
    this.maxTurnTokens = opts.maxTurnTokens ?? 0;
    this.verify = opts.verify;
    this.maxVerifyRounds = opts.maxVerifyRounds ?? 2;
  }

  private newContext(history: AgentMessage[], contextStart: number, digest: string): ContextManager {
    const context = new ContextManager(this.contextBudget ? { budgetTokens: this.contextBudget } : {});
    context.setSystemPrompt(formatSystemPromptWithTools(this.toolRegistry.getAll(), this.systemPrompt));
    for (const message of history) context.addMessage({ ...message });
    context.restore(contextStart, digest);
    return context;
  }

  /**
   * Summarizes everything before the last few turns into the digest. Returns
   * false when there was nothing old enough to fold. Never throws: when the
   * summary call fails, a digest of the user's requests and the agent's
   * answers is used instead.
   */
  private async compact(context: ContextManager, auto: boolean, signal?: AbortSignal, focus?: string): Promise<boolean> {
    let cut = context.compactionCut();
    if (cut === -1) cut = context.compactionCut(1);
    if (cut === -1) return false;
    const before = context.estimateViewTokens();
    const folded = context.messagesToCompact(cut);
    this.emit('phase', { phase: 'compacting' });
    let digest: string;
    try {
      digest = await summarizeConversation({
        gatewayUrl: this.gatewayUrl,
        apiKey: this.apiKey,
        model: this.model,
        messages: folded,
        previousDigest: context.digest,
        todos: this.getTodos(),
        focus,
        fetchImpl: this.fetchImpl,
        signal,
      });
    } catch {
      if (signal?.aborted) return false;
      digest = fallbackDigest(folded, context.digest, this.getTodos());
    }
    context.applyCompaction(digest, cut);
    this.emit('compaction', {
      digest,
      contextStart: cut,
      beforeTokens: before,
      afterTokens: context.estimateViewTokens(),
      auto,
    });
    return true;
  }

  /**
   * Compacts a saved conversation on request (the user's /compact), outside a
   * run. Returns the new view start and digest, or null when there is nothing
   * to fold.
   */
  async compactHistory(
    history: AgentMessage[],
    contextStart: number,
    digest: string,
    focus?: string,
    signal?: AbortSignal,
  ): Promise<{ contextStart: number; digest: string } | null> {
    const context = this.newContext(history, contextStart, digest);
    const done = await this.compact(context, false, signal, focus);
    return done ? { contextStart: context.contextStart, digest: context.digest } : null;
  }

  /** Estimated tokens of the model view a run on `history` would send. */
  estimateView(history: AgentMessage[], contextStart: number, digest: string): { tokens: number; budget: number } {
    const context = this.newContext(history, contextStart, digest);
    return { tokens: context.estimateViewTokens(), budget: context.budgetTokens };
  }

  /**
   * Runs `prompt` on top of `history` (the prior conversation, without a
   * system prompt) until the model gives a final answer, `maxIterations` is
   * reached, the gateway fails, or `signal` aborts.
   */
  async run(
    prompt: string,
    history: AgentMessage[],
    signal?: AbortSignal,
    extra: { images?: string[]; checkpoint?: string } = {},
  ): Promise<AgentRunResult> {
    const context = this.newContext(history, this.initialContextStart, this.initialDigest);
    context.addUserMessage(prompt, extra);

    const toolContext: ToolContext = { workspaceDir: this.workspaceDir, signal, sessionId: this.sessionId };
    let learnedBudget: number | undefined;
    this.runPromptTokens = 0;
    this.runBlocked = 0;
    // Files written this run, whether any were written since the last passing
    // check, and the checked-finish state.
    const changedFiles = new Set<string>();
    let dirty = false;
    let verifyRounds = 0;
    let verifyResult: { command: string; ok: boolean } | undefined;
    // A check command that keeps failing across edits: time to step back.
    let checkFailures = 0;
    let editedSinceCheckFailure = false;
    // Identical calls since the last file write.
    const sinceWrite = new Map<string, number>();
    const base = () => ({
      messages: context.transcript(),
      contextStart: context.contextStart,
      digest: context.digest,
      ...(changedFiles.size ? { changedFiles: [...changedFiles] } : {}),
      ...(this.runBlocked ? { blocked: this.runBlocked } : {}),
      ...(verifyResult ? { verify: verifyResult } : {}),
      ...(learnedBudget ? { learnedBudget } : {}),
    });
    const pause = (iterations: number, error: string): AgentRunResult => ({ ok: false, paused: true, error, iterations, ...base() });
    const aborted = (iterations: number): AgentRunResult => ({
      ok: false,
      error: 'Agent run was aborted.',
      iterations,
      ...base(),
    });

    // Same failing call (name + arguments) seen how many times in a row.
    let lastFailure = '';
    let failureStreak = 0;
    // read_file results still in view, by path+range: [mtime, transcript index].
    const reads = new Map<string, { mtimeMs: number; index: number; step: number }>();

    let iteration = 0;
    while (iteration < this.maxIterations) {
      if (signal?.aborted) return aborted(iteration);
      if (this.maxTurnTokens > 0 && this.runPromptTokens >= this.maxTurnTokens) {
        return pause(
          iteration,
          `Paused: this turn has sent ${this.runPromptTokens.toLocaleString('en-US')} prompt tokens, over its budget of ${this.maxTurnTokens.toLocaleString('en-US')}. Continue to let the agent keep going.`,
        );
      }
      iteration++;

      if (this.autoCompact && context.needsCompaction()) {
        await this.compact(context, true, signal);
        if (signal?.aborted) return aborted(iteration);
      }
      this.emit('context', { tokens: context.estimateViewTokens(), budget: context.budgetTokens });

      let completion: Completion | undefined;
      let overflowRetried = false;
      let callStarted = Date.now();
      while (!completion) {
        try {
          this.emit('phase', { phase: 'thinking' });
          callStarted = Date.now();
          completion = await this.sendChatCompletion(context, signal);
        } catch (err: unknown) {
          if (signal?.aborted) return aborted(iteration);
          const error = err instanceof Error ? err : new Error(String(err));
          // The provider says the request is too long for it: learn a smaller
          // budget, fold older turns into the digest, and try once more.
          if (!overflowRetried && isContextOverflowError(error.message)) {
            overflowRetried = true;
            learnedBudget = Math.floor(Math.min(context.budgetTokens, context.estimateViewTokens()) * 0.6);
            context.setBudget(learnedBudget);
            await this.compact(context, true, signal);
            continue;
          }
          // An 'error' emit with no listener throws; the result already carries it.
          if (this.listenerCount('error') > 0) this.emit('error', error);
          return {
            ok: false,
            error: `Failed to communicate with LLM gateway: ${error.message}`,
            iterations: iteration,
            ...base(),
          };
        }
      }

      const parsed = parseToolCalls(completion.content, completion.tool_calls);
      if (parsed.thought) {
        this.emit('message', {
          role: 'assistant',
          content: parsed.thought,
          ms: Date.now() - callStarted,
          ...(completion.model ? { model: completion.model } : {}),
          ...(completion.reasoning ? { reasoning: completion.reasoning } : {}),
        });
      }
      // Native calls go back as `tool_calls` + `role: 'tool'` results paired by id.
      // The ids come from the parsed calls, which fill in any id the gateway left
      // out. Text-dialect calls stay in the assistant text and their results go
      // back as one `user` message (see ContextManager.addTextToolResults).
      const native = Array.isArray(completion.tool_calls) && completion.tool_calls.length > 0;
      context.addAssistantMessage(
        completion.content,
        native ? parsed.toolCalls.map(toOpenAIToolCall) : undefined,
        { model: completion.model, reasoning: completion.reasoning, ms: Date.now() - callStarted },
      );

      if (parsed.toolCalls.length === 0) {
        // Checked finish: the agent says it is done after changing files and
        // has not run the check since. Run it; a failure goes back to the agent.
        if (this.verify && dirty && verifyRounds < this.maxVerifyRounds) {
          const { command } = this.verify;
          this.emit('phase', { phase: 'verifying', detail: command });
          this.emit('verify', { command, status: 'running' });
          let check: { ok: boolean; output: string; skipped?: boolean };
          try {
            check = await this.verify.run(signal);
          } catch (err) {
            check = { ok: false, output: err instanceof Error ? err.message : String(err) };
          }
          if (signal?.aborted) return aborted(iteration);
          if (!check.skipped) {
            dirty = false;
            verifyResult = { command, ok: check.ok };
            const output = tailChars(check.output, CHECK_OUTPUT_CHARS);
            this.emit('verify', { command, status: check.ok ? 'passed' : 'failed', output });
            if (!check.ok) {
              verifyRounds++;
              if (verifyRounds < this.maxVerifyRounds) {
                context.addUserMessage(
                  `${CHECK_PREFIX} \`${command}\` failed after your changes, so the task is not done yet:\n\n\`\`\`text\n${output}\n\`\`\`\n\n${HYPOTHESIS_NOTE} If the failure has nothing to do with your change, say so and explain why instead.`,
                );
                continue;
              }
            }
          }
        }
        this.emit('phase', { phase: 'responding' });
        const output = parsed.thought || completion.content || '(Completed)';
        this.emit('finish', { result: output, iterations: iteration });
        return { ok: true, output, iterations: iteration, ...base() };
      }

      const textResults: Array<{ id: string; name: string; output: string }> = [];
      for (const batch of this.partitionToolBatches(parsed.toolCalls)) {
        if (signal?.aborted) {
          for (const call of batch) {
            // Answer every call the cancel left unrun: a saved conversation whose
            // assistant tool_calls lack their results is refused by providers.
            if (native) context.addToolResult(call.id, call.name, CANCELLED_RESULT);
            else textResults.push({ id: call.id, name: call.name, output: CANCELLED_RESULT });
          }
          continue;
        }

        const phaseName = batch.some((c) => c.name === 'spawn_subagent') ? 'subagent' : 'tool';
        this.emit('phase', { phase: phaseName, detail: batch.map((c) => c.name).join(', ') });

        // A repeat read of an unchanged file whose earlier result is still in
        // view costs the model nothing new; answer it with a pointer instead.
        const cachedReads = await Promise.all(batch.map((call) => this.cachedRead(call, reads, context)));
        const toRun = batch.filter((_, i) => !cachedReads[i]);
        const ran =
          toRun.length > 1
            ? await this.runParallelBatch(toRun, toolContext)
            : toRun.length === 1
              ? [await this.runSingleCall(toRun[0], toolContext)]
              : [];
        const results: ToolResult[] = [];
        for (let i = 0, r = 0; i < batch.length; i++) {
          if (cachedReads[i]) {
            this.emit('tool_call', { id: batch[i].id, name: batch[i].name, args: batch[i].arguments });
            results.push(cachedReads[i]!);
          } else {
            results.push(ran[r++]);
          }
        }

        for (let i = 0; i < batch.length; i++) {
          const call = batch[i];
          const result = results[i];
          let output = result.output || result.error || (result.success ? 'Success' : 'Failed');

          const signature = `${call.name}:${JSON.stringify(call.arguments)}`;
          const refused = result.error === DENIED_RESULT || (result.error ?? '').startsWith(BLOCKED_PREFIX);
          if (!result.success && !refused) {
            failureStreak = signature === lastFailure ? failureStreak + 1 : 1;
            lastFailure = signature;
            if (failureStreak >= REPEAT_FAILURE_LIMIT) output = `${output}\n\n[Harness note] ${REPEAT_NOTE}`;
          } else if (signature === lastFailure) {
            lastFailure = '';
            failureStreak = 0;
          }

          if (FILE_WRITERS.has(call.name) && result.success) {
            if (typeof call.arguments.path === 'string') changedFiles.add(call.arguments.path.replace(/\\/g, '/'));
            dirty = true;
            editedSinceCheckFailure = true;
            sinceWrite.clear();
          }

          if (call.name === 'run_command' && typeof call.arguments.command === 'string' && !refused) {
            const command = call.arguments.command;
            const isCheck = this.verify ? sameCommand(command, this.verify.command) || isVerifyCommand(command) : isVerifyCommand(command);
            if (isCheck && result.success && !(result.data as { background?: boolean } | undefined)?.background) {
              if (!this.verify || sameCommand(command, this.verify.command)) dirty = false;
              checkFailures = 0;
            } else if (isCheck && !result.success) {
              checkFailures = editedSinceCheckFailure || checkFailures === 0 ? checkFailures + 1 : checkFailures;
              editedSinceCheckFailure = false;
              if (checkFailures >= 2) output = `${output}\n\n[Harness note] ${HYPOTHESIS_NOTE}`;
            }
          }

          if (!REPEATABLE.has(call.name) && !cachedReads[i]) {
            const seen = (sinceWrite.get(signature) ?? 0) + 1;
            sinceWrite.set(signature, seen);
            if (seen >= NO_PROGRESS_STOP) {
              if (native) context.addToolResult(call.id, call.name, output);
              else textResults.push({ id: call.id, name: call.name, output });
              this.emit('tool_result', { id: call.id, name: call.name, result });
              // Answer every call the pause leaves unrun, in this batch and later ones.
              for (const rest of parsed.toolCalls.slice(parsed.toolCalls.indexOf(call) + 1)) {
                if (native) context.addToolResult(rest.id, rest.name, CANCELLED_RESULT);
                else textResults.push({ id: rest.id, name: rest.name, output: CANCELLED_RESULT });
              }
              context.addTextToolResults(textResults);
              return pause(
                iteration,
                `Paused: the agent made the same ${call.name} call ${seen} times without changing any file. Continue to let it try again, or give it a hint.`,
              );
            }
            if (seen >= NO_PROGRESS_WARN) output = `${output}\n\n[Harness note] ${NO_PROGRESS_NOTE}`;
          }

          if (INVALIDATES_READS.has(call.name) && result.success) reads.clear();
          if (native) context.addToolResult(call.id, call.name, output);
          else textResults.push({ id: call.id, name: call.name, output });
          if (call.name === 'read_file' && result.success && !cachedReads[i]) {
            await this.rememberRead(call, reads, native ? context.transcript().length - 1 : context.transcript().length, iteration);
          }
          this.emit('tool_result', { id: call.id, name: call.name, result });
        }
      }
      context.addTextToolResults(textResults);
    }

    if (signal?.aborted) return aborted(iteration);
    return pause(iteration, `Paused after ${this.maxIterations} steps. Continue to let the agent keep going.`);
  }

  private readKey(call: ParsedToolCall): string {
    const a = call.arguments;
    return `${String(a.path ?? '')}|${String(a.offset ?? 1)}|${String(a.limit ?? '')}`;
  }

  private async fileMtime(rel: unknown): Promise<number | undefined> {
    if (typeof rel !== 'string' || !this.workspaceDir) return undefined;
    try {
      return (await stat(resolveInWorkspace(this.workspaceDir, rel))).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private async rememberRead(
    call: ParsedToolCall,
    reads: Map<string, { mtimeMs: number; index: number; step: number }>,
    index: number,
    step: number,
  ): Promise<void> {
    const mtimeMs = await this.fileMtime(call.arguments.path);
    if (mtimeMs !== undefined) reads.set(this.readKey(call), { mtimeMs, index, step });
  }

  private async cachedRead(
    call: ParsedToolCall,
    reads: Map<string, { mtimeMs: number; index: number; step: number }>,
    context: ContextManager,
  ): Promise<ToolResult | undefined> {
    if (call.name !== 'read_file') return undefined;
    const seen = reads.get(this.readKey(call));
    if (!seen || !context.isResultVisible(seen.index)) return undefined;
    const mtimeMs = await this.fileMtime(call.arguments.path);
    if (mtimeMs === undefined || mtimeMs !== seen.mtimeMs) return undefined;
    return {
      success: true,
      output: `[${String(call.arguments.path)} is unchanged since you read it at step ${seen.step}; that result is still above in this conversation.]`,
    };
  }

  private partitionToolBatches(calls: ParsedToolCall[]): ParsedToolCall[][] {
    const batches: ParsedToolCall[][] = [];
    let readBatch: ParsedToolCall[] = [];
    const flushRead = () => {
      if (readBatch.length > 0) {
        batches.push(readBatch);
        readBatch = [];
      }
    };
    for (const call of calls) {
      if (PARALLEL_READ_TOOLS.has(call.name) && !this.requireApproval.has(call.name)) {
        readBatch.push(call);
      } else {
        flushRead();
        batches.push([call]);
      }
    }
    flushRead();
    return batches;
  }

  /** The guardrail refusal for `call`, or undefined when it may run. */
  private refuse(call: ParsedToolCall): ToolResult | undefined {
    const reason = this.checkCall?.(call);
    if (!reason) return undefined;
    this.runBlocked++;
    this.emit('guardrail', { id: call.id, name: call.name, reason });
    return { success: false, error: `${BLOCKED_PREFIX}${reason}. Do not try to get around this; continue without it, or tell the user what you need and why.` };
  }

  private async runSingleCall(call: ParsedToolCall, toolContext: ToolContext): Promise<ToolResult> {
    this.emit('tool_call', { id: call.id, name: call.name, args: call.arguments });
    const refusal = this.refuse(call);
    if (refusal) return refusal;
    if (await this.isApproved(call)) {
      return this.toolRegistry.execute(call.name, call.arguments, toolContext);
    }
    return { success: false, error: DENIED_RESULT };
  }

  private async runParallelBatch(calls: ParsedToolCall[], toolContext: ToolContext): Promise<ToolResult[]> {
    for (const call of calls) {
      this.emit('tool_call', { id: call.id, name: call.name, args: call.arguments });
    }
    return Promise.all(calls.map((call) => this.refuse(call) ?? this.toolRegistry.execute(call.name, call.arguments, toolContext)));
  }

  /** Tools outside `requireApproval` run without asking. A missing or throwing `approve` denies. */
  private async isApproved(call: ParsedToolCall): Promise<boolean> {
    const needed = this.needsApproval ? this.needsApproval(call) : this.requireApproval.has(call.name);
    if (!needed) return true;
    this.emit('approval_required', { id: call.id, name: call.name, args: call.arguments });
    if (!this.approve) return false;
    try {
      return (await this.approve(call)) === true;
    } catch {
      return false;
    }
  }

  private async sendChatCompletion(context: ContextManager, signal?: AbortSignal): Promise<Completion> {
    const tools = formatOpenAITools(this.toolRegistry.getAll());

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);

    try {
      const response = await this.fetchImpl(`${this.gatewayUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: context.getOpenAIMessages(),
          tools: tools.length > 0 ? tools : undefined,
          tool_choice: tools.length > 0 ? 'auto' : undefined,
          temperature: 0.2,
          max_tokens: this.maxTokens,
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Gateway returned HTTP ${response.status}: ${await response.text()}`);
      }

      const routedVia = response.headers.get('x-routed-via')?.trim() || '';
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType.includes('text/event-stream') && response.body) {
        return await this.readStreamingCompletion(response.body, routedVia, context);
      }

      const json = (await response.json()) as {
        model?: string;
        usage?: RawUsage;
        choices?: Array<{
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: OpenAIToolCall[];
          };
        }>;
      };
      const message = json.choices?.[0]?.message;
      if (!message) {
        throw new Error('Gateway response missing valid choices or message.');
      }
      const raw = message.content || '';
      const split = raw.includes('<think>') ? splitThinkTag(raw) : { content: raw, reasoning: '' };
      const explicitReasoning =
        typeof message.reasoning_content === 'string'
          ? message.reasoning_content
          : typeof message.reasoning === 'string'
            ? message.reasoning
            : '';
      const reasoning = [explicitReasoning, split.reasoning].filter(Boolean).join('\n').trim();
      const responseModel = typeof json.model === 'string' ? json.model.trim() : '';
      this.emitUsage(json.usage, context, split.content + JSON.stringify(message.tool_calls ?? ''));
      return {
        content: split.content,
        tool_calls: message.tool_calls,
        model: routedVia || responseModel || this.model,
        ...(reasoning ? { reasoning } : {}),
      };
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private emitUsage(raw: RawUsage | undefined, context: ContextManager, output: string): void {
    const prompt = raw?.prompt_tokens;
    const completion = raw?.completion_tokens;
    if (typeof prompt === 'number' && typeof completion === 'number') {
      const cached = raw?.prompt_tokens_details?.cached_tokens ?? raw?.cache_read_input_tokens;
      this.runPromptTokens += prompt;
      this.emit('usage', { prompt, completion, ...(typeof cached === 'number' ? { cached } : {}) });
    } else {
      const estimated = context.estimateViewTokens();
      this.runPromptTokens += estimated;
      this.emit('usage', { prompt: estimated, completion: estimateTokens(output), estimated: true });
    }
  }

  private async readStreamingCompletion(
    body: ReadableStream<Uint8Array>,
    routedVia: string,
    context: ContextManager,
  ): Promise<Completion> {
    let usage: RawUsage | undefined;
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    const thinkFilter = new ThinkTagStreamFilter();
    const toolCallsByIndex = new Map<number, OpenAIToolCall>();

    let buffer = '';
    let responseModel = '';
    let cleanContent = '';
    let explicitReasoning = '';
    let thinkReasoning = '';
    let receivedFrame = false;

    const processBlock = (block: string) => {
      const dataLines = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) return;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') return;

      let chunk: {
        model?: string;
        usage?: RawUsage | null;
        choices?: Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }

      receivedFrame = true;
      if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
      if (typeof chunk.model === 'string' && chunk.model.trim()) {
        responseModel = chunk.model.trim();
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;

      const rDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (rDelta) {
        explicitReasoning += rDelta;
        this.emit('reasoning_delta', { text: rDelta });
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const filtered = thinkFilter.push(delta.content);
        if (filtered.reasoning) {
          thinkReasoning += filtered.reasoning;
          this.emit('reasoning_delta', { text: filtered.reasoning });
        }
        if (filtered.content) {
          cleanContent += filtered.content;
          this.emit('message_delta', { text: filtered.content });
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const cur = toolCallsByIndex.get(idx) ?? {
            id: '',
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
          if (typeof tc.function?.name === 'string') cur.function.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') cur.function.arguments += tc.function.arguments;
          toolCallsByIndex.set(idx, cur);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          processBlock(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
          sep = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n');
      if (buffer.trim()) {
        for (const block of buffer.split('\n\n')) {
          if (block.trim()) processBlock(block);
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!receivedFrame) {
      throw new Error('Gateway response missing valid choices or message.');
    }

    const tail = thinkFilter.flush();
    if (tail.reasoning) {
      thinkReasoning += tail.reasoning;
      this.emit('reasoning_delta', { text: tail.reasoning });
    }
    if (tail.content) {
      cleanContent += tail.content;
      this.emit('message_delta', { text: tail.content });
    }

    const toolCalls = Array.from(toolCallsByIndex.entries())
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call);
    const reasoning = [explicitReasoning, thinkReasoning].filter(Boolean).join('\n').trim();
    this.emitUsage(usage, context, cleanContent + toolCalls.map((c) => c.function.arguments).join(''));
    return {
      content: cleanContent,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      model: routedVia || responseModel || this.model,
      ...(reasoning ? { reasoning } : {}),
    };
  }
}
