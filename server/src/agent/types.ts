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
}

export interface ContextConfig {
  maxTokens?: number;
  maxOutputChars?: number;
  slidingWindowSize?: number;
  preserveSystemPrompt?: boolean;
}

export interface ContextStats {
  messageCount: number;
  estimatedTokens: number;
  truncatedMessageCount: number;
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
}

export interface AgentRunResult {
  ok: boolean;
  output?: string;
  error?: string;
  iterations: number;
  /** The conversation after this run (history, prompt and every turn), without the system prompt. */
  messages: AgentMessage[];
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
  model?: string;
  reasoning?: string;
}

export interface AgentPhaseEvent {
  phase: string;
  detail?: string;
}

export interface AgentDeltaEvent {
  text: string;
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
  error: [Error];
}
