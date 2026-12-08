export const WRAPPED_WIDTH = 1080;
export const WRAPPED_HEIGHT = 1920;
export const DEFAULT_WRAPPED_FOOTER = 'freellmapi.co/wrapped';
export const DEFAULT_WRAPPED_LOGO_URL = '/favicon.svg';

const FONT_SANS = "'Geist Variable', system-ui, -apple-system, sans-serif";
const FONT_MONO = "'Geist Mono Variable', ui-monospace, SFMono-Regular, monospace";
const GRAIN_SEED = 0x5f3759df;

export interface WrappedRankedItem {
  name: string;
  requests: number;
  tokens: number;
}

export interface WrappedData {
  range: '30d' | '90d';
  since: string;
  until: string;
  topModels: WrappedRankedItem[];
  topProviders: WrappedRankedItem[];
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  genre: {
    title: string;
    reason: string;
  };
  totalRequests: number;
}

export interface DrawWrappedOptions {
  footer?: string;
  logoUrl?: string;
}

/** Deterministic PRNG (Mulberry32) so background grain never uses Math.random(). */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Format large counts as compact strings (e.g. 1250000 -> "1.3M", 1200000 -> "1.2M"). */
export function formatCompactNumber(value: number): string {
  const n = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (n < 1000) return String(Math.round(n));
  const units: Array<[number, string]> = [
    [1_000_000_000_000, 'T'],
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'K'],
  ];
  for (const [threshold, suffix] of units) {
    if (n >= threshold) {
      const scaled = n / threshold;
      const formatted = scaled >= 100
        ? String(Math.round(scaled))
        : scaled.toFixed(1).replace(/\.0$/, '');
      return `${formatted}${suffix}`;
    }
  }
  return String(Math.round(n));
}

/** Format ISO-8601 UTC bounds into a readable date range label. */
export function formatWrappedDateRange(sinceIso: string, untilIso: string): string {
  const since = new Date(sinceIso);
  const until = new Date(untilIso);
  if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) {
    return `${sinceIso} – ${untilIso}`;
  }
  const sameYear = since.getUTCFullYear() === until.getUTCFullYear();
  const fmtMonthDay = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const fmtFull = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const left = sameYear ? fmtMonthDay.format(since) : fmtFull.format(since);
  const right = fmtFull.format(until);
  return left === right ? right : `${left} – ${right}`;
}

/** Truncate text with an ellipsis so its measured width fits within maxWidth. */
export function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (maxWidth <= 0 || !text) return '';
  const measured = ctx.measureText(text).width;
  if (measured <= maxWidth) return text;

  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = text.slice(0, mid) + ellipsis;
    if (ctx.measureText(candidate).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? text.slice(0, lo) + ellipsis : ellipsis;
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i++) {
    const next = `${current} ${words[i]}`;
    if (ctx.measureText(next).width <= maxWidth) {
      current = next;
    } else {
      lines.push(truncateText(ctx, current, maxWidth));
      current = words[i]!;
      if (lines.length === maxLines - 1) {
        current = [current, ...words.slice(i + 1)].join(' ');
        break;
      }
    }
  }
  lines.push(truncateText(ctx, current, maxWidth));
  return lines.slice(0, maxLines);
}

