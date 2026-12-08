import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, ExternalLink, Minus, RotateCcw, Sparkles, X } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { Button, buttonVariants } from '@/components/ui/button'
import { Dialog, DialogClose, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n'

interface VideoLink {
  id: string
  shareUrl: string
  ownerUrl: string
  expiresAt: string | null
  createdAt: string
}

interface VideoPayload {
  period: { from: string; to: string }
  totals: { requests: number; inputTokens: number; outputTokens: number }
  [key: string]: unknown
}

interface VideoPreview {
  year: number
  payload: VideoPayload | null
  video: VideoLink | null
}

interface VideoStatus {
  video: VideoLink | null
  status?: 'queued' | 'rendering' | 'ready' | 'failed' | 'gone' | 'unknown'
  position?: number | null
  etaSeconds?: number | null
}

function formatDay(day: string, locale: string): string {
  try {
    return new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' })
  } catch {
    return day
  }
}

// The Analytics page button: dark green with a lime spark and a NEW badge.
export function WrappedButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-xl pl-2.5 pr-2 text-sm font-medium text-white shadow-[0_4px_14px_-6px_rgba(31,122,58,0.7)] transition-[filter] hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring bg-[radial-gradient(120%_160%_at_0%_100%,#1f7a3a_0%,#0c1710_60%,#060a07_100%)]"
    >
      <Sparkles className="size-4 text-[#d4ff3a]" />
      <span>{t('analytics.wrapped.button')}</span>
      <span className="ml-0.5 rounded-full bg-[#d4ff3a] px-1.5 py-px font-mono text-[10px] font-semibold tracking-wide text-[#0c1710]">
        {t('analytics.wrapped.new')}
      </span>
    </button>
  )
}

export function WrappedDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md" className="p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <DialogTitle className="flex items-center gap-2 min-w-0">
            <Sparkles className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{t('analytics.wrapped.title')}</span>
          </DialogTitle>
          <div className="flex items-center gap-2">
            <DialogClose
              aria-label={t('common.close')}
              className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            >
              <X className="size-4" />
            </DialogClose>
          </div>
        </div>
        <WrappedVideoPanel open={open} />
      </DialogPopup>
    </Dialog>
  )
}

// 2026 video: consent -> queue -> link.

