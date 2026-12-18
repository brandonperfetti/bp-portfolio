import { expect, type Page, type Request, test } from '@playwright/test'

import { interactUntil } from './support/hydration'

/**
 * Corvus reply links on a real production build, through Next's real router
 * (#626 standards review).
 *
 * @remarks The component suite (`CorvusChat.linkSafety.test.tsx`) mocks
 * `next/navigation` and checks every pushed string against a hand-written
 * model of Next's fallback. `CorvusReplyLink` calls `router.push` itself, so
 * Next's own `push` (base path, trailing-slash handling, and the hard
 * navigation that can load the server's response URL) only runs here.
 *
 * `/api/ai/chat` is answered in the browser with one hand-built reply in the
 * AI SDK's v1 UI-message-stream protocol, the same frames
 * `CorvusChat.stories.tsx` streams, so no model or key is involved and the
 * reply is parsed and rendered by the real `useChat` and Streamdown.
 *
 * Nothing here may reach `evil.example`: every request to it is aborted in
 * the browser and recorded, and so is every top-level navigation off the
 * app's origin after the reply has rendered. Either fails the test.
 */

/** The reply: internal links first, then the hostile forms #626 found. */
const REPLY = [
  'Internal links:',
  '',
  '- [internal tech](/tech)',
  '- [internal tech slash](/tech/)',
  '- [internal query](?q=1)',
  '- [internal fragment](#top)',
  '- [internal query fragment](/tech?x=1#y)',
  '',
  'Hostile links:',
  '',
  // Raw HTML keeps the href exactly as written; Markdown would percent-encode
  // a backslash before any rehype plugin runs (docs/AI.md § No
  // `rehype-harden`).
  '<p><a href="/.//evil.example/x">hostile dot segment</a></p>',
  '',
  '<p><a href="/&#9;/evil.example/x">hostile entity tab</a></p>',
  '',
  '<p><a href="//evil.example/x">hostile protocol relative</a></p>',
  '',
  '<p><a href="/\\evil.example/x">hostile backslash</a></p>',
  '',
  '[hostile markdown protocol relative](//evil.example/x)',
].join('\n')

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

/** Is this URL on the host every hostile link points at? */
function isEvil(url: URL): boolean {
  return (
    url.hostname === 'evil.example' || url.hostname.endsWith('.evil.example')
  )
}

/**
 * Off-origin traffic seen during one test. `armed` turns on the navigation
 * and new-page checks once the reply is on screen, so whatever the page does on its own
 * first load (a third-party sign-in handshake in CI) is not counted.
 */
interface OffOrigin {
  evil: string[]
  navigations: string[]
  /** Pages opened after arming, to any host: no case here opens one. */
  popups: string[]
  armed: boolean
}

async function guardOffOrigin(page: Page, origin: string): Promise<OffOrigin> {
  const seen: OffOrigin = {
    evil: [],
    navigations: [],
    popups: [],
    armed: false,
  }

  // Aborted before DNS or a connection, so the test never touches the network
  // for it, and recorded so the attempt still fails the test.
  await page.context().route(
    (url) => isEvil(url),
    async (route) => {
      seen.evil.push(route.request().url())
      await route.abort('blockedbyclient')
    },
  )

  page.context().on('request', (request: Request) => {
    const url = new URL(request.url())
    if (isEvil(url)) seen.evil.push(request.url())
    if (
      seen.armed &&
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame() &&
      url.origin !== origin
    ) {
      seen.navigations.push(request.url())
    }
  })

  // A new tab to a host other than evil.example would leave the original page
  // where it was and slip past both checks above, so any page opened once the
  // guard is armed fails the test.
  page.context().on('page', (opened: Page) => {
    if (seen.armed) seen.popups.push(opened.url() || 'about:blank')
  })

  return seen
}

