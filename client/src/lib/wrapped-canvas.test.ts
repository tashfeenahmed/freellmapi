import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WRAPPED_FOOTER,
  drawWrapped,
  formatCompactNumber,
  formatWrappedDateRange,
  truncateText,
  WRAPPED_HEIGHT,
  WRAPPED_WIDTH,
  type WrappedData,
} from './wrapped-canvas';

function createMockContext() {
  const texts: string[] = [];
  const fillRectCalls: Array<[number, number, number, number]> = [];
  const grad = { addColorStop: vi.fn() };
  const ctx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalCompositeOperation: 'source-over',
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    arcTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    drawImage: vi.fn(),
    createLinearGradient: vi.fn(() => grad),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      fillRectCalls.push([x, y, w, h]);
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    fillText: vi.fn((text: string) => {
      texts.push(text);
    }),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, texts, fillRectCalls };
}

const SAMPLE_DATA: WrappedData = {
  range: '90d',
  since: '2026-09-09T00:00:00.000Z',
  until: '2026-12-08T00:00:00.000Z',
  topModels: [
    { name: 'a-very-long-model-name-that-should-be-truncated-with-ellipsis', requests: 1200, tokens: 1_200_000 },
    { name: 'gpt-4o-mini', requests: 45, tokens: 12_300 },
  ],
  topProviders: [
    { name: 'groq', requests: 1200, tokens: 1_200_000 },
    { name: 'Custom', requests: 45, tokens: 12_300 },
  ],
  tokens: { input: 800_000, output: 400_000, total: 1_200_000 },
  genre: { title: 'Provider Loyalist', reason: '96% of requests went to groq.' },
  totalRequests: 1245,
};

describe('wrapped-canvas helpers', () => {
  it('formats large numbers compactly (e.g. 1.2M)', () => {
    expect(formatCompactNumber(0)).toBe('0');
    expect(formatCompactNumber(999)).toBe('999');
    expect(formatCompactNumber(1_200)).toBe('1.2K');
    expect(formatCompactNumber(1_200_000)).toBe('1.2M');
    expect(formatCompactNumber(2_000_000)).toBe('2M');
    expect(formatCompactNumber(1_500_000_000)).toBe('1.5B');
  });

  it('formats UTC date ranges cleanly', () => {
    expect(formatWrappedDateRange('2026-09-09T00:00:00.000Z', '2026-12-08T00:00:00.000Z')).toBe(
      'Sep 9 – Dec 8, 2026',
    );
  });

  it('truncates long names with an ellipsis', () => {
    const { ctx } = createMockContext();
    const out = truncateText(ctx, 'abcdefghijklmnopqrstuvwxyz', 80);
    expect(out.endsWith('…')).toBe(true);
    expect(ctx.measureText(out).width).toBeLessThanOrEqual(80);
  });
});

describe('drawWrapped', () => {
  it('draws 1080x1920 deterministically with sections, token burn, genre, and footer', async () => {
    const m1 = createMockContext();
    const m2 = createMockContext();
    const canvas1 = { width: 0, height: 0, getContext: () => m1.ctx } as unknown as HTMLCanvasElement;
    const canvas2 = { width: 0, height: 0, getContext: () => m2.ctx } as unknown as HTMLCanvasElement;

    await drawWrapped(canvas1, SAMPLE_DATA);
    await drawWrapped(canvas2, SAMPLE_DATA);

    expect(canvas1.width).toBe(WRAPPED_WIDTH);
    expect(canvas1.height).toBe(WRAPPED_HEIGHT);
    // Deterministic grain + layout
    expect(m1.fillRectCalls).toEqual(m2.fillRectCalls);
    expect(m1.texts).toEqual(m2.texts);

    expect(m1.texts).toContain('TOP MODELS');
    expect(m1.texts).toContain('TOP PROVIDERS');
    expect(m1.texts).toContain('TOKEN BURN');
    expect(m1.texts).toContain('1.2M');
    expect(m1.texts).toContain('800K input / 400K output');
    expect(m1.texts).toContain('TOP GENRE');
    expect(m1.texts).toContain('Provider Loyalist');
    expect(m1.texts).toContain(DEFAULT_WRAPPED_FOOTER);
    expect(m1.texts.some(t => t.endsWith('…'))).toBe(true);
  });

  it('supports configurable footer text', async () => {
    const { ctx, texts } = createMockContext();
    const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;

    await drawWrapped(canvas, SAMPLE_DATA, { footer: 'custom.example/wrapped' });
    expect(texts).toContain('custom.example/wrapped');
  });

  it('handles empty data, one provider, very long model names, huge token counts, and custom endpoints safely', async () => {
    // 1. Empty data
    const emptyMock = createMockContext();
    const emptyCanvas = { width: 0, height: 0, getContext: () => emptyMock.ctx } as unknown as HTMLCanvasElement;
    await drawWrapped(emptyCanvas, {
      range: '30d',
      since: '2026-11-08T00:00:00.000Z',
      until: '2026-12-08T00:00:00.000Z',
      topModels: [],
      topProviders: [],
      tokens: { input: 0, output: 0, total: 0 },
      genre: { title: 'Fresh Start', reason: 'No requests recorded in this window yet.' },
      totalRequests: 0,
    });
    expect(emptyMock.texts).toContain('No activity yet');
    expect(emptyMock.texts).toContain('Fresh Start');

    // 2. One provider ("Custom"), very long model name in topModels & genre.reason, huge token counts
    const edgeMock = createMockContext();
    const edgeCanvas = { width: 0, height: 0, getContext: () => edgeMock.ctx } as unknown as HTMLCanvasElement;
    const hugeModelName = 'very-long-unbreakable-model-identifier-exceeding-column-and-card-width-0123456789abcdefghijklmnopqrstuvwxyz';
    await drawWrapped(edgeCanvas, {
      range: '90d',
      since: '2026-09-09T00:00:00.000Z',
      until: '2026-12-08T00:00:00.000Z',
      topModels: [{ name: hugeModelName, requests: 2_500_000, tokens: 1_500_000_000_000 }],
      topProviders: [{ name: 'Custom', requests: 2_500_000, tokens: 1_500_000_000_000 }],
      tokens: { input: 1_000_000_000_000, output: 500_000_000_000, total: 1_500_000_000_000 },
      genre: { title: 'Provider Loyalist', reason: `100% of requests used ${hugeModelName}` },
      totalRequests: 2_500_000,
    });

    expect(edgeMock.texts).toContain('Custom');
    expect(edgeMock.texts).toContain('1.5T');
    expect(edgeMock.texts).toContain('1T input / 500B output');
    expect(edgeMock.texts.some(t => t.endsWith('…'))).toBe(true);
    // Every drawn text line fits within the 1080px canvas width
    for (const line of edgeMock.texts) {
      expect(edgeMock.ctx.measureText(line).width).toBeLessThanOrEqual(WRAPPED_WIDTH);
    }
  });
});
