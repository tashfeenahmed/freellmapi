import path from 'node:path';

// An unpackaged run (npm run dev, test harnesses) is the stock Electron.app,
// so the Dock would show Electron's atom icon. Packaged builds get ours from
// icon.icns and need nothing here.
/**
 * @param buildDir the directory main.mjs runs from (desktop/build).
 * @returns the PNG to hand app.dock.setIcon, or null to leave the Dock alone.
 */
export function devDockIconPath(isPackaged: boolean, buildDir: string): string | null {
  return isPackaged ? null : path.join(buildDir, '..', 'assets', 'appicon_1024.png');
}
