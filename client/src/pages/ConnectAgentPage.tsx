import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Bot, CircleCheck, CircleX } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Skeleton } from '@/components/ui/skeleton'
import { usePremium } from '@/hooks/use-premium'
import { useI18n } from '@/i18n'

interface LinkView {
  code: string
  client: string
  status: 'pending' | 'approved' | 'denied'
}

// `/connect?request=<id>`: the setup MCP (`npx freellmapi mcp`) opens this page
// so the user can hand it the unified key without pasting it into a chat. The
// user compares the code with the one their agent shows, then approves.
export default function ConnectAgentPage() {
  const { t } = useI18n()
  const [searchParams] = useSearchParams()
  const id = searchParams.get('request') ?? ''
  const [answer, setAnswer] = useState<'approved' | 'denied' | null>(null)

  const { data, isPending, isError } = useQuery<LinkView>({
    queryKey: ['agent-link', id],
    queryFn: () => apiFetch(`/api/agent-link/${encodeURIComponent(id)}`),
    enabled: id !== '',
    retry: false,
  })

  const decide = useMutation({
    mutationFn: (approve: boolean) => apiFetch<{ status: 'approved' | 'denied' }>(
      `/api/agent-link/${encodeURIComponent(id)}/${approve ? 'approve' : 'deny'}`,
      { method: 'POST' },
    ),
    onSuccess: result => setAnswer(result.status),
  })

  const done = answer ?? (data && data.status !== 'pending' ? data.status : null)
  const expired = !done && (id === '' || isError)

  return (
    <div className="flex justify-center py-12">
      <div className="w-full max-w-md rounded-3xl bg-card p-8 text-center" aria-live="polite">
        {done || expired ? (
          <>
            {done === 'approved'
              ? <CircleCheck className="mx-auto size-8 text-emerald-600 dark:text-emerald-400" />
              : <CircleX className="mx-auto size-8 text-muted-foreground" />}
            <h1 className="mt-4 text-base font-medium">
              {done === 'approved' ? t('agentLink.approved') : done === 'denied' ? t('agentLink.denied') : t('agentLink.expired')}
            </h1>
            {done === 'approved' && (
              <>
                <Link to="/keys" className={buttonVariants({ variant: 'outline', size: 'sm', className: 'mt-6' })}>
                  {t('keys.pageTitle')}
                </Link>
                <PremiumNote />
              </>
            )}
          </>
        ) : isPending || !data ? (
          <Skeleton className="mx-auto h-48 w-full" />
        ) : (
          <>
            <Bot className="mx-auto size-8 text-muted-foreground" />
            <h1 className="mt-4 text-lg font-semibold">{t('agentLink.title')}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t('agentLink.body', { client: data.client })}</p>
            <p className="mt-6 text-sm">{t('agentLink.code')}</p>
            <p className="mt-2 font-mono text-3xl font-semibold tracking-widest" dir="ltr" data-testid="link-code">{data.code}</p>
            <p className="mt-6 text-xs text-muted-foreground">{t('agentLink.access')}</p>
            <div className="mt-6 flex justify-center gap-2">
              <Button variant="ghost" onClick={() => decide.mutate(false)} disabled={decide.isPending}>{t('agentLink.deny')}</Button>
              <Button onClick={() => decide.mutate(true)} disabled={decide.isPending}>{t('agentLink.approve')}</Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// One quiet line once the agent is connected. Only shown when the router is
// known not to have Premium, so it never appears while that is still loading.
function PremiumNote() {
  const { t } = useI18n()
  const { data } = usePremium()
  if (!data || data.hasKey) return null
  return (
    <p className="mt-8 text-xs text-muted-foreground">
      {t('premium.upsellDescription')}
      <a
        href={`${data.siteUrl}/pricing?utm_source=dashboard&utm_medium=connect_agent&utm_campaign=premium`}
        target="_blank"
        rel="noopener noreferrer"
        className="mx-auto mt-2 block w-fit font-medium text-foreground underline underline-offset-4"
      >
        {t('premium.goPremium')}
      </a>
    </p>
  )
}
