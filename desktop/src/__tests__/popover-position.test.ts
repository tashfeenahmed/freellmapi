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

  it('matches the main-branch macOS placement for menu bar trays', () => {
    // Placement before #2210, for darwin: centred under the icon, 6 px below it.
    const mainMac = (b: { x: number; y: number; width: number; height: number }) => ({
      x: Math.round(b.x + b.width / 2 - POPOVER.width / 2),
      y: Math.round(b.y + b.height + 6),
    });
    const cases = [
      // MacBook Air 13" default scaling, standard menu bar.
      { tray: { x: 1200, y: 0, width: 28, height: 24 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } },
      // Notched MacBook Pro 14": taller menu bar.
      { tray: { x: 1180, y: 0, width: 30, height: 37 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } },
      // Auto-hidden menu bar: workArea starts at the top edge.
      { tray: { x: 1300, y: 0, width: 28, height: 24 }, workArea: { x: 0, y: 0, width: 1512, height: 982 } },
      // Menu bar on a secondary display to the left of / above the primary.
      { tray: { x: -600, y: 0, width: 28, height: 24 }, workArea: { x: -1920, y: 25, width: 1920, height: 1055 } },
      { tray: { x: 1500, y: -1440, width: 28, height: 24 }, workArea: { x: 0, y: -1415, width: 2560, height: 1415 } },
    ];
    for (const { tray, workArea } of cases) {
      expect(computePopoverPosition(tray, workArea, POPOVER, 'darwin')).toEqual(mainMac(tray));
    }
  });

  it('stays inside displays with negative workArea origins', () => {
    // Windows display left of the primary, taskbar at the bottom.
    expect(computePopoverPosition(
      { x: -40, y: 1040, width: 24, height: 40 },
      { x: -1920, y: 0, width: 1920, height: 1040 },
      POPOVER,
      'win32',
    )).toEqual({ x: -316, y: 646 });
    // Display above the primary with a top taskbar: opens below the icon.
    expect(computePopoverPosition(
      { x: 300, y: -1080, width: 24, height: 40 },
      { x: 0, y: -1040, width: 1920, height: 1040 },
      POPOVER,
      'win32',
    )).toEqual({ x: 154, y: -1034 });
  });

  it('pins the top-left corner when the panel is larger than the workArea', () => {
    expect(computePopoverPosition(
      { x: 500, y: 340, width: 24, height: 40 },
      { x: -800, y: -100, width: 300, height: 380 },
      POPOVER,
      'win32',
    )).toEqual({ x: -800, y: -100 });
  });

  it('keeps clear of a left-docked Windows taskbar', () => {
    expect(computePopoverPosition(
      { x: 8, y: 900, width: 24, height: 24 },
      { x: 48, y: 0, width: 1872, height: 1080 },
      POPOVER,
      'win32',
    )).toEqual({ x: 48, y: 506 });
  });
});
