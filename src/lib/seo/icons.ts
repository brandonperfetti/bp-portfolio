import type { Metadata } from 'next'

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
 * (`sizes="16x16"`) beside its own 16 px PNG, and the browser could pick
 * either for the tab. Served from `public/favicon.ico` and listed in this
 * config, the ICO goes away wherever a route sets its own icons, and
 * `/favicon.ico` stays the same URL for the feed, the article fallback image
 * and browsers that request it by default. It keeps the `sizes` and `type`
 * Next emitted for it.
 */
export const SITE_ICONS = {
  icon: [
    { url: '/favicon.ico', sizes: '16x16', type: 'image/x-icon' },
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
