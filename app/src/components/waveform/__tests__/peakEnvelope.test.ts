import { describe, expect, it, vi } from 'vitest';
import { drawPeakEnvelope } from '../peakEnvelope';

function createMockContext(width: number, height: number) {
  const ops: Array<{ type: 'rect'; x: number; y: number; w: number; h: number; alpha: number }> = [];
  let currentAlpha = 1;
  const ctx = {
    canvas: { width, height },
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    fill: vi.fn(),
    get globalAlpha() {
      return currentAlpha;
    },
    set globalAlpha(value: number) {
      currentAlpha = value;
    },
    fillRect(x: number, y: number, w: number, h: number) {
      ops.push({ type: 'rect', x, y, w, h, alpha: currentAlpha });
    },
    rect(x: number, y: number, w: number, h: number) {
      ops.push({ type: 'rect', x, y, w, h, alpha: currentAlpha });
    },
  } as unknown as CanvasRenderingContext2D;
  return { ctx, ops };
}

describe('drawPeakEnvelope', () => {
  it('draws center zero-line, translucent outer peak bars, and solid inner RMS bars without polygons', () => {
    const { ctx, ops } = createMockContext(8, 100);
    // Speech burst in the middle, strict silence on ends
    const peaks = new Float32Array([0, 0, 0.8, 0.4, 0.9, 0.3, 0, 0]);

    drawPeakEnvelope([peaks], ctx, 1);

    const zeroLine = ops.filter(op => op.y === 50 && op.h === 1 && op.w === 8);
    expect(zeroLine).toHaveLength(1);

    const outerBars = ops.filter(op => op.alpha < 0.6 && op.w === 1 && op.h > 1);
    const rmsBars = ops.filter(op => op.alpha === 1 && op.w === 1 && op.h > 1);
    expect(outerBars.length).toBeGreaterThan(0);
    expect(rmsBars.length).toBeGreaterThan(0);

    // Silence columns (x = 0, 1, 6, 7) must not emit vertical peak bars
    const silenceBars = ops.filter(op => op.w === 1 && op.h > 1 && [0, 1, 6, 7].includes(op.x));
    expect(silenceBars).toHaveLength(0);
  });

  it('drops sub-noise floor values flat onto the zero line', () => {
    const { ctx, ops } = createMockContext(4, 100);
    const noise = new Float32Array([0.001, 0.002, 0.001, 0.0005]);

    drawPeakEnvelope([noise], ctx, 1);

    const verticalBars = ops.filter(op => op.w === 1 && op.h > 1);
    expect(verticalBars).toHaveLength(0);
  });

  it('smoothly interpolates outer peak heights when zoomed past 1 sample per pixel', () => {
    const { ctx, ops } = createMockContext(9, 100);
    // Zero silence -> slope up 0.2 -> 0.8 -> 0.2 -> silence
    const peaks = new Float32Array([0, 0, 0.2, 0.8, 0.2, 0, 0]);

    drawPeakEnvelope([peaks], ctx, 1);

    const outerByX = new Map<number, number>();
    for (const op of ops) {
      if (op.w === 1 && op.alpha < 0.6) outerByX.set(op.x, op.h);
    }

    // Distinct interpolated heights rather than identical staircase repeats across columns
    const middleHeights = [3, 4, 5].map(x => outerByX.get(x) ?? 0);
    expect(middleHeights[0]).toBeLessThan(middleHeights[1]);
    expect(middleHeights[1]).toBeGreaterThan(middleHeights[2]);
    // Pure silence ends stay on the zero line
    expect(outerByX.get(0) ?? 0).toBe(0);
    expect(outerByX.get(8) ?? 0).toBe(0);
  });
});
