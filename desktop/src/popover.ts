import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, screen, type Tray } from 'electron';
import { computePopoverPosition } from './popover-position.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WIDTH = 316;
// +40 for the second action row (OpenAI / Claude base URLs, #1956).
const HEIGHT = 388;

let popover: BrowserWindow | null = null;

// A Control-Center-style glass panel anchored under the tray icon.
// Real macOS material: frameless window with SYSTEM rounded corners +
// NSVisualEffectView vibrancy + native shadow. No `transparent: true` —
// that path composites the window itself and defeats the vibrancy blur;
// instead the page background stays transparent and the material shows
// through. Created once, then shown/hidden; hides on blur like a menu.
function createPopover(): BrowserWindow {
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    roundedCorners: true, // native macOS corner mask + matching shadow
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    ...(process.platform === 'darwin'
      ? {
          // 'popover' follows the app appearance, which main.ts pins via
          // nativeTheme.themeSource to the DASHBOARD's theme choice — so the
          // glass flips dark/light together with the dashboard. The dark
          // variant is deepened toward black by the panel's CSS tint.
          vibrancy: 'popover' as const,
          visualEffectState: 'active' as const,
          backgroundColor: '#00000000',
        }
      : {
          // Windows 11 acrylic; older Windows falls back to the solid CSS bg.
          backgroundMaterial: 'acrylic' as const,
        }),
    webPreferences: {
      preload: path.join(__dirname, 'preload-popover.cjs'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });

  // Follow the user across Spaces. `visibleOnFullScreen` is what lets the
  // popover appear over another app's fullscreen Space, but Electron delivers
  // it by transforming the process into a UI-element app — its own source says
  // it "functionally mimics app.dock.hide()" — which silently removed the Dock
  // icon the first time the popover opened. `skipTransformProcessType` keeps
  // the collection behaviour and leaves the Dock icon to main.ts' showInDock.
  // The cost: with the icon shown, macOS will not float the popover over
  // someone else's fullscreen Space (a rule since 10.14). Users who turn the
  // Dock icon off get that back, exactly as before.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.loadFile(path.join(__dirname, '../renderer/popover.html')).then(() => {
    if (process.platform !== 'darwin') {
      win.webContents.executeJavaScript("document.body.classList.add('no-vibrancy')");
    }
  });

  win.on('blur', () => win.hide());
  win.on('closed', () => {
    popover = null;
  });
  return win;
}

export function getPopoverWindow(): BrowserWindow | null {
  return popover;
}

export function togglePopover(tray: Tray): void {
  if (!popover || popover.isDestroyed()) popover = createPopover();

  if (popover.isVisible()) {
    popover.hide();
    return;
  }

  const b = tray.getBounds();
  const hasTrayBounds = b.width > 0 || b.height > 0;
  // Match the display holding the tray icon (or cursor when bounds are empty)
  // so multi-monitor setups and top/side taskbars stay inside workArea (#2210).
  const cursor = screen.getCursorScreenPoint();
  const display = hasTrayBounds
    ? screen.getDisplayMatching(b)
    : screen.getDisplayNearestPoint(cursor);
  const { x, y } = computePopoverPosition(
    b,
    display.workArea,
    { width: WIDTH, height: HEIGHT },
    process.platform,
    cursor,
  );
  popover.setPosition(x, y, false);
  popover.webContents.send('freeapi:refresh');
  popover.show();
  popover.focus();
}
