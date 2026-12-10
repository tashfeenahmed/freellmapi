// Bounded, read-only subagent tool so an agent session can fan out parallel
// exploration or code-review checks across the same worktree using the router.

import { AgentLoop } from './loop.js';
import { createDefaultTools } from './tools.js';
import type { ToolContext, ToolDefinition } from './types.js';

export type SubagentRole = 'explore' | 'review';

const ROLE_PROMPTS: Record<SubagentRole, string> = {
  explore: [
    'You are a read-only codebase explorer subagent.',
    'Search files, read relevant code blocks, and return a concise, factual report with exact file paths, symbol names, and line-level findings.',
    'Do not suggest edits outside what was asked; report only what you observed.',
  ].join(' '),
  review: [
    'You are a read-only code review subagent.',
    'Inspect the relevant files in the workspace and report concrete bugs, edge cases, security issues, or missing tests with exact file paths.',
  ].join(' '),
};

const READ_ONLY_SUBAGENT_TOOLS = new Set(['read_file', 'glob_search', 'grep_search', 'list_directory']);

export interface SubagentToolConfig {
  gatewayUrl: string;
  apiKey: string;
  defaultModel: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Returns the `spawn_subagent` tool wired to the session's gateway and model.
 * Subagents only receive read-only tools and cannot spawn further subagents.
 */
export function createSubagentTool(cfg: SubagentToolConfig): ToolDefinition {
  return {
    name: 'spawn_subagent',
    description:
      'Delegate a focused, read-only exploration or code review task to an isolated subagent context in the same workspace. Multiple spawn_subagent calls in one turn run in parallel.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Clear, self-contained instructions describing what to find or review.',
        },
        role: {
          type: 'string',
          enum: ['explore', 'review'],
          description: 'Specialization for the subagent (default: explore).',
        },
        model: {
          type: 'string',
          description: 'Optional model or auto:<chain> override; defaults to the session model.',
        },
      },
      required: ['task'],
    },
    async execute(args: { task?: unknown; role?: unknown; model?: unknown }, context: ToolContext) {
      if (!context.workspaceDir) {
        return { success: false, error: 'spawn_subagent requires a repository workspace.' };
      }
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) {
        return { success: false, error: 'task must be a non-empty string.' };
      }
      const role: SubagentRole = args.role === 'review' ? 'review' : 'explore';
      const modelOverride = typeof args.model === 'string' ? args.model.trim() : '';
      const targetModel = modelOverride || cfg.defaultModel;

      const tools = createDefaultTools().filter((tool) => READ_ONLY_SUBAGENT_TOOLS.has(tool.name));
      const sub = new AgentLoop({
        gatewayUrl: cfg.gatewayUrl,
        apiKey: cfg.apiKey,
        model: targetModel,
        workspaceDir: context.workspaceDir,
        systemPrompt: ROLE_PROMPTS[role],
        maxIterations: 8,
        maxTokens: cfg.maxTokens ?? 4096,
        timeoutMs: cfg.timeoutMs,
        requireApproval: new Set(),
        tools,
        fetchImpl: cfg.fetchImpl,
      });

      let servedModel = targetModel;
      sub.on('message', (m) => {
        if (m.model) servedModel = m.model;
      });

      const result = await sub.run(task, [], context.signal);
      if (!result.ok) {
        return {
          success: false,
          error: result.error || 'Subagent did not complete.',
          data: { role, iterations: result.iterations, model: servedModel },
        };
      }
      return {
        success: true,
        output: `[${role} via ${servedModel}]\n${result.output ?? '(Completed)'}`,
        data: { role, iterations: result.iterations, model: servedModel },
      };
    },
  };
}
