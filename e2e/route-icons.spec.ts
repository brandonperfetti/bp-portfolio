import { expect, test, type Page } from '@playwright/test'

/**
 * Tab icons on a real `next start` (#574): `/corvus` links the Corvus mark and
 * nothing of the site favicon; `/`, `/projects` and a seeded article link the
 * site favicon set and nothing else.
 *
 * The unit tests pin each route's `icons` metadata; this proves what Next
 * actually renders after it merges the layout's and the page's metadata,
 * which is where the root `app/favicon.ico` used to be forced onto every
 * route. Only `<head>` links count, and each must resolve to the page's own
 * origin: a link in `<body>`, or one pointing at the same path on another
 * host, is not the icon this route ships. `/admin/login`, under Payload's own
 * root layout, links the site ICO ahead of Payload's two favicons.
 *
 * The article is the seeded `POSTS` fixture (`scripts/seed-e2e.ts`); as in
 * `article-discovery.spec.ts`, a missing fixture fails under `CI` and skips
 * otherwise.
 */

const ARTICLE_PATH = '/articles/react-server-components-in-practice'

const SITE_ICONS = [
  'icon /favicon.ico 48x48',
  'icon /assets/favicons/favicon-32x32.png 32x32',
  'icon /assets/favicons/favicon-16x16.png 16x16',
  'apple-touch-icon /assets/favicons/apple-touch-icon.png',
]

const CORVUS_ICONS = [
  'icon /assets/favicons/corvus/favicon-32x32.png 32x32',
  'icon /assets/favicons/corvus/favicon-16x16.png 16x16',
  'apple-touch-icon /assets/favicons/corvus/apple-touch-icon.png',
]

const SKIP_REASON =
  'route-icons: seeded e2e article absent (run `pnpm seed:e2e`); the article case proves nothing.'

/**
 * Every icon link in `<head>`, in document order, as
 * `"<rel> <path+query>[ <sizes>][ media=<media>]"`. The query is kept, so
 * `/favicon.ico?variant=other` never passes for `/favicon.ico`. A link whose
 * resolved URL is on another origin is reported with its full URL instead,
 * so it can never match an expected same-origin path.
 */
async function iconLinks(page: Page) {
  return page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLLinkElement>(
        'head link[rel~="icon"], head link[rel~="apple-touch-icon"]',
      ),
    ).map((link) => {
      const url = new URL(link.href)
      const where =
        url.origin === window.location.origin
          ? `${url.pathname}${url.search}`
          : link.href
      const sizes = link.getAttribute('sizes')
      const media = link.getAttribute('media')
      return [link.rel, where, sizes, media && `media=${media}`]
        .filter(Boolean)
        .join(' ')
    }),
  )
}

/** {@link iconLinks}, sorted, for a set whose order is not the point. */
async function sortedIconLinks(page: Page) {
  return (await iconLinks(page)).sort()
}

test('/corvus links the Corvus mark and no site favicon', async ({ page }) => {
  const res = await page.goto('/corvus')
  expect(res?.status()).toBe(200)
  await expect
    .poll(() => sortedIconLinks(page))
    .toEqual([...CORVUS_ICONS].sort())

  for (const path of CORVUS_ICONS.map((entry) => entry.split(' ')[1])) {
    const icon = await page.request.get(path)
    expect(icon.status(), path).toBe(200)
    expect(icon.headers()['content-type']).toBe('image/png')
  }
})

for (const route of ['/', '/projects', ARTICLE_PATH]) {
  test(`${route} links the site favicon set and nothing else`, async ({
    page,
  }) => {
    const res = await page.goto(route)
    if (route === ARTICLE_PATH && res?.status() === 404) {
      if (process.env.CI) throw new Error(SKIP_REASON)
      test.skip(true, SKIP_REASON)
    }
    expect(res?.status()).toBe(200)
    await expect
      .poll(() => sortedIconLinks(page))
      .toEqual([...SITE_ICONS].sort())
  })
}

test('/admin/login links the site favicon.ico ahead of Payload’s favicons', async ({
  page,
}) => {
  const res = await page.goto('/admin/login')
  expect(res?.status()).toBe(200)
  // Payload's two favicons are bundled assets with hashed names, so only the
  // hash is left open: the dark mark first with no media query, then the
  // light mark for dark color schemes. The site ICO is matched exactly.
  await expect
    .poll(() => iconLinks(page))
    .toEqual([
      'icon /favicon.ico 48x48',
      expect.stringMatching(
        /^icon \/_next\/static\/\S+\/payload-favicon-dark\.[a-z0-9]+\.png 32x32$/,
      ),
      expect.stringMatching(
        /^icon \/_next\/static\/\S+\/payload-favicon-light\.[a-z0-9]+\.png 32x32 media=\(prefers-color-scheme: dark\)$/,
      ),
    ])
})

test('/favicon.ico is still served from its old URL', async ({ request }) => {
  const res = await request.get('/favicon.ico')
  expect(res.status()).toBe(200)
  expect((await res.body()).readUInt16LE(2)).toBe(1) // ICO type: icon
})
