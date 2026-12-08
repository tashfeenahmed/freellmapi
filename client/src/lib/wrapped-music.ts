import type { WrappedData } from './wrapped-canvas';

export interface WrappedSong {
  id: string;
  title: string;
  artist: string;
}

export const WRAPPED_SONGS: readonly WrappedSong[] = [
  { id: 'jfKfPfyJRdk', title: 'lofi hip hop radio', artist: 'Lofi Girl' },
  { id: '5qap5aO4i9A', title: 'lofi hip hop beats', artist: 'ChilledCow' },
  { id: 'DWcJFNfaw9c', title: 'chillhop beats', artist: 'Chillhop Music' },
  { id: 'lTRiuFIWV54', title: '1 A.M Study Session', artist: 'Lofi Girl' },
  { id: 'rUxyKA_-grg', title: 'lofi sleep/chill', artist: 'Lofi Girl' },
  { id: '4xDzrJKXOOY', title: 'synthwave radio', artist: 'Lofi Girl' },
  { id: 'kgx4WGK0oNU', title: 'jazzy lofi beats', artist: 'Lofi Girl' },
  { id: '7NOSDKb0HlU', title: 'chill lofi study', artist: 'Lofi Girl' },
  { id: 'n61ULEU7CO0', title: 'Best of Lofi', artist: 'Lofi Girl' },
  { id: 'HuFYqnbVbzY', title: 'jazz lofi radio', artist: 'Lofi Girl' },
  { id: 'TURbeWK2wwg', title: '4 A.M Study Session', artist: 'Lofi Girl' },
  { id: 'MCkTebktHVc', title: 'Lofi Beats to Relax', artist: 'Lofi Girl' },
  { id: '4oStw0r33so', title: 'Medieval Lofi', artist: 'Lofi Girl' },
  { id: 'bM7SZ5SBzyY', title: 'Fade', artist: 'Alan Walker (NCS)' },
  { id: 'K4DyBUG242c', title: 'On & On', artist: 'Cartoon (NCS)' },
  { id: '3nQNiWdeH2Q', title: 'Heroes Tonight', artist: 'Janji (NCS)' },
  { id: 'TW9d8vYrVFQ', title: 'Invincible', artist: 'DEAF KEV (NCS)' },
  { id: 'J2X5mJ3HDYE', title: 'Sky High', artist: 'Elektronomia (NCS)' },
  { id: 'S19UcWdOA-I', title: 'Symbolism', artist: 'Electro-Light (NCS)' },
  { id: 'AOeY-nDp7hI', title: 'Blank', artist: 'Disfigure (NCS)' },
  { id: 'p7ZsBPK656s', title: 'Mortals', artist: 'Warriyo (NCS)' },
  { id: '5yx6BWlEVcY', title: 'Chillhop Radio', artist: 'Chillhop Music' },
  { id: '21qNxnCS8WU', title: 'Ambient Study', artist: 'Chillhop Music' },
  { id: 'f02mOEt11OQ', title: 'Code-fi / Lofi', artist: 'AMP' },
];

function fnv1aHash(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 4294967296;
}

/**
 * Deterministically assign a Wrapped song using many small fractional
 * signals (token ratios, request shares, average tokens per request,
 * provider/model diversity, and name hashes) so even low-usage users
 * receive a wide variety of songs across WRAPPED_SONGS.
 */
export function assignWrappedSong(data: WrappedData): WrappedSong {
  const totalRequests = Math.max(0, data.totalRequests);
  const totalTokens = Math.max(0, data.tokens.total);

  const outputRatio = totalTokens > 0 ? data.tokens.output / totalTokens : 0;
  const inputRatio = totalTokens > 0 ? data.tokens.input / totalTokens : 0;
  const modelShare =
    totalRequests > 0 && data.topModels[0]
      ? data.topModels[0].requests / totalRequests
      : 0;
  const providerShare =
    totalRequests > 0 && data.topProviders[0]
      ? data.topProviders[0].requests / totalRequests
      : 0;
  const avgTokensFraction =
    totalRequests > 0 ? ((totalTokens / totalRequests) % 1000) / 1000 : 0;
  const diversityFraction =
    ((data.topModels.length * 7 +
      data.topProviders.length * 13 +
      (totalRequests % 17)) %
      29) /
    29;
  const nameHashFraction = fnv1aHash(
    `${data.genre.title}|${data.topModels[0]?.name ?? ''}|${data.topProviders[0]?.name ?? ''}`,
  );

  const score =
    outputRatio * 0.19 +
    inputRatio * 0.13 +
    modelShare * 0.17 +
    providerShare * 0.11 +
    avgTokensFraction * 0.23 +
    diversityFraction * 0.09 +
    nameHashFraction * 0.08;

  const frac = score - Math.floor(score);
  const index = Math.floor(frac * WRAPPED_SONGS.length) % WRAPPED_SONGS.length;
  return WRAPPED_SONGS[index]!;
}

export interface YouTubePlayerInstance {
  playVideo: () => void;
  stopVideo?: () => void;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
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
      videoId: string;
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
export const AUTOPLAY_CHECK_MS = 1200;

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
