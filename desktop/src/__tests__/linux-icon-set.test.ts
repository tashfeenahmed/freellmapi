import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// #2360: electron-builder's Linux icon step does not derive a hicolor set
// from a single PNG — given one, it copies it through as that file's own
// intrinsic size. A 1024px source then lands in hicolor/1024x1024/, a
// directory hicolor's own index.theme never declares, so the icon is
// invisible to every spec-compliant lookup (icon-theme.cache, and with it
// GNOME Shell's taskbar/dock/Activities and software centers) even though the
// file sits right there on disk. scripts/gen-icons.mjs renders a real set of
// hicolor's own declared sizes into assets/icons/, and electron-builder.yml's
// linux.icon points at that folder instead of the single large PNG.

const yaml = createRequire(import.meta.url)('js-yaml')
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const iconsDir = join(desktopRoot, 'assets/icons')

// The subset of hicolor/index.theme's own "Directories=" sizes this app ships
// (every size here must be one hicolor's index.theme actually lists, or the
// icon is invisible again regardless of what electron-builder does with it).
const EXPECTED_SIZES = [16, 24, 32, 48, 64, 96, 128, 192, 256, 512]

function pngSize(buf: Buffer): { width: number; height: number } {
  // IHDR is always the first chunk: 8-byte PNG signature, 4-byte length,
  // 4-byte "IHDR", then width/height as big-endian uint32s.
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

describe('linux hicolor icon set (#2360)', () => {
  it('points linux.icon at the folder, not the single 1024px source', () => {
    const config = yaml.load(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8')) as {
      linux?: { icon?: string }
    }
    expect(config.linux?.icon).toBe('assets/icons')
  })

  it('ships exactly the sizes hicolor/index.theme declares, each a real PNG of that size', () => {
    const files = readdirSync(iconsDir).sort()
    expect(files).toEqual(EXPECTED_SIZES.map(s => `${s}x${s}.png`).sort())
    for (const size of EXPECTED_SIZES) {
      const buf = readFileSync(join(iconsDir, `${size}x${size}.png`))
      expect(pngSize(buf)).toEqual({ width: size, height: size })
    }
  })
})
