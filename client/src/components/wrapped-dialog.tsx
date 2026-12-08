import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download, RotateCcw, Share2, Sparkles, X } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { drawWrapped, type WrappedData } from '@/lib/wrapped-canvas'
import { assignWrappedSong, ensureYouTubeIframeApi } from '@/lib/wrapped-music'
import { WrappedPlayer } from '@/components/wrapped-player'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n'

type WrappedRange = '30d' | '90d'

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

export function WrappedDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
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
  const assignedSong = hasData && data ? assignWrappedSong(data) : null

  // Load the YouTube IFrame API as early as possible when the user opens Wrapped.
  useEffect(() => {
    if (!open) return
    ensureYouTubeIframeApi().catch(() => undefined)
  }, [open])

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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-md" className="p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <DialogTitle className="flex items-center gap-2 min-w-0">
            <Sparkles className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{t('analytics.wrapped.title')}</span>
          </DialogTitle>
          <div className="flex items-center gap-2">
            <SegmentedControl
              value={range}
              onValueChange={(v) => setRange(v as WrappedRange)}
              options={[
                { value: '30d', label: t('analytics.range30d') },
                { value: '90d', label: t('analytics.range90d') },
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

        {isLoading ? (
          <Skeleton className="aspect-[9/16] w-full max-w-[320px] sm:max-w-[360px] mx-auto rounded-2xl" />
        ) : isError ? (
          <div className="flex flex-col items-center justify-center text-center gap-3 py-12 px-4 rounded-2xl border border-dashed">
            <p className="text-sm text-muted-foreground">{t('analytics.wrapped.error')}</p>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              <RotateCcw className="size-3.5" />
              {t('analytics.wrapped.retry')}
            </Button>
          </div>
        ) : !hasData ? (
          <div className="flex flex-col items-center justify-center text-center gap-1.5 py-12 px-4 rounded-2xl border border-dashed">
            <p className="text-sm font-medium">{t('analytics.wrapped.emptyTitle')}</p>
            <p className="text-xs text-muted-foreground max-w-xs">{t('analytics.wrapped.emptyDescription')}</p>
          </div>
        ) : (
          <div className="space-y-4">
            <canvas
              ref={canvasRef}
              className="w-full max-w-[320px] sm:max-w-[360px] aspect-[9/16] rounded-2xl border bg-black shadow-lg mx-auto block"
            />
            {open && assignedSong && (
              <WrappedPlayer
                videoId={assignedSong.id}
                songTitle={`${assignedSong.title} — ${assignedSong.artist}`}
                cardRendered={rendered}
              />
            )}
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
      </DialogPopup>
    </Dialog>
  )
}