async function loadImage(url: string): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined') return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = async () => {
      try {
        if (typeof img.decode === 'function') await img.decode();
      } catch {
        // Ignore decode errors once onload has fired.
      }
      resolve(img);
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawHolographicBackground(ctx: CanvasRenderingContext2D): void {
  // Deep dark obsidian base
  const base = ctx.createLinearGradient(0, 0, WRAPPED_WIDTH, WRAPPED_HEIGHT);
  base.addColorStop(0, '#06070a');
  base.addColorStop(0.5, '#09090b');
  base.addColorStop(1, '#07080d');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, WRAPPED_WIDTH, WRAPPED_HEIGHT);

  // Flowing green, blue, and red holographic bands
  const bands: Array<{
    yStart: number;
    yCtrl1: number;
    yCtrl2: number;
    yEnd: number;
    thickness: number;
    stops: [string, string, string];
  }> = [
    {
      yStart: 240,
      yCtrl1: 480,
      yCtrl2: 80,
      yEnd: 380,
      thickness: 340,
      stops: ['rgba(16, 185, 129, 0)', 'rgba(16, 185, 129, 0.34)', 'rgba(52, 211, 153, 0)'],
    },
    {
      yStart: 640,
      yCtrl1: 360,
      yCtrl2: 920,
      yEnd: 620,
      thickness: 380,
      stops: ['rgba(59, 130, 246, 0)', 'rgba(59, 130, 246, 0.36)', 'rgba(56, 189, 248, 0)'],
    },
    {
      yStart: 1220,
      yCtrl1: 1480,
      yCtrl2: 980,
      yEnd: 1340,
      thickness: 360,
      stops: ['rgba(239, 68, 68, 0)', 'rgba(239, 68, 68, 0.30)', 'rgba(244, 63, 94, 0)'],
    },
    {
      yStart: 1580,
      yCtrl1: 1380,
      yCtrl2: 1780,
      yEnd: 1540,
      thickness: 300,
      stops: ['rgba(16, 185, 129, 0)', 'rgba(37, 99, 235, 0.24)', 'rgba(239, 68, 68, 0)'],
    },
  ];

  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  for (const band of bands) {
    const grad = ctx.createLinearGradient(0, band.yStart - band.thickness / 2, WRAPPED_WIDTH, band.yEnd + band.thickness / 2);
    grad.addColorStop(0, band.stops[0]);
    grad.addColorStop(0.5, band.stops[1]);
    grad.addColorStop(1, band.stops[2]);

    ctx.strokeStyle = grad;
    ctx.lineWidth = band.thickness;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-120, band.yStart);
    ctx.bezierCurveTo(360, band.yCtrl1, 720, band.yCtrl2, WRAPPED_WIDTH + 120, band.yEnd);
    ctx.stroke();
  }
  ctx.restore();

  // Deterministic light grain overlay
  const rng = createSeededRng(GRAIN_SEED);
  const grainCount = 4500;
  ctx.save();
  for (let i = 0; i < grainCount; i++) {
    const x = Math.floor(rng() * WRAPPED_WIDTH);
    const y = Math.floor(rng() * WRAPPED_HEIGHT);
    const alpha = 0.02 + rng() * 0.04;
    ctx.fillStyle = rng() > 0.5 ? `rgba(255,255,255,${alpha.toFixed(3)})` : `rgba(0,0,0,${alpha.toFixed(3)})`;
    ctx.fillRect(x, y, 2, 2);
  }
  ctx.restore();
}

function drawVectorMark(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
): void {
  const scale = size / 64;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  drawRoundedRectPath(ctx, 0, 0, 64, 64, 14);
  ctx.fillStyle = '#09090b';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(32, 32, 9.5, 0, Math.PI * 2);
  ctx.fillStyle = '#fafafa';
  ctx.fill();

  ctx.save();
  ctx.translate(32, 32);
  ctx.rotate((-60 * Math.PI) / 180);
  ctx.beginPath();
  ctx.arc(0, 0, 18, 0, Math.PI * 2 * (86 / 113));
  ctx.strokeStyle = 'rgba(250, 250, 250, 0.4)';
  ctx.lineWidth = 3.5;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.restore();

  ctx.restore();
}

function drawCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius = 28,
): void {
  ctx.save();
  drawRoundedRectPath(ctx, x, y, w, h, radius);
  ctx.fillStyle = 'rgba(12, 12, 16, 0.72)';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.stroke();
  ctx.restore();
}

function drawRankedColumn(
  ctx: CanvasRenderingContext2D,
  title: string,
  items: WrappedRankedItem[],
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  drawCard(ctx, x, y, w, h);

  ctx.save();
  ctx.fillStyle = 'rgba(250, 250, 250, 0.6)';
  ctx.font = `600 22px ${FONT_MONO}`;
  ctx.textBaseline = 'top';
  ctx.fillText(title.toUpperCase(), x + 32, y + 32);

  if (items.length === 0) {
    ctx.fillStyle = 'rgba(250, 250, 250, 0.45)';
    ctx.font = `400 26px ${FONT_SANS}`;
    ctx.fillText('No activity yet', x + 32, y + 96);
    ctx.restore();
    return;
  }

  const rowStart = y + 92;
  const rowStep = 94;
  items.slice(0, 5).forEach((item, idx) => {
    const rowY = rowStart + idx * rowStep;

    ctx.fillStyle = 'rgba(250, 250, 250, 0.42)';
    ctx.font = `600 24px ${FONT_MONO}`;
    ctx.fillText(`${idx + 1}`, x + 32, rowY);

    ctx.fillStyle = '#fafafa';
    ctx.font = `600 28px ${FONT_SANS}`;
    const name = truncateText(ctx, item.name, w - 104);
    ctx.fillText(name, x + 68, rowY - 2);

    ctx.fillStyle = 'rgba(250, 250, 250, 0.58)';
    ctx.font = `400 22px ${FONT_MONO}`;
    const meta = `${formatCompactNumber(item.requests)} req · ${formatCompactNumber(item.tokens)} tok`;
    ctx.fillText(truncateText(ctx, meta, w - 104), x + 68, rowY + 36);
  });
  ctx.restore();
}

/**
 * Render the 1080x1920 FreeLLMAPI Wrapped summary card onto a canvas.
 * Waits for document fonts and the FreeLLMAPI SVG mark before drawing.
 */
