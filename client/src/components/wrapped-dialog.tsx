import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Download, ExternalLink, Minus, RotateCcw, Share2, Sparkles, X } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { copyText } from '@/lib/clipboard'
import { drawWrapped, type WrappedData } from '@/lib/wrapped-canvas'
import { Button, buttonVariants } from '@/components/ui/button'
import { Dialog, DialogClose, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n'

type WrappedRange = '30d' | '90d'
type WrappedTab = 'video' | 'card'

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

function canShareFiles(): boolean {
  if (typeof navigator === 'undefined') return false
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false
  if (typeof File === 'undefined') return false
  try {
    return navigator.canShare({
      files: [new File([''], 'wrapped.png', { type: 'image/png' })],
    })
  } catch {
    return false
  }
}

async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null)
      return
    }
    canvas.toBlob((blob) => resolve(blob), 'image/png')
  })
}

function formatDay(day: string, locale: string): string {
  try {
    return new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' })
  } catch {
    return day
  }
}

export function WrappedDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const [tab, setTab] = useState<WrappedTab>('video')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md" className="p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <DialogTitle className="flex items-center gap-2 min-w-0">
            <Sparkles className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{t('analytics.wrapped.title')}</span>
          </DialogTitle>
          <div className="flex items-center gap-2">
            <SegmentedControl
              value={tab}
              onValueChange={(v) => setTab(v as WrappedTab)}
              options={[
                { value: 'video', label: t('analytics.wrapped.tabVideo') },
                { value: 'card', label: t('analytics.wrapped.tabCard') },
              ]}
              ariaLabel={t('analytics.wrapped.title')}
            />
            <DialogClose
              aria-label={t('common.close')}
              className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            >
              <X className="size-4" />
            </DialogClose>
          </div>
        </div>
        {tab === 'video' ? <WrappedVideoPanel open={open} /> : <WrappedCardPanel open={open} />}
      </DialogPopup>
    </Dialog>
  )
}

// ---- 2026 video: consent -> queue -> link ---------------------------------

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

// ---- Quick card: drawn in the browser, nothing leaves the install ---------

function WrappedCardPanel({ open }: { open: boolean }) {
  const { t } = useI18n()
  const [range, setRange] = useState<WrappedRange>('90d')
  const [rendered, setRendered] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const shareSupported = canShareFiles()

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['analytics', 'wrapped', range],
    queryFn: () => apiFetch<WrappedData>(`/api/analytics/wrapped?range=${range}`),
    enabled: open,
  })

  const hasData = !!data && data.totalRequests > 0

  useEffect(() => {
    if (!open || !hasData || !data || !canvasRef.current) {
      setRendered(false)
      return
    }
    let cancelled = false
    setRendered(false)
    drawWrapped(canvasRef.current, data)
      .then(() => {
        if (!cancelled) setRendered(true)
      })
      .catch(() => {
        if (!cancelled) setRendered(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, hasData, data])

  const handleDownload = async () => {
    const canvas = canvasRef.current
    if (!canvas || !rendered) return
    const blob = await canvasToPngBlob(canvas)
    const url = blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/png')
    const link = document.createElement('a')
    link.href = url
    link.download = `freellmapi-wrapped-${range}.png`
    link.click()
    if (blob) {
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }

  const handleShare = async () => {
    const canvas = canvasRef.current
    if (!canvas || !rendered || !shareSupported) return
    const blob = await canvasToPngBlob(canvas)
    if (!blob) return
    const file = new File([blob], `freellmapi-wrapped-${range}.png`, { type: 'image/png' })
    try {
      await navigator.share({
        title: t('analytics.wrapped.title'),
        files: [file],
      })
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return
      throw err
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{t('analytics.wrapped.cardNote')}</p>
        <SegmentedControl
          value={range}
          onValueChange={(v) => setRange(v as WrappedRange)}
          options={[
            { value: '30d', label: t('analytics.range30d') },
            { value: '90d', label: t('analytics.range90d') },
          ]}
          ariaLabel={t('analytics.wrapped.tabCard')}
        />
      </div>
      {isLoading ? (
        <Skeleton className="aspect-[9/16] w-full max-w-[320px] sm:max-w-[360px] mx-auto rounded-2xl" />
      ) : isError ? (
        <div className="flex flex-col items-center justify-center text-center gap-3 py-12 px-4 rounded-2xl bg-muted/50">
          <p className="text-sm text-muted-foreground">{t('analytics.wrapped.error')}</p>
          <Button variant="outline" size="sm" onClick={() => refetch()}>
            <RotateCcw className="size-3.5" />
            {t('analytics.wrapped.retry')}
          </Button>
        </div>
      ) : !hasData ? (
        <div className="flex flex-col items-center justify-center text-center gap-1.5 py-12 px-4 rounded-2xl bg-muted/50">
          <p className="text-sm font-medium">{t('analytics.wrapped.emptyTitle')}</p>
          <p className="text-xs text-muted-foreground max-w-xs">{t('analytics.wrapped.emptyDescription')}</p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="relative w-full max-w-[320px] sm:max-w-[360px] mx-auto">
            <canvas
              ref={canvasRef}
              className="w-full aspect-[9/16] rounded-2xl bg-black shadow-lg block"
            />
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" onClick={handleDownload} disabled={!rendered}>
              <Download className="size-3.5" />
              {t('analytics.wrapped.download')}
            </Button>
            {shareSupported && (
              <Button variant="outline" size="sm" onClick={handleShare} disabled={!rendered}>
                <Share2 className="size-3.5" />
                {t('analytics.wrapped.share')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
