import { useSyncExternalStore } from 'react';

export const WRAPPED_PLAYLIST_ID = 'PLIHuW1KWrO70';
export const WRAPPED_PLAYLIST_URL =
  'https://youtube.com/playlist?list=PLIHuW1KWrO70&si=yrdi8P03Td7wQO57';
export const WRAPPED_COLLABORATOR_URL =
  'https://www.youtube.com/playlist?list=PLIHuW1KWrO70&jct=oaWPpWC5jRAnXJRUJVTtYQ';

export interface YouTubePlayerInstance {
  playVideo: () => void;
  pauseVideo?: () => void;
  stopVideo?: () => void;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  playVideoAt?: (index: number) => void;
  getPlaylist?: () => string[] | null;
  getPlaylistIndex?: () => number;
  getVideoData?: () => { title?: string; video_id?: string } | undefined;
  destroy?: () => void;
}

export interface YouTubePlayerEvent {
  data: number;
  target: YouTubePlayerInstance;
}

export interface YouTubeNamespace {
  Player: new (
    element: HTMLElement | string,
    options: {
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (event: { target: YouTubePlayerInstance }) => void;
        onStateChange?: (event: YouTubePlayerEvent) => void;
        onError?: () => void;
      };
    },
  ) => YouTubePlayerInstance;
  PlayerState?: {
    ENDED?: number;
    PLAYING?: number;
    PAUSED?: number;
  };
}

declare global {
  interface Window {
    YT?: YouTubeNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YT_SCRIPT_SRC = 'https://www.youtube.com/iframe_api';

let ytApiPromise: Promise<YouTubeNamespace> | null = null;

/**
 * Load the YouTube IFrame API script once and resolve when window.YT.Player is ready.
 */
export function ensureYouTubeIframeApi(): Promise<YouTubeNamespace> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('YouTube IFrame API requires a browser environment'));
  }
  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) {
    return ytApiPromise;
  }

  ytApiPromise = new Promise<YouTubeNamespace>((resolve, reject) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevReady?.();
      if (window.YT?.Player) {
        resolve(window.YT);
      } else {
        ytApiPromise = null;
        reject(new Error('YouTube IFrame API failed to initialize'));
      }
    };

    const existing = document.querySelector(`script[src="${YT_SCRIPT_SRC}"]`);
    if (!existing) {
      const script = document.createElement('script');
      script.src = YT_SCRIPT_SRC;
      script.async = true;
      script.onerror = () => {
        ytApiPromise = null;
        reject(new Error('Failed to load YouTube IFrame API'));
      };
      document.head.appendChild(script);
    }
  });

  return ytApiPromise;
}

/**
 * Randomly pick a playlist index, avoiding currentIndex when there are 2+ tracks.
 */
export function pickRandomPlaylistIndex(
  length: number,
  currentIndex?: number,
  rng: () => number = Math.random,
): number {
  if (length <= 1) return 0;
  const candidate = Math.min(length - 1, Math.max(0, Math.floor(rng() * length)));
  if (currentIndex !== undefined && candidate === currentIndex) {
    return (candidate + 1) % length;
  }
  return candidate;
}

// App-level store so Wrapped music continues playing while users interact
// with other pages after opening Wrapped.
let wrappedMusicActive = false;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function activateWrappedMusic(): void {
  if (wrappedMusicActive) return;
  wrappedMusicActive = true;
  notify();
}

export function deactivateWrappedMusic(): void {
  if (!wrappedMusicActive) return;
  wrappedMusicActive = false;
  notify();
}

export function useWrappedMusicActive(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => wrappedMusicActive,
    () => false,
  );
}