export async function drawWrapped(
  canvas: HTMLCanvasElement,
  data: WrappedData,
  options?: DrawWrappedOptions,
): Promise<void> {
  canvas.width = WRAPPED_WIDTH;
  canvas.height = WRAPPED_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not acquire 2D canvas context');
  }

  const logoUrl = options?.logoUrl ?? DEFAULT_WRAPPED_LOGO_URL;
  const footer = options?.footer ?? DEFAULT_WRAPPED_FOOTER;

  const fontsReady = typeof document !== 'undefined' && document.fonts?.ready
    ? document.fonts.ready.catch(() => undefined)
    : Promise.resolve();
  const [, logoImg] = await Promise.all([fontsReady, loadImage(logoUrl)]);

  drawHolographicBackground(ctx);

  const padX = 72;
  const contentW = WRAPPED_WIDTH - padX * 2;

  // Header
  ctx.save();
  ctx.textBaseline = 'top';
  ctx.fillStyle = 'rgba(250, 250, 250, 0.65)';
  ctx.font = `600 24px ${FONT_MONO}`;
  ctx.fillText(`FREELMAPI WRAPPED · ${data.range.toUpperCase()}`, padX, 84);

  ctx.fillStyle = '#fafafa';
  ctx.font = `700 44px ${FONT_SANS}`;
  const dateLabel = formatWrappedDateRange(data.since, data.until);
  ctx.fillText(truncateText(ctx, dateLabel, contentW), padX, 126);
  ctx.restore();

  // Centre square: FreeLLMAPI mark from favicon.svg + total requests
  const squareSize = 312;
  const squareX = (WRAPPED_WIDTH - squareSize) / 2;
  const squareY = 236;
  drawCard(ctx, squareX, squareY, squareSize, squareSize, 48);

  const markSize = 156;
  const markX = squareX + (squareSize - markSize) / 2;
  const markY = squareY + 42;
  if (logoImg) {
    ctx.drawImage(logoImg, markX, markY, markSize, markSize);
  } else {
    drawVectorMark(ctx, markX, markY, markSize);
  }

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#fafafa';
  ctx.font = `700 32px ${FONT_MONO}`;
  ctx.fillText(`${formatCompactNumber(data.totalRequests)} REQ`, WRAPPED_WIDTH / 2, squareY + 224);
  ctx.restore();

  // Two columns: Top Models & Top Providers
  const colGap = 28;
  const colW = (contentW - colGap) / 2;
  const colY = 608;
  const colH = 590;
  drawRankedColumn(ctx, 'Top Models', data.topModels, padX, colY, colW, colH);
  drawRankedColumn(ctx, 'Top Providers', data.topProviders, padX + colW + colGap, colY, colW, colH);

  // Below: Token Burn & Top Genre
  const bottomY = colY + colH + 32;
  const burnH = 240;
  drawCard(ctx, padX, bottomY, contentW, burnH);
  ctx.save();
  ctx.textBaseline = 'top';
  ctx.fillStyle = 'rgba(250, 250, 250, 0.6)';
  ctx.font = `600 22px ${FONT_MONO}`;
  ctx.fillText('TOKEN BURN', padX + 36, bottomY + 32);

  ctx.fillStyle = '#fafafa';
  ctx.font = `700 76px ${FONT_MONO}`;
  ctx.fillText(formatCompactNumber(data.tokens.total), padX + 36, bottomY + 76);

  ctx.fillStyle = 'rgba(250, 250, 250, 0.65)';
  ctx.font = `500 26px ${FONT_MONO}`;
  const ioLine = `${formatCompactNumber(data.tokens.input)} input / ${formatCompactNumber(data.tokens.output)} output`;
  ctx.fillText(truncateText(ctx, ioLine, contentW - 72), padX + 36, bottomY + 172);
  ctx.restore();

  const genreY = bottomY + burnH + 28;
  const genreH = 264;
  drawCard(ctx, padX, genreY, contentW, genreH);
  ctx.save();
  ctx.textBaseline = 'top';
  ctx.fillStyle = 'rgba(250, 250, 250, 0.6)';
  ctx.font = `600 22px ${FONT_MONO}`;
  ctx.fillText('TOP GENRE', padX + 36, genreY + 32);

  ctx.fillStyle = '#fafafa';
  ctx.font = `700 50px ${FONT_SANS}`;
  ctx.fillText(truncateText(ctx, data.genre.title, contentW - 72), padX + 36, genreY + 76);

  ctx.fillStyle = 'rgba(250, 250, 250, 0.78)';
  ctx.font = `400 28px ${FONT_SANS}`;
  const reasonLines = wrapLines(ctx, data.genre.reason, contentW - 72, 2);
  reasonLines.forEach((line, idx) => {
    ctx.fillText(line, padX + 36, genreY + 150 + idx * 38);
  });
  ctx.restore();

  // Footer
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = 'rgba(250, 250, 250, 0.55)';
  ctx.font = `500 24px ${FONT_MONO}`;
  ctx.fillText(footer, WRAPPED_WIDTH / 2, WRAPPED_HEIGHT - 64);
  ctx.restore();
}
