import { expect, test } from '@playwright/test'

/**
 * An article's related articles are real links in the server HTML (#219).
 *
 * @remarks The ticket exists because a crawler that runs no JavaScript found
 * almost no internal links to articles. So the first case reads the raw
 * response body, with no browser at all, and the second loads the page with
 * JavaScript off and follows a link. Both rest on the `pnpm seed:e2e` relation
 * (`scripts/lib/e2e-seed-content.ts`, `relatedSlugs`). Under `CI` a missing
 * fixture fails rather than skips, as `article-discovery.spec.ts` does.
 */

const SOURCE = '/articles/react-server-components-in-practice'
const RELATED = [
  {
    href: '/articles/product-minded-engineering',
    title: 'Product-minded engineering',
  },
  {
    href: '/articles/shipping-reliable-software',
    title: 'Shipping reliable software with small, focused changes',
  },
]
/** A seeded post with nothing picked. */
const UNRELATED = '/articles/e2e-pagination-01'

const SKIP_REASON =
  'related-articles: seeded related posts absent (run `pnpm seed:e2e`); this run proves nothing about the section.'

const skipUnlessSeeded = (seeded: boolean) => {
  if (seeded) return
  if (process.env.CI) throw new Error(SKIP_REASON)
  test.skip(true, SKIP_REASON)
}

/**
 * A 404 means the fixture is not seeded; any other failed status is a broken
 * page and fails here, so a 500 can never turn into a skip (`docs/TESTING.md`,
 * #205).
 */
const assertLoadedUnlessAbsent = (status: number) => {
  skipUnlessSeeded(status !== 404)
  expect(status, 'article response status').toBe(200)
}

test('the server HTML carries each related article as an anchor, in order', async ({
  request,
}) => {
  const response = await request.get(SOURCE)
  assertLoadedUnlessAbsent(response.status())
  const html = await response.text()
  skipUnlessSeeded(html.includes('Related articles'))

  const positions = RELATED.map(({ href }) => html.indexOf(`href="${href}"`))
  for (const position of positions) expect(position).toBeGreaterThan(-1)
  expect(positions[0]).toBeLessThan(positions[1])
})

test('an article with nothing picked has no related section', async ({
  request,
}) => {
  const response = await request.get(UNRELATED)
  assertLoadedUnlessAbsent(response.status())
  expect(await response.text()).not.toContain('Related articles')
})

test.describe('with JavaScript off', () => {
  test.use({ javaScriptEnabled: false })

  test('a related card is a link a reader can follow', async ({ page }) => {
    const response = await page.goto(SOURCE)
    assertLoadedUnlessAbsent(response?.status() ?? 0)
    const section = page.locator('[data-related-articles]')
    skipUnlessSeeded((await section.count()) > 0)

    await expect(
      section.getByRole('heading', { level: 2, name: 'Related articles' }),
    ).toBeVisible()
    const first = section.getByRole('link', {
      name: `Read article: ${RELATED[0].title}`,
    })
    await expect(first).toHaveAttribute('href', RELATED[0].href)

    await first.click()
    await expect(page).toHaveURL(new RegExp(`${RELATED[0].href}$`))
    // The document title, not the h1: the headline animates in with
    // JavaScript, and this case is about the link, not the animation.
    await expect(page).toHaveTitle(RELATED[0].title)
  })
})
