// Shared types for the agent loop, its tool-call parser and its tools.

export interface ToolPropertySchema {
  type: string;
  description?: string;
  enum?: string[];
  items?: ToolPropertySchema;
  properties?: Record<string, ToolPropertySchema>;
  required?: string[];
  default?: unknown;
}

export interface ToolParameterSchema {
  type: 'object';
  properties: Record<string, ToolPropertySchema>;
  required?: string[];
}

/** What the loop hands every tool call. */
export interface ToolContext {
  workspaceDir: string;
  /** Identifies the session, for tools that keep per-session state (background jobs). */
  sessionId?: string;
  /** Fires when the run is cancelled; long-running tools stop early on it. */
  signal?: AbortSignal;
}

export interface ToolResult<T = unknown> {
  success: boolean;
  output?: string;
  data?: T;
  error?: string;
}

export interface ToolDefinition<TArgs = any, TResult = any> {
  name: string;
  description: string;
  parameters: ToolParameterSchema;
  execute: (args: TArgs, context: ToolContext) => Promise<ToolResult<TResult>> | ToolResult<TResult>;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  raw?: string;
}

export interface OpenAIFunctionDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: ToolParameterSchema;
  };
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface AgentMessage {
  role: Role;
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
  model?: string;
  reasoning?: string;
  timestamp?: number;
  /** How long the model took to produce this assistant message, in ms. Never sent to the model. */
  ms?: number;
  /** Set on the last message of a turn: what the turn did. Never sent to the model. */
  summary?: TurnSummary;
  /** Images pasted with a user prompt, as data URLs. Sent to the model as image parts. */
  images?: string[];
  /** The commit recording the files just before this user prompt, for rewinding them. Never sent to the model. */
  checkpoint?: string;
}

/** What one turn did, shown as a card under the agent's final answer. */
export interface TurnSummary {
  durationMs: number;
  steps: number;
  promptTokens: number;
  completionTokens: number;
  /** Files the file tools wrote this turn, relative to the worktree. */
  files: string[];
  /** The harness's own check when the agent finished, if one ran. */
  verify?: { command: string; ok: boolean };
  /** Calls a guardrail refused this turn. */
  blocked: number;
  /** Protected files a command changed anyway (the file tools cannot). */
  protectedTouched?: string[];
  /** How the turn ended. */
  outcome: 'done' | 'paused' | 'error' | 'cancelled';
}

export interface ContextConfig {
  /** Tokens the model view may use (the model's window minus output and a margin). */
  budgetTokens?: number;
  maxOutputChars?: number;
  /** Fraction of the budget at which old tool output is cleared. */
  clearAt?: number;
  /** Fraction of the budget at which older turns are summarized. */
  compactAt?: number;
  /** Assistant turns whose tool output is never cleared. */
  keepRecentTurns?: number;
  /** Assistant turns kept verbatim after a compaction. */
  keepTurnsOnCompact?: number;
}

export interface ContextStats {
  messageCount: number;
  estimatedTokens: number;
  truncatedMessageCount: number;
  budgetTokens: number;
  contextStart: number;
}

export type TodoStatus = 'pending' | 'in_progress' | 'done';

export interface TodoItem {
  id: string;
  text: string;
  status: TodoStatus;
}

export interface TokenUsage {
  prompt: number;
  completion: number;
  cached?: number;
  /** True when the provider reported nothing and the numbers are estimates. */
  estimated?: boolean;
}

export interface AgentLoopOptions {
  /** OpenAI-compatible base URL, e.g. `http://127.0.0.1:3001/v1`. */
  gatewayUrl: string;
  apiKey: string;
  model: string;
  /** Directory the tools operate in; passed to every tool call. */
  workspaceDir: string;
  systemPrompt?: string;
  maxIterations?: number;
  maxTokens?: number;
  /** Per-request timeout for the gateway call. */
  timeoutMs?: number;
  /** Asked before running any tool whose name is in `requireApproval`. A missing callback denies. */
  approve?: (call: ParsedToolCall) => Promise<boolean>;
  requireApproval: Set<string>;
  tools?: ToolDefinition[];
  fetchImpl?: typeof fetch;
  /** Token budget for the model view; see ContextConfig.budgetTokens. */
  contextBudget?: number;
  /** Where the model view of `history` starts, and the summary of what came before. */
  contextStart?: number;
  digest?: string;
  /** The current plan, kept verbatim in every summary. */
  getTodos?: () => TodoItem[];
  /** Compact automatically when the view passes the threshold (default true). */
  autoCompact?: boolean;
  /** Passed to tools in their context. */
  sessionId?: string;
  /** Decides per call whether to ask; overrides `requireApproval` when given. */
  needsApproval?: (call: ParsedToolCall) => boolean;
  /** Guardrail check before any call runs: a reason refuses the call, null lets it through. */
  checkCall?: (call: ParsedToolCall) => string | null;
  /** Prompt tokens this run may use before it pauses; 0 or undefined means no limit. */
  maxTurnTokens?: number;
  /** The check run when the agent finishes after changing files (checked finish). */
  verify?: VerifyHook;
  /** Failed checks the agent gets to fix before the run ends anyway (default 2). */
  maxVerifyRounds?: number;
}

export interface VerifyHook {
  command: string;
  run: (signal?: AbortSignal) => Promise<{ ok: boolean; output: string; skipped?: boolean }>;
}

export interface AgentRunResult {
  ok: boolean;
  output?: string;
  error?: string;
  iterations: number;
  /** The conversation after this run (history, prompt and every turn), without the system prompt. */
  messages: AgentMessage[];
  /** True when the run stopped at the step limit and can be continued. */
  paused?: boolean;
  /** Files the file tools wrote during the run. */
  changedFiles?: string[];
  /** Result of the checked finish, when it ran. */
  verify?: { command: string; ok: boolean };
  /** Calls a guardrail refused. */
  blocked?: number;
  contextStart: number;
  digest: string;
  /** Lowered budget when the provider refused a request as too long. */
  learnedBudget?: number;
}

export interface AgentToolCallEvent {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type AgentApprovalEvent = AgentToolCallEvent;

export interface AgentToolResultEvent {
  id: string;
  name: string;
  result: ToolResult;
}

export interface AgentMessageEvent {
  role: Role;
  content: string;
  images?: string[];
  ms?: number;
  model?: string;
  reasoning?: string;
}

export interface AgentVerifyEvent {
  command: string;
  status: 'running' | 'passed' | 'failed';
  output?: string;
}

export interface AgentGuardrailEvent {
  id: string;
  name: string;
  reason: string;
}

export interface AgentPhaseEvent {
  phase: string;
  detail?: string;
}

export interface AgentDeltaEvent {
  text: string;
}

export interface AgentCompactionEvent {
  digest: string;
  contextStart: number;
  beforeTokens: number;
  afterTokens: number;
  auto: boolean;
}

export interface AgentContextEvent {
  tokens: number;
  budget: number;
}

export interface AgentFinishEvent {
  result: string;
  iterations: number;
}

export interface AgentLoopEvents {
  tool_call: [AgentToolCallEvent];
  tool_result: [AgentToolResultEvent];
  message: [AgentMessageEvent];
  phase: [AgentPhaseEvent];
  reasoning_delta: [AgentDeltaEvent];
  message_delta: [AgentDeltaEvent];
  approval_required: [AgentApprovalEvent];
  finish: [AgentFinishEvent];
  compaction: [AgentCompactionEvent];
  usage: [TokenUsage];
  verify: [AgentVerifyEvent];
  guardrail: [AgentGuardrailEvent];
  context: [AgentContextEvent];
  error: [Error];
}
