import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'

interface ClientAnalytics {
  clientAgent: string
  requests: number
  lastSeenAt: string | null
}

const analyticsIds: Record<string, string> = {
  claude: 'claude-code',
  codex: 'codex',
  cline: 'cline',
  continue: 'continue',
  aider: 'aider',
  opencode: 'opencode',
  goose: 'goose',
  qwen: 'qwen-code',
  roo: 'roo',
  kilo: 'kilo-code',
  crush: 'crush',
  dsh: 'deepseek-harness',
  mimo: 'mimo-code',
  atomcode: 'atomcode',
  openclaw: 'openclaw',
  hermes: 'hermes-agent',
  pi: 'pi',
  reasonix: 'reasonix',
  zcode: 'zcode',
  zero: 'zero',
  dyad: 'dyad',
  cursor: 'cursor',
}

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export function useRecentAgents() {
  const { data } = useQuery<{ rows: ClientAnalytics[]; cutoff: number }>({
    queryKey: ['analytics', 'by-client', '30d'],
    // "Seen recently" means traffic within the last 7 days, not merely any row
    // in the fetched 30-day window. The cutoff is stamped when the answer
    // arrives rather than during render: a render-time Date.now() makes the
    // output depend on when React happens to paint, and Date.now is not a pure
    // input the way the data is.
    queryFn: async () => {
      const rows = await apiFetch('/api/analytics/by-client?range=30d') as ClientAnalytics[]
      return { rows, cutoff: Date.now() - RECENT_WINDOW_MS }
    },
  })
  const seen = useMemo(() => {
    const cutoff = data?.cutoff ?? 0
    return new Map((data?.rows ?? [])
      .filter(row => row.lastSeenAt && Date.parse(row.lastSeenAt) >= cutoff)
      .map(row => [row.clientAgent, row]))
  }, [data])
  return (id: string) => seen.get(analyticsIds[id] ?? id)
}
