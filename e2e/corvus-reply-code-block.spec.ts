import { expect, type Page, test } from '@playwright/test'

import { interactUntil } from './support/hydration'

/**
 * A Corvus reply's code block on a production build: its Download and Copy
 * buttons never cover its language label (#651).
 *
 * @remarks Tailwind builds only the classes it finds in this repository, and
 * it does not scan Streamdown's files, so a Streamdown class the app never
 * uses itself has no CSS. Streamdown 2.8.4 places the code block's actions
 * `absolute`, with the right inset utility at step 2; with no rule for that
 * utility the actions sat at the block's left edge, over the label, in both
 * themes. `src/styles/tailwind.css` generates it with `@source inline(…)`.
 * The class is not spelled out in this file on purpose: Tailwind reads this
 * file for class names too, and a mention here would build the rule itself,
 * so this check could never fail. jsdom lays nothing out, so only a real
 * browser can check the placement.
 *
 * `/api/ai/chat` is answered in the browser with one reply in the AI SDK's v1
 * UI-message-stream protocol, as in `corvus-reply-links.spec.ts`, so no model
 * or key is involved.
 */

const REPLY = ['Run it with:', '', '```sh', 'pnpm test', '```'].join('\n')

/** One assistant reply, framed as `/api/ai/chat` streams it. */
function replyBody(markdown: string): string {
  const frames = [
    { type: 'start' },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: markdown },
    { type: 'text-end', id: 't1' },
    { type: 'finish' },
  ]
  return `${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`
}

async function openReply(page: Page): Promise<void> {
  await page.route('**/api/ai/chat', async (route) => {
    await route.fulfill({
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
      },
      body: replyBody(REPLY),
    })
  })
  await page.goto('/corvus')
  const input = page.getByRole('textbox', { name: 'Message Corvus' })
  await expect(input).toBeVisible()
  await interactUntil(async () => {
    await page.getByRole('button', { name: /send/i }).click()
    await expect(input).toBeFocused({ timeout: 1000 })
  })
  await input.fill('How do I run the tests?')
  await page.getByRole('button', { name: /send/i }).click()
}

for (const theme of ['light', 'dark'] as const) {
  test(`the code block's actions sit clear of its language label (${theme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme })
    await page.addInitScript((t) => localStorage.setItem('theme', t), theme)
    await openReply(page)
    // The theme really landed: next-themes puts `dark` on <html> in dark only.
    if (theme === 'dark')
      await expect(page.locator('html')).toHaveClass(/\bdark\b/)
    else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)

    const block = page.locator('[data-streamdown="code-block"]').last()
    const label = block.locator('[data-streamdown="code-block-header"] span')
    const actions = block.locator('[data-streamdown="code-block-actions"]')
    await expect(label).toHaveText('sh')
    await expect(actions).toBeVisible()

    const labelBox = (await label.boundingBox())!
    const actionsBox = (await actions.boundingBox())!
    const blockBox = (await block.boundingBox())!
    // The actions start to the right of the label's end, and end inside the
    // block's right edge.
    expect(actionsBox.x).toBeGreaterThan(labelBox.x + labelBox.width)
    expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(
      blockBox.x + blockBox.width,
    )
  })
}
