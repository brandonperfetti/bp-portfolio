#!/usr/bin/env node
/**
 * Rasterise the Corvus mark's SVG master into the tab and home-screen icons
 * `/corvus` serves (#574): `pnpm icons:corvus`.
 *
 * The SVG at `public/assets/favicons/corvus/corvus-mark.svg` is the source of
 * truth; the three PNGs beside it are build products, committed so the site
 * needs no rasteriser at runtime. Re-run this after any edit to the SVG and
 * commit the PNGs with it; `generate-corvus-icons.test.ts` fails while they
 * are stale.
 *
 * Uses `sharp` (already a devDependency, librsvg inside) so no new dependency
 * is needed. The SVG is rendered at the target size directly (its density is
 * scaled to match) rather than downscaled from a large raster, so librsvg
 * anti-aliases each edge at the final pixel grid.
 *
 * The apple-touch-icon is flattened onto the tile colour: iOS fills
 * transparent pixels with black and applies its own rounded mask, so the
 * mark's transparent corners would show as black wedges. The site's own
 * apple-touch-icon is opaque for the same reason.
 */
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import sharp from 'sharp'

/** Folder holding the SVG master and the PNGs generated from it. */
export const CORVUS_ICON_DIR = fileURLToPath(
  new URL('../public/assets/favicons/corvus/', import.meta.url),
)

/** The SVG master's path. */
export const CORVUS_MARK_SVG = path.join(CORVUS_ICON_DIR, 'corvus-mark.svg')

/** The SVG's intrinsic width/height in px (`width="512"`). */
const MASTER_PX = 512
/** The tile fill in the SVG master (zinc-100). */
const TILE = '#f4f4f5'

/** Each generated icon: file name, square size in px, and whether it is opaque. */
export const CORVUS_ICON_OUTPUTS = [
  { file: 'favicon-16x16.png', size: 16, flatten: false },
  { file: 'favicon-32x32.png', size: 32, flatten: false },
  { file: 'apple-touch-icon.png', size: 180, flatten: true },
]

/**
 * Render one icon from the SVG master.
 *
 * @param output - An entry of {@link CORVUS_ICON_OUTPUTS}.
 * @returns The PNG bytes.
 */
export function renderCorvusIcon({ size, flatten }) {
  // librsvg renders at 72 dpi by default, i.e. the SVG's 512 px; scale the
  // density so the render lands on `size` without a resample step.
  let image = sharp(CORVUS_MARK_SVG, {
    density: (72 * size) / MASTER_PX,
  }).resize(size, size)
  if (flatten) image = image.flatten({ background: TILE })
  return image
    .png({ compressionLevel: 9, adaptiveFiltering: false, palette: false })
    .toBuffer()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const output of CORVUS_ICON_OUTPUTS) {
    const file = path.join(CORVUS_ICON_DIR, output.file)
    await writeFile(file, await renderCorvusIcon(output))
    console.log(`wrote ${path.relative(process.cwd(), file)}`)
  }
}
