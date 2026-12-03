import { describe, it, expect } from 'vitest';
import { computePopoverPosition } from '../popover-position.js';

const POPOVER = { width: 316, height: 388 };

describe('computePopoverPosition', () => {
  it('opens above a bottom Windows taskbar and below a top taskbar (#2210)', () => {
    const bottom = computePopoverPosition(
      { x: 1700, y: 1040, width: 24, height: 40 },
      { x: 0, y: 0, width: 1920, height: 1040 },
      POPOVER,
      'win32',
    );
    expect(bottom).toEqual({ x: 1554, y: 646 });

    const topFlyout = computePopoverPosition(
      { x: 1620, y: 65, width: 32, height: 32 },
      { x: 0, y: 40, width: 1920, height: 1040 },
      POPOVER,
      'win32',
    );
    expect(topFlyout).toEqual({ x: 1478, y: 103 });
  });

  it('keeps macOS below the top menu bar', () => {
    const pos = computePopoverPosition(
      { x: 1200, y: 0, width: 28, height: 25 },
      { x: 0, y: 25, width: 1512, height: 916 },
      POPOVER,
      'darwin',
    );
    expect(pos).toEqual({ x: 1056, y: 31 });
  });

  it('clamps to display workArea at screen edges and when tray bounds are empty', () => {
    const clampedTopEdge = computePopoverPosition(
      { x: 1890, y: 8, width: 24, height: 24 },
      { x: 0, y: 40, width: 1920, height: 1040 },
      POPOVER,
      'win32',
    );
    expect(clampedTopEdge).toEqual({ x: 1604, y: 40 });

    const linuxFallback = computePopoverPosition(
      { x: 0, y: 0, width: 0, height: 0 },
      { x: 0, y: 28, width: 1920, height: 1052 },
      POPOVER,
      'linux',
      { x: 1800, y: 14 },
    );
    expect(linuxFallback).toEqual({ x: 1604, y: 28 });
  });
});