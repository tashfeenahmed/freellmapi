import { z } from 'zod';
import { hasProvider } from '../providers/index.js';
import type { Platform } from '@freellmapi/shared/types.js';
import { intelligenceComposite, tierValue } from './scoring.js';

export function meetsQualityFloor(model: PolicyModel, policy: QualityPolicy): boolean {
  return isCatalogFree(model) && tierValue(model.size_label) > 0
    && Number.isInteger(model.intelligence_rank) && model.intelligence_rank >= 1 && model.intelligence_rank <= 1000
    && intelligenceComposite(model.size_label, model.intelligence_rank)
      >= intelligenceComposite(policy.floor.sizeLabel, policy.floor.intelligenceRank);
}

export interface PolicyModel {
  id: number;
  platform: string;
  source: string;
  key_id: number | null;
  size_label: string;
  intelligence_rank: number;
}

// Discovered rows are not audited catalog rows; their cost is unknown. Custom
// endpoints and user-added built-in routes are never assumed free either.
export function isCatalogFree(model: PolicyModel): boolean {
  return model.source === 'catalog' && model.platform !== 'custom'
    && model.key_id === null && hasProvider(model.platform as Platform);
}

export const QUALITY_POLICY_KEY = 'routing_quality_policy';
export const qualityPolicySchema = z.object({
  floor: z.object({
    sizeLabel: z.enum(['Small', 'Medium', 'Large', 'Frontier']),
    intelligenceRank: z.number().int().min(1).max(1000),
  }).strict(),
  paidFallbackModelDbId: z.number().int().positive().safe(),
}).strict();
export type QualityPolicy = z.infer<typeof qualityPolicySchema>;

export class QualityPolicyConfigurationError extends Error {
  readonly status = 503;
  constructor() {
    super('Invalid saved quality policy; replace it or PUT {"qualityPolicy":null} to /api/fallback/quality-policy');
  }
}

export function parseQualityPolicy(raw: string | undefined): QualityPolicy | null {
  if (raw === undefined) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new QualityPolicyConfigurationError(); }
  const parsed = qualityPolicySchema.safeParse(value);
  if (!parsed.success) throw new QualityPolicyConfigurationError();
  return parsed.data;
}
