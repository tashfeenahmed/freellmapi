import type { ChatCompletionChunk, ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { proxyFetch } from '../lib/proxy.js';
import { BaseProvider, parseRetryAfterMs } from './base.js';

export const GRADIUM_BASE = 'https://api.gradium.ai/api';

export class GradiumError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) { super(message); }
}

// The free account can report an empty plan name. Require its exact monthly
// allocation and reject extra balances rather than assume a paid plan is free.
export async function checkGradiumCredits(key: string, required: number) {
  const res = await proxyFetch(GRADIUM_BASE + '/usages/credits', {
    headers: { 'x-api-key': key }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  }, 'gradium', 'unknown', 10_000);
  if (!res.ok) {
    await res.body?.cancel();
    throw new GradiumError('Gradium credit check failed', res.status, parseRetryAfterMs(res.headers.get('retry-after')));
  }
  const plan = await res.json().catch(() => null) as {
    plan_name?: string; allocated_credits?: number; remaining_credits?: number; billing_period?: string;
  } | null;
  if (plan?.allocated_credits !== 20_000 || typeof plan.plan_name !== 'string'
      || !['', 'free'].includes(plan.plan_name.trim().toLowerCase()) || !plan.billing_period) {
    throw new GradiumError('Gradium requires a verified free monthly allowance', 403);
  }
  const remaining = plan.remaining_credits;
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining > plan.allocated_credits || remaining < 0) {
    throw new GradiumError('Unrecognized Gradium credit balance', 502);
  }
  if (remaining < required) throw new GradiumError('Insufficient free Gradium credits', 429);
}

export class GradiumProvider extends BaseProvider {
  readonly platform = 'gradium' as const;
  readonly name = 'Gradium';
  readonly supportsChat = false;

  async validateKey(key: string) {
    if (!key) return false;
    try {
      await checkGradiumCredits(key, 0);
      return true;
    } catch (error) {
      if (error instanceof GradiumError && [401, 403].includes(error.status)) return false;
      throw error;
    }
  }

  async chatCompletion(): Promise<ChatCompletionResponse> {
    throw Object.assign(new Error('Gradium supports speech and transcription only'), { status: 400 });
  }

  // eslint-disable-next-line require-yield
  async *streamChatCompletion(): AsyncGenerator<ChatCompletionChunk> {
    throw Object.assign(new Error('Gradium supports speech and transcription only'), { status: 400 });
  }
}
