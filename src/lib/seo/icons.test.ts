// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import {
  CORVUS_ICONS,
  SITE_FAVICON_ICO,
  SITE_ICONS,
  withSiteFavicon,
} from '@/lib/seo/icons'

/**
 * The site's and Corvus's tab icons (#574): every URL resolves to a file in
 * `public/` of the declared size, and the site ICO stays out of Next's
 * `app/favicon.ico` file convention, which would force it onto `/corvus` too.
 */

const root = process.cwd()

/** A public URL path's file on disk. */
function publicFile(url: string) {
  return path.join(root, 'public', url)
}

/** The square sizes in an ICO's directory (a 0 byte means 256). */
function icoSizes(bytes: Buffer) {
  // ICONDIR: reserved 0, type 1 (icon), image count.
  expect(bytes.readUInt16LE(0)).toBe(0)
  expect(bytes.readUInt16LE(2)).toBe(1)
  const count = bytes.readUInt16LE(4)
  return Array.from({ length: count }, (_, i) => bytes[6 + i * 16] || 256)
}

const entries = [
  ...SITE_ICONS.icon.map((icon) => ({ set: 'site', ...icon })),
  { set: 'site', url: SITE_ICONS.apple, sizes: '180x180', type: 'image/png' },
  ...CORVUS_ICONS.icon.map((icon) => ({ set: 'corvus', ...icon })),
  {
    set: 'corvus',
    url: CORVUS_ICONS.apple,
    sizes: '180x180',
    type: 'image/png',
  },
]

describe('tab and apple-touch icons', () => {
  it.each(entries)(
    '$set $url exists in public/ at $sizes',
    async ({ url, sizes, type }) => {
      const file = publicFile(url)
      expect(existsSync(file), `${url} is not in public/`).toBe(true)
      const size = Number(sizes.split('x')[0])

      if (type === 'image/x-icon') {
        expect(icoSizes(readFileSync(file))).toContain(size)
        return
      }
      const meta = await sharp(file).metadata()
      expect(meta.format).toBe('png')
      expect([meta.width, meta.height]).toEqual([size, size])
    },
  )

  it('keeps the site favicon out of the app/ file convention, so /corvus can replace it', () => {
    // Next prepends app/favicon.ico to every route's icons after the metadata
    // merge, whatever a page sets; listed in SITE_ICONS it is replaceable.
    expect(existsSync(path.join(root, 'src/app/favicon.ico'))).toBe(false)
    expect(SITE_ICONS.icon[0].url).toBe('/favicon.ico')
  })

  it('shares no file between the Corvus set and the site set', () => {
    const site = new Set([
      ...SITE_ICONS.icon.map((icon) => icon.url),
      SITE_ICONS.apple,
    ])
    for (const url of [
      ...CORVUS_ICONS.icon.map((icon) => icon.url),
      CORVUS_ICONS.apple,
    ]) {
      expect(site.has(url)).toBe(false)
      expect(url.startsWith('/assets/favicons/corvus/')).toBe(true)
    }
  })
})

describe('withSiteFavicon (the Payload admin, #574)', () => {
  const ico = { url: '/favicon.ico', sizes: '48x48', type: 'image/x-icon' }

  it('declares the ICO as Next did for app/favicon.ico: its largest entry, 48 px', () => {
    expect(SITE_FAVICON_ICO).toEqual(ico)
    expect(SITE_ICONS.icon[0]).toBe(SITE_FAVICON_ICO)
  })

  it('puts the ICO ahead of a list of icons, keeping them all', () => {
    const payload = { url: '/payload.png', rel: 'icon', sizes: '32x32' }
    expect(
      withSiteFavicon({ title: 'Admin', icons: [payload, '/b.png'] }),
    ).toEqual({ title: 'Admin', icons: [ico, payload, '/b.png'] })
  })

  it('adds the ICO when there are no icons, or a single URL', () => {
    expect(withSiteFavicon({}).icons).toEqual([ico])
    expect(withSiteFavicon({ icons: null }).icons).toEqual([ico])
    expect(withSiteFavicon({ icons: '/a.png' }).icons).toEqual([ico, '/a.png'])
  })

  it('puts the ICO first in an icons object, keeping its other keys', () => {
    expect(
      withSiteFavicon({ icons: { icon: '/a.png', apple: '/apple.png' } }).icons,
    ).toEqual({ icon: [ico, '/a.png'], apple: '/apple.png' })
    expect(withSiteFavicon({ icons: { apple: '/apple.png' } }).icons).toEqual({
      icon: [ico],
      apple: '/apple.png',
    })
  })
})
