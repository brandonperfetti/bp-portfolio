import { expect, test, type Page } from '@playwright/test'

/**
 * Tab icons on a real `next start` (#574): `/corvus` links the Corvus mark and
 * nothing of the site favicon; `/`, `/projects` and a seeded article link the
 * site favicon set and nothing else.
 *
 * The unit tests pin each route's `icons` metadata; this proves what Next
 * actually renders after it merges the layout's and the page's metadata,
 * which is where the root `app/favicon.ico` used to be forced onto every
 * route. Links are read from the whole document, not only `<head>`: Next 16
 * streams a dynamic route's metadata into `<body>`, and browsers honour icon
 * links there.
 *
 * The article is the seeded `POSTS` fixture (`scripts/seed-e2e.ts`); as in
 * `article-discovery.spec.ts`, a missing fixture fails under `CI` and skips
 * otherwise.
 */

const ARTICLE_PATH = '/articles/react-server-components-in-practice'

const SITE_ICONS = [
  'icon /favicon.ico',
  'icon /assets/favicons/favicon-32x32.png',
  'icon /assets/favicons/favicon-16x16.png',
  'apple-touch-icon /assets/favicons/apple-touch-icon.png',
]

const CORVUS_ICONS = [
  'icon /assets/favicons/corvus/favicon-32x32.png',
  'icon /assets/favicons/corvus/favicon-16x16.png',
  'apple-touch-icon /assets/favicons/corvus/apple-touch-icon.png',
]

const SKIP_REASON =
  'route-icons: seeded e2e article absent (run `pnpm seed:e2e`); the article case proves nothing.'

/** Every icon link in the document as `"<rel> <path>"`, sorted. */
async function iconLinks(page: Page) {
  return page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLLinkElement>(
        'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]',
      ),
    )
      .map((link) => `${link.rel} ${new URL(link.href).pathname}`)
      .sort(),
  )
}

test('/corvus links the Corvus mark and no site favicon', async ({ page }) => {
  const res = await page.goto('/corvus')
  expect(res?.status()).toBe(200)
  await expect.poll(() => iconLinks(page)).toEqual([...CORVUS_ICONS].sort())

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
    await expect.poll(() => iconLinks(page)).toEqual([...SITE_ICONS].sort())
  })
}

test('/favicon.ico is still served from its old URL', async ({ request }) => {
  const res = await request.get('/favicon.ico')
  expect(res.status()).toBe(200)
  expect((await res.body()).readUInt16LE(2)).toBe(1) // ICO type: icon
})
