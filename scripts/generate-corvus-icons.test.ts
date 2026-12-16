// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import {
  CORVUS_ICON_DIR,
  CORVUS_ICON_OUTPUTS,
  CORVUS_MARK_SVG,
  renderCorvusIcon,
} from './generate-corvus-icons.mjs'

/**
 * The Corvus mark's committed SVG master and the PNGs `pnpm icons:corvus`
 * generates from it (#574).
 *
 * The master ships in a public repo and is served from `public/`, so it must
 * stay a self-contained vector: no embedded rasters, fonts, scripts or
 * external references. The PNGs are build products; this test fails while
 * they are stale against the SVG. They are compared as decoded pixels with a
 * small tolerance rather than as bytes, so a different libvips build on the
 * CI runner cannot fail a correct tree.
 */

/** Largest per-channel difference allowed between a committed and a fresh render. */
const PIXEL_TOLERANCE = 2

async function rawPixels(png: Buffer) {
  return sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
}

describe('Corvus mark SVG master', () => {
  const svg = readFileSync(CORVUS_MARK_SVG, 'utf8')

  it('is a self-contained vector: no rasters, fonts, scripts or external references', () => {
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
    for (const forbidden of [
      /<image\b/i,
      /<script\b/i,
      /<foreignObject\b/i,
      /<text\b/i,
      /<font\b/i,
      /<style\b/i,
      /@import/i,
      /url\(/i,
      /href\s*=/i,
      /\bon[a-z]+\s*=/i,
      /data:/i,
    ]) {
      expect(svg).not.toMatch(forbidden)
    }
  })
})

describe('Corvus icon PNGs', () => {
  it.each(CORVUS_ICON_OUTPUTS)(
    '$file is $size px square and matches a fresh render of the SVG',
    async (output) => {
      const committed = readFileSync(path.join(CORVUS_ICON_DIR, output.file))
      const meta = await sharp(committed).metadata()
      expect(meta.format).toBe('png')
      expect([meta.width, meta.height]).toEqual([output.size, output.size])
      // The apple-touch-icon must be opaque: iOS paints transparency black.
      expect((await sharp(committed).stats()).isOpaque).toBe(output.flatten)

      const a = await rawPixels(committed)
      const b = await rawPixels(await renderCorvusIcon(output))
      expect(a.data.length).toBe(b.data.length)
      let maxDiff = 0
      for (let i = 0; i < a.data.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(a.data[i] - b.data[i]))
      }
      expect(
        maxDiff,
        `${output.file} is stale against corvus-mark.svg; run pnpm icons:corvus`,
      ).toBeLessThanOrEqual(PIXEL_TOLERANCE)
    },
  )
})
