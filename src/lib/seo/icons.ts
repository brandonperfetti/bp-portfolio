import type { Metadata } from 'next'

/**
 * The site's `favicon.ico` (16, 32 and 48 px entries), declared as Next
 * emitted it for the old `app/favicon.ico` file convention: `sizes="48x48"`,
 * its largest entry, and `type="image/x-icon"`.
 */
export const SITE_FAVICON_ICO = {
  url: '/favicon.ico',
  sizes: '48x48',
  type: 'image/x-icon',
} as const

/**
 * Browser-tab and home-screen icons: the site's, set by the root layout, and
 * Corvus's own, set by `/corvus` (#574).
 *
 * @remarks
 * **Why the site's `favicon.ico` is listed here and not left to Next's
 * `app/favicon.ico` file convention.** Metadata from nested segments merges
 * shallowly, so a page that sets `icons` replaces the layout's whole `icons`
 * block. The file-convention favicon is the exception: Next prepends it to
 * every route's icons after the merge, whatever the page set (measured on
 * Next 16.4.6, #574). Left there, `/corvus` would carry the site's ICO
 * beside its own PNGs, and the browser could pick either for the tab. Served
 * from `public/favicon.ico` and listed in this config, the ICO goes away
 * wherever a route sets its own icons, and `/favicon.ico` stays the same URL
 * for the feed, the article fallback image and browsers that request it by
 * default.
 */
export const SITE_ICONS = {
  icon: [
    SITE_FAVICON_ICO,
    {
      url: '/assets/favicons/favicon-32x32.png',
      sizes: '32x32',
      type: 'image/png',
    },
    {
      url: '/assets/favicons/favicon-16x16.png',
      sizes: '16x16',
      type: 'image/png',
    },
  ],
  apple: '/assets/favicons/apple-touch-icon.png',
} satisfies Metadata['icons']

/**
 * The Corvus mark (the `/projects` card's logo) as `/corvus`'s tab and
 * apple-touch icon, so a reader can tell the Corvus tab from the rest of the
 * site.
 *
 * @remarks The PNGs are generated from
 * `public/assets/favicons/corvus/corvus-mark.svg` by `pnpm icons:corvus`
 * (`scripts/generate-corvus-icons.mjs`); edit the SVG and re-run it, never the
 * PNGs. The site manifest and PWA icons stay the site's.
 */
export const CORVUS_ICONS = {
  icon: [
    {
      url: '/assets/favicons/corvus/favicon-32x32.png',
      sizes: '32x32',
      type: 'image/png',
    },
    {
      url: '/assets/favicons/corvus/favicon-16x16.png',
      sizes: '16x16',
      type: 'image/png',
    },
  ],
  apple: '/assets/favicons/corvus/apple-touch-icon.png',
} satisfies Metadata['icons']

type Icons = NonNullable<Metadata['icons']>
type IconList = Extract<Icons, unknown[]>
type IconsObject = Exclude<Icons, string | URL | IconList>

/**
 * Put the site `favicon.ico` first in a metadata object's icons, keeping every
 * icon it already has.
 *
 * @remarks For the Payload admin (`src/app/(payload)/admin/`), which has its
 * own root layout and so never gets {@link SITE_ICONS}. It used to get the ICO
 * from Next's `app/favicon.ico` file convention, ahead of Payload's two
 * default PNG favicons; with the ICO moved to `public/` (#574) its routes wrap
 * Payload's `generatePageMetadata` in this to keep that same set. Payload
 * returns its icons as a list; an object or a single URL is handled too, so a
 * later `admin.meta.icons` in `payload.config.ts` keeps the ICO as well.
 *
 * @param metadata - Metadata as Payload (or anything else) resolved it.
 * @returns The same metadata, its icons led by {@link SITE_FAVICON_ICO}.
 */
export function withSiteFavicon(metadata: Metadata): Metadata {
  const { icons } = metadata
  let next: Icons
  if (!icons) next = [SITE_FAVICON_ICO]
  else if (Array.isArray(icons)) next = [SITE_FAVICON_ICO, ...icons]
  else if (typeof icons === 'string' || icons instanceof URL)
    next = [SITE_FAVICON_ICO, icons]
  else {
    const object: IconsObject = icons
    const existing = object.icon
    next = {
      ...object,
      icon: [
        SITE_FAVICON_ICO,
        ...(existing ? (Array.isArray(existing) ? existing : [existing]) : []),
      ],
    }
  }
  return { ...metadata, icons: next }
}