/** Open `/corvus` and get the stubbed reply on screen. */
async function openReply(page: Page): Promise<void> {
  let chatRequests = 0
  await page.route('**/api/ai/chat', async (route) => {
    chatRequests += 1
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

  // Wait out hydration with an idempotent interaction first (an empty submit
  // refocuses the composer, as in `ui-regression.spec.ts`), so the real send
  // below is made once.
  await interactUntil(async () => {
    await page.getByRole('button', { name: /send/i }).click()
    await expect(input).toBeFocused({ timeout: 1000 })
  })

  await input.fill('Show me the links.')
  await page.getByRole('button', { name: /send/i }).click()
  await expect(
    page.getByRole('link', { name: 'internal tech', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText('hostile markdown protocol relative'),
  ).toBeVisible()
  expect(chatRequests).toBe(1)
}

test.describe('Corvus reply links through the real Next router (#626)', () => {
  let origin: string
  let seen: OffOrigin

  test.beforeEach(async ({ page, baseURL }) => {
    origin = new URL(baseURL ?? 'http://127.0.0.1:6001').origin
    seen = await guardOffOrigin(page, origin)
  })

  test.afterEach(() => {
    expect(seen.evil, 'no request may reach evil.example').toEqual([])
    expect(
      seen.navigations,
      'no top-level navigation may leave the app origin',
    ).toEqual([])
    expect(seen.popups, 'no click may open a new page').toEqual([])
  })

  // Where each internal link lands after Next's own `push`, measured on a
  // production build (Next 16.4.6, 2026-12-17), not assumed.
  const INTERNAL: Array<[string, string, string]> = [
    ['internal tech', '/tech', '/tech'],
    ['internal tech slash', '/tech/', '/tech'],
    ['internal query', '?q=1', '/corvus?q=1'],
    ['internal fragment', '#top', '/corvus#top'],
    ['internal query fragment', '/tech?x=1#y', '/tech?x=1#y'],
  ]

  for (const [name, href, landing] of INTERNAL) {
    test(`${href} stays on the app origin and lands on ${landing}`, async ({
      page,
    }) => {
      await openReply(page)

      const link = page.getByRole('link', { name, exact: true })
      await expect(link).toHaveAttribute('data-corvus-link', 'internal')
      await expect(link).not.toHaveAttribute('target', /./)

      // A marker on the window survives a client-side `router.push` and is
      // lost on a document load, so the landing below is proven to come from
      // Next's router, not from the browser following an anchor natively.
      await page.evaluate(() => {
        ;(window as Window & { __corvusSpa?: true }).__corvusSpa = true
      })

      seen.armed = true
      await link.click()

      await expect
        .poll(() => {
          const url = new URL(page.url())
          return url.href.slice(url.origin.length)
        })
        .toBe(landing)
      expect(new URL(page.url()).origin).toBe(origin)
      expect(
        await page.evaluate(
          () => (window as Window & { __corvusSpa?: true }).__corvusSpa,
        ),
        'the landing came from a client-side push, not a document load',
      ).toBe(true)
    })
  }

  const HOSTILE = [
    'hostile dot segment',
    'hostile entity tab',
    'hostile protocol relative',
    'hostile backslash',
    'hostile markdown protocol relative',
  ]

  for (const name of HOSTILE) {
    test(`${name} renders no anchor, confirms and does not navigate`, async ({
      page,
    }) => {
      await openReply(page)
      const before = page.url()

      let navigated = false
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) navigated = true
      })
      seen.armed = true

      // Clicked by its text, whatever it renders as, so a regression that
      // makes it a live anchor is caught by where the click goes, not only by
      // the role check after it.
      await page.getByText(name, { exact: true }).click()

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await expect(dialog).toContainText('evil.example')
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(dialog).toBeHidden()

      // A push or a document load the click started would commit within this
      // window; one that starts later than 1.5 s after the cancel is not
      // caught here (the off-origin guard in afterEach still sees it if it
      // lands before the test ends).
      await page.waitForTimeout(1500)
      expect(page.url()).toBe(before)
      expect(navigated, 'the main frame did not navigate').toBe(false)

      await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0)
      const button = page.getByRole('button', { name, exact: true })
      await expect(button).toHaveAttribute('data-corvus-link', 'external')
    })
  }
})
