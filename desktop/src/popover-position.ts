// Popover placement kept free of Electron imports so Vitest can assert it
// directly under Node (same pattern as tray-platform.ts / window-chrome.ts).

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function computePopoverPosition(
  trayBounds: Rect,
  workArea: Rect,
  popoverSize: { width: number; height: number },
  platform: NodeJS.Platform,
  cursor?: { x: number; y: number },
): { x: number; y: number } {
  const gap = 6;
  const { width, height } = popoverSize;

  // Some Linux panels return 0x0 for tray.getBounds(); fall back to the cursor
  // so the panel still opens near the click instead of (0, 0).
  const anchor: Rect =
    trayBounds.width > 0 || trayBounds.height > 0
      ? trayBounds
      : { x: cursor?.x ?? workArea.x + workArea.width - width, y: cursor?.y ?? workArea.y, width: 0, height: 0 };

  const rawX = Math.round(anchor.x + anchor.width / 2 - width / 2);
  const aboveY = Math.round(anchor.y - height - gap);
  const belowY = Math.round(anchor.y + anchor.height + gap);

  // Do not assume Windows always keeps the taskbar at the bottom (#2210):
  // a top-docked taskbar or overflow flyout puts trayBounds near workArea.y,
  // where opening upward pushes the panel off-screen (y < 0). Prefer the
  // platform's default side, but flip when only the opposite side fits.
  const fitsAbove = aboveY >= workArea.y;
  const fitsBelow = belowY + height <= workArea.y + workArea.height;
  const rawY =
    platform === 'darwin'
      ? fitsBelow || !fitsAbove ? belowY : aboveY
      : fitsAbove || !fitsBelow ? aboveY : belowY;

  // Clamp to the active display's workArea so side taskbars, screen edges,
  // and trays sitting flush inside a top bar never clip the window.
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.min(Math.max(rawX, workArea.x), maxX),
    y: Math.min(Math.max(rawY, workArea.y), maxY),
  };
}
