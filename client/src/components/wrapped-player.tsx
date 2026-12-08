import { useEffect, useRef, useState } from 'react'
import { useI18n } from '@/i18n'
import {
  ensureYouTubeIframeApi,
  pickRandomPlaylistIndex,
  WRAPPED_PLAYLIST_ID,
  type YouTubePlayerInstance,
} from '@/lib/wrapped-music'

function CdDiscIcon({ spinning }: { spinning: boolean }) {
  return (
    <span
      className={`relative inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-white/25 bg-gradient-to-tr from-zinc-900 via-zinc-700 to-zinc-800 shadow-inner ${
        spinning ? 'wrapped-disc-spinning' : ''
      }`}
      aria-hidden="true"
    >
      <span className="size-1.5 rounded-full border border-white/40 bg-background" />
    </span>
  )
}

export function WrappedPlayer({ active }: { active: boolean }) {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const playerRef = useRef<YouTubePlayerInstance | null>(null)
  const titleWrapRef = useRef<HTMLDivElement | null>(null)
  const titleTextRef = useRef<HTMLSpanElement | null>(null)
  const userPausedRef = useRef(false)

  const [isPlaying, setIsPlaying] = useState(false)
  const [songTitle, setSongTitle] = useState('Wrapped Radio')
  const [overflows, setOverflows] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const wrap = titleWrapRef.current
    const text = titleTextRef.current
    if (!wrap || !text) {
      setOverflows(false)
      return
    }
    setOverflows(text.scrollWidth > wrap.clientWidth)
  }, [songTitle, active])

  // Stop audio when the application/tab is not on display (visibilitychange / pagehide).
  useEffect(() => {
    if (!active) return
    const stopForHidden = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        userPausedRef.current = true
        setIsPlaying(false)
        try {
          playerRef.current?.stopVideo?.()
        } catch {
          // Ignore errors if player is not ready.
        }
      }
    }
    const stopOnPageHide = () => {
      userPausedRef.current = true
      setIsPlaying(false)
      try {
        playerRef.current?.stopVideo?.()
      } catch {
        // Ignore errors if player is not ready.
      }
    }
    document.addEventListener('visibilitychange', stopForHidden)
    window.addEventListener('pagehide', stopOnPageHide)
    return () => {
      document.removeEventListener('visibilitychange', stopForHidden)
      window.removeEventListener('pagehide', stopOnPageHide)
    }
  }, [active])

  useEffect(() => {
    if (!active || playerRef.current) return

    let cancelled = false

    ensureYouTubeIframeApi()
      .then((YT) => {
        if (cancelled || !containerRef.current || playerRef.current) return
        const mountEl = document.createElement('div')
        containerRef.current.replaceChildren(mountEl)

        playerRef.current = new YT.Player(mountEl, {
          playerVars: {
            listType: 'playlist',
            list: WRAPPED_PLAYLIST_ID,
            controls: 0,
            playsinline: 1,
            rel: 0,
          },
          events: {
            onReady: (event) => {
              if (cancelled) return
              if (typeof document !== 'undefined' && document.hidden) return
              const target = event.target
              const list = target.getPlaylist?.()
              if (list && list.length > 0 && target.playVideoAt) {
                const startIndex = pickRandomPlaylistIndex(list.length)
                target.playVideoAt(startIndex)
              } else {
                target.playVideo()
              }
            },
            onStateChange: (event) => {
              if (cancelled) return
              const state = event.data
              const PLAYING = YT.PlayerState?.PLAYING ?? 1
              const PAUSED = YT.PlayerState?.PAUSED ?? 2
              const ENDED = YT.PlayerState?.ENDED ?? 0

              if (state === PLAYING) {
                userPausedRef.current = false
                setIsPlaying(true)
                const title = event.target.getVideoData?.()?.title?.trim()
                if (title) setSongTitle(title)
              } else if (state === PAUSED) {
                userPausedRef.current = true
                setIsPlaying(false)
              } else if (state === ENDED) {
                setIsPlaying(false)
                if (!userPausedRef.current && !(typeof document !== 'undefined' && document.hidden)) {
                  const list = event.target.getPlaylist?.()
                  const current = event.target.getPlaylistIndex?.()
                  if (list && list.length > 0 && event.target.playVideoAt) {
                    event.target.playVideoAt(pickRandomPlaylistIndex(list.length, current))
                  } else {
                    event.target.seekTo?.(0, true)
                    event.target.playVideo()
                  }
                }
              }
            },
            onError: () => {
              if (!cancelled) {
                setIsPlaying(false)
                setFailed(true)
              }
            },
          },
        })
      })
      .catch(() => {
        if (!cancelled) {
          setIsPlaying(false)
          setFailed(true)
        }
      })

    return () => {
      cancelled = true
    }
  }, [active])

  // Stop and destroy when the Wrapped card closes or unmounts.
  useEffect(() => {
    return () => {
      if (playerRef.current) {
        try {
          playerRef.current.stopVideo?.()
          playerRef.current.destroy?.()
        } catch {
          // Ignore teardown errors on unmount.
        }
        playerRef.current = null
      }
    }
  }, [])

  if (!active || failed) {
    return null
  }

  const togglePlay = () => {
    const player = playerRef.current
    if (!player) return
    if (isPlaying) {
      userPausedRef.current = true
      player.pauseVideo?.()
    } else {
      userPausedRef.current = false
      player.playVideo()
    }
  }

  return (
    <div className="pointer-events-auto absolute top-2.5 right-2.5 z-10">
      {/* Visually hidden audio-only YouTube player container (no video shown) */}
      <div ref={containerRef} className="sr-only" aria-hidden="true" />

      <div
        role="region"
        aria-label={t('analytics.wrapped.title')}
        className="flex w-[136px] sm:w-[152px] items-center gap-1.5 rounded-full border border-white/15 bg-zinc-950/90 px-1.5 py-1 text-zinc-50 shadow-lg backdrop-blur-md transition-all"
      >
        <button
          type="button"
          onClick={togglePlay}
          aria-label={isPlaying ? `Pause ${songTitle}` : `Play ${songTitle}`}
          className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CdDiscIcon spinning={isPlaying} />
        </button>

        <div
          ref={titleWrapRef}
          className="min-w-0 flex-1 overflow-hidden whitespace-nowrap text-[10px] font-medium leading-none"
        >
          {overflows ? (
            <div className="wrapped-marquee-track">
              <span ref={titleTextRef}>{songTitle}</span>
              <span aria-hidden="true">{songTitle}</span>
            </div>
          ) : (
            <span ref={titleTextRef} className="block truncate">
              {songTitle}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
