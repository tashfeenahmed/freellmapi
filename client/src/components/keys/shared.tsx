import type { ProviderQuotaState } from '../../../../shared/types'
import { ExternalLink } from 'lucide-react'
import { useI18n } from '@/i18n'

// Small "Get API key" external link shown next to a provider (#137).
export function GetKeyLink({ url }: { url: string }) {
  const { t } = useI18n()
  if (!url) return null
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
    >
      {t('keys.getApiKey')}
      <ExternalLink className="size-3" />
    </a>
  )
}

export function SpecialistKeyHelp({ platform }: { platform: string }) {
  if (platform === 'apiverve') return <p className="text-xs text-muted-foreground">
    Paste your apv_ API key. The Free plan shares 200 credits/month across APIs. Embeddings accept up to four texts per request. Sentiment is explicit only.
  </p>
  if (platform === 'cloudinary') return <p className="text-xs text-muted-foreground">
    Enable the free Image Generation add-on, then paste cloudinary://API_KEY:API_SECRET@CLOUD_NAME. Use a free environment without paid overages. 50 credits/month shared across image models.
  </p>
  if (platform === 'replicavox') return <p className="text-xs text-muted-foreground">
    Use only your own Free key for personal, non-commercial speech. Select replicavox-signature-v1 explicitly on localhost with your unified key. No shared access or automatic fallback.
  </p>;
  if (platform === 'nyckel') return <p className="text-xs text-muted-foreground">
    Copy Text Sentiment Analyzer into your account, then paste clientId:clientSecret:functionId. Use an account without paid overages. 100 free calls/month shared. Only explicit sentiment requests are sent.
  </p>
  return null
}

export interface HealthPlatform {
  platform: string
  totalKeys: number
  healthyKeys: number
  rateLimitedKeys: number
  invalidKeys: number
  errorKeys: number
  unknownKeys: number
}

export interface HealthData {
  platforms: HealthPlatform[]
  keys: { id: number; platform: string; status: string; lastCheckedAt: string | null; lastHealthyAt?: string | null; lastHealthError: string | null }[]
  quotaStates: ProviderQuotaState[]
}