function WrappedVideoPanel({ open }: { open: boolean }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const [showData, setShowData] = useState(false)
  const [copied, setCopied] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)

  const preview = useQuery({
    queryKey: ['analytics', 'wrapped', 'video', 'preview', locale],
    queryFn: () => apiFetch<VideoPreview>(`/api/analytics/wrapped/video/preview?locale=${encodeURIComponent(locale)}`),
    enabled: open,
  })
  const hasVideo = !!preview.data?.video

  const status = useQuery({
    queryKey: ['analytics', 'wrapped', 'video', 'status'],
    queryFn: () => apiFetch<VideoStatus>('/api/analytics/wrapped/video/status'),
    enabled: open && hasVideo,
    refetchInterval: (q) => {
      const s = q.state.data?.status
      return s === 'queued' || s === 'rendering' ? 15_000 : false
    },
  })

  const send = useMutation({
    mutationFn: () => apiFetch<VideoStatus>('/api/analytics/wrapped/video', {
      method: 'POST',
      body: JSON.stringify({ locale }),
    }),
    onSuccess: (data) => {
      setSendError(null)
      queryClient.setQueryData(['analytics', 'wrapped', 'video', 'status'], data)
      queryClient.invalidateQueries({ queryKey: ['analytics', 'wrapped', 'video', 'preview'] })
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : ''
      setSendError(/429|rate_limited/.test(msg) ? t('analytics.wrapped.video.errorLimit')
        : /503|busy/.test(msg) ? t('analytics.wrapped.video.errorBusy')
        : t('analytics.wrapped.video.errorSend'))
    },
  })

  const copyLink = async (url: string) => {
    if (await copyText(url)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }
  }

  if (preview.isLoading) {
    return <Skeleton className="h-[420px] w-full rounded-2xl" />
  }
  if (preview.isError) {
    return (
      <div className="flex flex-col items-center justify-center text-center gap-3 py-12 px-4 rounded-2xl bg-muted/50">
        <p className="text-sm text-muted-foreground">{t('analytics.wrapped.error')}</p>
        <Button variant="outline" size="sm" onClick={() => preview.refetch()}>
          <RotateCcw className="size-3.5" />
          {t('analytics.wrapped.retry')}
        </Button>
      </div>
    )
  }

  const video = status.data?.video ?? preview.data?.video ?? null
  const state = status.data?.status
  const payload = preview.data?.payload ?? null

  // A video was made from this install and still exists: show its link.
  if (video && state !== 'gone') {
    const minutes = Math.max(1, Math.round((status.data?.etaSeconds ?? 600) / 60))
    const line = state === 'ready' ? t('analytics.wrapped.video.ready')
      : state === 'rendering' ? t('analytics.wrapped.video.rendering', { minutes })
      : state === 'failed' ? t('analytics.wrapped.video.failed')
      : state === 'queued' ? t('analytics.wrapped.video.queued', { position: status.data?.position ?? 1, minutes })
      : t('analytics.wrapped.video.checking')
    return (
      <div className="space-y-4">
        <div className="rounded-2xl bg-muted/50 p-4 space-y-1.5">
          <p className="text-sm font-medium">{state === 'ready' ? t('analytics.wrapped.video.readyTitle') : t('analytics.wrapped.video.queueTitle')}</p>
          <p className="text-xs text-muted-foreground">{line}</p>
        </div>
        <div className="rounded-xl bg-muted/50 px-3 py-2 flex items-center gap-2">
          <span className="text-xs font-mono truncate flex-1" title={video.shareUrl}>{video.shareUrl}</span>
          <Button variant="ghost" size="sm" onClick={() => copyLink(video.shareUrl)} aria-label={t('analytics.wrapped.video.copy')}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {video.expiresAt
            ? t('analytics.wrapped.video.shareNote', { date: new Date(video.expiresAt).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }) })
            : t('analytics.wrapped.video.shareNoteNoDate')}
        </p>
        <div className="flex flex-wrap gap-2">
          <a href={video.ownerUrl} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: 'sm' })}>
            <ExternalLink className="size-3.5" />
            {t('analytics.wrapped.video.open')}
          </a>
          {state === 'failed' && (
            <Button variant="outline" size="sm" onClick={() => send.mutate()} disabled={send.isPending}>
              <RotateCcw className="size-3.5" />
              {t('analytics.wrapped.video.again')}
            </Button>
          )}
        </div>
        {sendError && <p className="text-xs text-destructive">{sendError}</p>}
      </div>
    )
  }

  if (!payload) {
    return (
      <div className="flex flex-col items-center justify-center text-center gap-1.5 py-12 px-4 rounded-2xl bg-muted/50">
        <p className="text-sm font-medium">{t('analytics.wrapped.emptyTitle')}</p>
        <p className="text-xs text-muted-foreground max-w-xs">{t('analytics.wrapped.video.empty')}</p>
      </div>
    )
  }

  const included = ['sendTotals', 'sendDaily', 'sendTop', 'sendTried']
  const excluded = ['notPrompts', 'notEndpoints']

  return (
    <div className="space-y-4">
      <div className="flex gap-4">
        <video
          src="/wrapped-sample.mp4"
          poster="/wrapped-sample.jpg"
          muted
          autoPlay
          loop
          playsInline
          aria-label={t('analytics.wrapped.video.sampleLabel')}
          className="w-[108px] shrink-0 aspect-[9/16] rounded-xl bg-black object-cover"
        />
        <div className="min-w-0 space-y-2">
          <p className="text-sm font-medium">{t('analytics.wrapped.video.heading', { year: preview.data?.year ?? 2026 })}</p>
          <p className="text-xs text-muted-foreground leading-relaxed">{t('analytics.wrapped.video.intro')}</p>
        </div>
      </div>
      <div className="rounded-2xl bg-muted/50 p-3.5 space-y-1.5">
        {included.map(k => (
          <p key={k} className="flex items-center gap-2 text-xs">
            <Check className="size-3.5 text-primary shrink-0" />
            {t(`analytics.wrapped.video.${k}`)}
          </p>
        ))}
        {excluded.map(k => (
          <p key={k} className="flex items-center gap-2 text-xs text-muted-foreground">
            <Minus className="size-3.5 shrink-0" />
            {t(`analytics.wrapped.video.${k}`)}
          </p>
        ))}
        <button
          type="button"
          className="text-xs underline underline-offset-2 text-muted-foreground hover:text-foreground pt-1"
          onClick={() => setShowData(v => !v)}
        >
          {showData ? t('analytics.wrapped.video.hideData') : t('analytics.wrapped.video.showData')}
        </button>
        {showData && (
          <pre className="mt-1 max-h-48 overflow-auto rounded-lg bg-background p-2 text-[10.5px] leading-snug font-mono">
            {JSON.stringify(payload, null, 2)}
          </pre>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {t('analytics.wrapped.video.period', {
          from: formatDay(payload.period.from, locale),
          to: formatDay(payload.period.to, locale),
          requests: payload.totals.requests.toLocaleString(locale),
        })}
      </p>
      <Button className="w-full" onClick={() => send.mutate()} disabled={send.isPending}>
        <Sparkles className="size-3.5" />
        {send.isPending ? t('analytics.wrapped.video.sending') : t('analytics.wrapped.video.make')}
      </Button>
      {sendError && <p className="text-xs text-destructive">{sendError}</p>}
    </div>
  )
}
