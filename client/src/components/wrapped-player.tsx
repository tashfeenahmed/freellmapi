import { useEffect, useRef, useState } from 'react'
import { Volume2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import {
  AUTOPLAY_CHECK_MS,
  ensureYouTubeIframeApi,
  type YouTubePlayerInstance,
} from '@/lib/wrapped-music'

export function WrappedPlayer({
  videoId,
  songTitle,
  cardRendered,
}: {
  videoId: string
  songTitle?: string
  cardRendered: boolean
}) {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const playerRef = useRef<YouTubePlayerInstance | null>(null)
  const sessionVideoIdRef = useRef<string | null>(null)
  const startedRef = useRef(false)
  const playingRef = useRef(false)
  const userPausedRef = useRef(false)
  const failedRef = useRef(false)
  const autoplayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [playerReady, setPlayerReady] = useState(false)
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)
  const [failed, setFailed] = useState(false)

  const clearAutoplayTimer = () => {
    if (autoplayTimerRef.current !== null) {
      clearTimeout(autoplayTimerRef.current)
      autoplayTimerRef.current = null
    }
  }

  // Create at most one player per mounted session; ignore subsequent videoId changes
  // (e.g. date range toggle) so playback never restarts or duplicates.
  useEffect(() => {
    if (playerRef.current || sessionVideoIdRef.current) return

    let cancelled = false
    const activeVideoId = videoId
    sessionVideoIdRef.current = activeVideoId

    ensureYouTubeIframeApi()
      .then((YT) => {
        if (cancelled || !containerRef.current || playerRef.current) return
        const mountEl = document.createElement('div')
        containerRef.current.replaceChildren(mountEl)

        playerRef.current = new YT.Player(mountEl, {
          videoId: activeVideoId,
          playerVars: {
            controls: 1,
            playsinline: 1,
            rel: 0,
            loop: 1,
            playlist: activeVideoId,
          },
          events: {
            onReady: () => {
              if (!cancelled) setPlayerReady(true)
            },
            onStateChange: (event) => {
              if (cancelled) return
              const state = event.data
              const PLAYING = YT.PlayerState?.PLAYING ?? 1
              const PAUSED = YT.PlayerState?.PAUSED ?? 2
              const ENDED = YT.PlayerState?.ENDED ?? 0

              if (state === PLAYING) {
                playingRef.current = true
                userPausedRef.current = false
                clearAutoplayTimer()
                setAutoplayBlocked(false)
              } else if (state === PAUSED) {
                playingRef.current = false
                userPausedRef.current = true
                clearAutoplayTimer()
              } else if (state === ENDED) {
                playingRef.current = false
                if (!userPausedRef.current) {
                  playerRef.current?.seekTo?.(0, true)
                  playerRef.current?.playVideo()
                }
              }
            },
            onError: () => {
              if (cancelled) return
              failedRef.current = true
              clearAutoplayTimer()
              setAutoplayBlocked(false)
              setFailed(true)
            },
          },
        })
      })
      .catch(() => {
        if (cancelled) return
        failedRef.current = true
        setAutoplayBlocked(false)
        setFailed(true)
      })

    return () => {
      cancelled = true
    }
  }, [videoId])

  // Stop and destroy when the dialog closes or the user leaves the page.
  useEffect(() => {
    return () => {
      clearAutoplayTimer()
      if (playerRef.current) {
        try {
          playerRef.current.stopVideo?.()
          playerRef.current.destroy?.()
        } catch {
          // Ignore teardown errors on unmount.
        }
        playerRef.current = null
      }
      sessionVideoIdRef.current = null
    }
  }, [])

  // Start playback once BOTH the card has rendered AND the YouTube player is ready.
  useEffect(() => {
    if (!playerReady || !cardRendered || failed || startedRef.current || userPausedRef.current) {
      return
    }
    startedRef.current = true
    let threw = false
    try {
      playerRef.current?.playVideo()
    } catch {
      threw = true
    }

    clearAutoplayTimer()
    autoplayTimerRef.current = setTimeout(
      () => {
        if (!playingRef.current && !userPausedRef.current && !failedRef.current) {
          setAutoplayBlocked(true)
        }
      },
      threw ? 0 : AUTOPLAY_CHECK_MS,
    )
  }, [playerReady, cardRendered, failed])

  if (failed) {
    return null
  }

  return (
    <div className="space-y-2">
      {autoplayBlocked && (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => playerRef.current?.playVideo()}
          >
            <Volume2 className="size-3.5" />
            {t('analytics.wrapped.tapToPlay')}
          </Button>
        </div>
      )}
      <div
        ref={containerRef}
        aria-label={songTitle ?? t('analytics.wrapped.title')}
        className="w-full max-w-[320px] sm:max-w-[360px] h-[180px] rounded-xl overflow-hidden border bg-black mx-auto [&>iframe]:w-full [&>iframe]:h-full"
      />
    </div>
  )
}
