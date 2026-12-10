import { expect, test } from '@playwright/test'

/**
 * A project's case study at `/projects/<slug>` (#582), against the seeded
 * `CASE_STUDY_PROJECT` (`scripts/lib/e2e-seed-content.ts`).
 *
 * @remarks Pins the reader-facing acceptance the unit tests cannot see: the
 * `/projects` card leads to the case study, and the page renders its title,
 * body and fact links without horizontal scroll at 320 px, 375 px and desktop
 * widths in both themes. Axe runs over the same route in `a11y.spec.ts`.
 */
const SLUG = 'e2e-case-study-project'
const TITLE = 'Case study fixture project'

test('the /projects card for a project with a case study leads to it', async ({
  page,
}) => {
  await page.goto('/projects')
  const card = page.getByRole('link', { name: new RegExp(TITLE) })
  await expect(card).toHaveAttribute('href', `/projects/${SLUG}`)
  await expect(page.getByText('Read the case study').first()).toBeVisible()

  await card.click()
  await expect(page).toHaveURL(new RegExp(`/projects/${SLUG}$`))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(TITLE)
})

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 375, 1280]) {
    test(`renders the case study at ${width}px (${theme}) without horizontal scroll`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await page.setViewportSize({ width, height: 900 })
      await page.goto(`/projects/${SLUG}`)

      await expect(page.getByRole('heading', { level: 1 })).toHaveText(TITLE)
      await expect(page.getByText('What the fixture shipped')).toBeVisible()
      await expect(
        page.getByRole('link', { name: /brandonperfetti\/bp-portfolio/ }),
      ).toBeVisible()

      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      )
      expect(overflow).toBeLessThanOrEqual(0)
    })
  }
}

test('a project without a case study has no page', async ({ page }) => {
  const response = await page.goto('/projects/e2e-pagination-project-01')
  expect(response?.status()).toBe(404)
})
