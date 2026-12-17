import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CorvusChat from '@/components/CorvusChat'

/**
 * #144 then #158 — what a link in a Corvus reply actually is, and what a
 * click on it actually does.
 *
 * @remarks Deliberately the ONE Corvus suite that does not mock `streamdown`.
 * `CorvusChat.test.tsx` stubs it to a plain `<div>` so the composer tests stay
 * fast, but this behaviour is a negotiation with streamdown's own renderer:
 * the point is whether OUR link component is the one that mounts. Stubbing
 * the library out would assert nothing.
 *
 * #144 kept streamdown's `linkSafety` and used `onLinkCheck` to skip the modal
 * for internal links. That fixed the modal and left the rest: streamdown's
 * guarded link is a `<button>` in every branch, and an approved click ran
 * `window.open(href, '_blank', 'noreferrer')` — so `/tech` was neither an
 * inspectable anchor nor a same-tab navigation
 * `[measured, prod 2026-09-04, #158]`.
 *
 * #158 replaces the link component instead (`components.a`). Brandon's rule:
 * **internal links navigate in the same tab; only external links open a new
 * tab and keep the confirmation.** So the assertions below moved with it —
 * internal now asserts an `href` and a `router.push`, external still asserts
 * a confirmation and no navigation.
 */

type ChatState = {
  messages: Array<{
    id: string
    role: 'user' | 'assistant'
    parts: Array<{ type: 'text'; text: string }>
  }>
  sendMessage: ReturnType<typeof vi.fn>
  status: 'ready' | 'submitted' | 'streaming' | 'error'
  error?: Error
}

const chatState: ChatState = {
  messages: [],
  sendMessage: vi.fn(),
  status: 'ready',
  error: undefined,
}

vi.mock('@ai-sdk/react', () => ({
  useChat: () => chatState,
}))
vi.mock('ai', () => ({
  DefaultChatTransport: vi.fn(),
}))
const push = vi.fn()

/**
 * A hand-written model of where Next 16.4.6 sends a `router.push` argument,
 * read from its source: resolved against the page; another origin is a
 * document load of `url.href`; on the same origin, a fallback document load
 * `location.assign`s `pathname + search + hash`, which the browser parses
 * AGAIN (`app-router-instance.js`, `app-router-state.js`
 * `completeHardNavigation`, `app-router.js`). The second parse is the one a
 * `//` pathname escapes through. The test's own oracle; the same one
 * `src/lib/ai/linkSafety.test.ts` uses. `next/navigation` is mocked here, so
 * Next's real `push` never runs in this file; `e2e/corvus-reply-links.spec.ts`
 * is where it does (#626 standards review).
 */
function nextFallbackDestination(pushArg: string, page: string): URL {
  const url = new URL(pushArg, page)
  if (url.origin !== new URL(page).origin) return url
  return new URL(url.pathname + url.search + url.hash, page)
}
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/lib/motion/usePrefersReducedMotion', () => ({
  usePrefersReducedMotion: () => true,
}))

const assistantMessage = (id: string, text: string) => ({
  id,
  role: 'assistant' as const,
  parts: [{ type: 'text' as const, text }],
})

const ORIGINAL_SITE_URL = process.env.NEXT_PUBLIC_SITE_URL

/** The confirmation dialog, identified by its heading (copy unchanged). */
const externalModal = () => screen.queryByText('Open external link?')

let openSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  process.env.NEXT_PUBLIC_SITE_URL = 'https://example-site.test'
  chatState.messages = []
  chatState.sendMessage = vi.fn()
  chatState.status = 'ready'
  chatState.error = undefined
  Element.prototype.scrollTo = vi.fn()
  openSpy = vi.fn()
  push.mockClear()
  vi.stubGlobal('open', openSpy)
})

afterEach(() => {
  // #626 re-review: every string any test in this file handed the router,
  // followed through the model of Next above, stays on the page's origin.
  for (const [arg] of push.mock.calls) {
    expect(typeof arg).toBe('string')
    expect(String(arg)).toMatch(/^(?:\/(?![/\\])|[?#])/)
    expect(
      nextFallbackDestination(String(arg), window.location.href).origin,
    ).toBe(window.location.origin)
  }
  vi.unstubAllGlobals()
  if (ORIGINAL_SITE_URL === undefined) {
    delete process.env.NEXT_PUBLIC_SITE_URL
  } else {
    process.env.NEXT_PUBLIC_SITE_URL = ORIGINAL_SITE_URL
  }
})

describe('CorvusChat internal citations (#158 AC1)', () => {
  it('renders a site-relative citation as a real anchor with its href', () => {
    chatState.messages = [
      assistantMessage(
        'a1',
        'His stack is on the [tech page](/tech).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    // The #158 defect in one assertion: this used to be a `<button>` with the
    // href locked inside a click handler, so it could not be inspected,
    // hovered for a status-bar preview, middle-clicked, or copied.
    const link = screen.getByRole('link', { name: 'tech page' })
    expect(link.getAttribute('href')).toBe('/tech')
  })

  it('navigates in-app, in the SAME TAB, with no confirmation', async () => {
    chatState.messages = [
      assistantMessage(
        'a2',
        'His stack is on the [tech page](/tech).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('link', { name: 'tech page' }))

    expect(externalModal()).toBeNull()
    expect(push).toHaveBeenCalledWith('/tech')
    // Brandon's rule, asserted as the negative it actually is: no new tab.
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('treats an absolute link on the site host as internal', async () => {
    chatState.messages = [
      assistantMessage(
        'a3',
        'See [the tech page](https://example-site.test/tech).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)
    // jsdom has no navigation; stop the document load after React has seen
    // the click.
    const stopNavigation = (event: Event) => event.preventDefault()
    window.addEventListener('click', stopNavigation)

    try {
      const link = screen.getByRole('link', { name: 'the tech page' })
      expect(link.getAttribute('href')).toBe('https://example-site.test/tech')
      await userEvent.click(link)
    } finally {
      window.removeEventListener('click', stopNavigation)
    }

    // The configured site from this page's origin is another internal origin:
    // a same-tab document load of the absolute URL, with no confirmation, and
    // the router never sees it (#626 re-review).
    expect(externalModal()).toBeNull()
    expect(push).not.toHaveBeenCalled()
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('leaves a modified click to the browser, so open-in-new-tab still works', async () => {
    chatState.messages = [
      assistantMessage(
        'a4',
        'His stack is on the [tech page](/tech).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    // `fireEvent`, not `userEvent`: each bare `userEvent.click` call builds a
    // fresh session, so a modifier held by a previous `userEvent.keyboard`
    // call is not carried into it — the click would arrive unmodified and the
    // assertion below would pass vacuously.
    fireEvent.click(screen.getByRole('link', { name: 'tech page' }), {
      metaKey: true,
    })

    // The router must NOT swallow it — a real `href` plus a default-action
    // click is what makes ⌘-click mean what the visitor expects.
    expect(push).not.toHaveBeenCalled()
  })
})

describe('CorvusChat external links (#158 AC2)', () => {
  it('still confirms an off-site link, and does not navigate first', async () => {
    chatState.messages = [
      assistantMessage(
        'b1',
        'The docs are at [Vercel](https://vercel.com/docs).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))

    expect(externalModal()).not.toBeNull()
    expect(openSpy).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('shows the confirmation naming only the off-site URL', async () => {
    chatState.messages = [
      assistantMessage(
        'b2',
        'Both: [tech](/tech) and [Vercel](https://vercel.com/docs).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))

    // Copy carried over verbatim from streamdown's modal: it was already
    // accurate for a genuinely off-site page, and #158 is not a redesign.
    expect(
      screen.getByText("You're about to visit an external website."),
    ).toBeTruthy()
    expect(screen.getByText('https://vercel.com/docs')).toBeTruthy()
    // The resolved host, named on its own (#626 re-review).
    expect(screen.getByText('vercel.com')).toBeTruthy()
    // The internal citation beside it is an anchor, and never named here.
    expect(screen.queryByText('/tech')).toBeNull()
  })

  it('opens the off-site link in a new tab only after confirmation', async () => {
    chatState.messages = [
      assistantMessage(
        'b3',
        'The docs are at [Vercel](https://vercel.com/docs).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Open link' }))

    expect(openSpy).toHaveBeenCalledWith(
      'https://vercel.com/docs',
      '_blank',
      'noopener,noreferrer',
    )
    expect(externalModal()).toBeNull()
  })

  it('cancelling neither navigates nor leaves the dialog open', async () => {
    chatState.messages = [
      assistantMessage(
        'b4',
        'The docs are at [Vercel](https://vercel.com/docs).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(openSpy).not.toHaveBeenCalled()
    expect(externalModal()).toBeNull()
  })
})

/**
 * #158 AC3, a11y half. streamdown's own modal put `role="button"` on the
 * backdrop and `role="presentation"` on the panel, moved focus nowhere, and
 * had no accessible name. The replacement is a real dialog; these assertions
 * are the floor it may not drop below.
 *
 * ## These assert the requirement, not the mechanism
 *
 * The dialog is the shadcn `Dialog` primitive since #169, so what is pinned
 * here is what a visitor needs — the chat surface unreachable while the modal
 * is open, focus back on the originating link after it closes — and not the
 * attribute a particular implementation happens to use. Three assertions used
 * to read `hasAttribute('inert')`, which pinned a hand-rolled effect; they now
 * read through Radix's `aria-hidden` sweep, and would keep passing if the
 * primitive changed how it hides the page again.
 *
 * The restore is asynchronous — `FocusScope`'s cleanup defers it into a
 * `setTimeout(…, 0)` — so those two assertions `waitFor` rather than reading
 * `activeElement` on the tick after close.
 *
 * The **browser tier is still the stronger proof**: the
 * `ExternalLinkConfirmation` story in `CorvusChat.stories.tsx` closes the
 * dialog by Escape and by Cancel in real Chromium, with a real focus model.
 * jsdom agrees with it today, which it did not while the restore was
 * hand-rolled inside an `inert` subtree jsdom does not model
 * `[measured by review, 2026-09-04]`.
 */
describe('CorvusChat confirmation dialog a11y (#158 AC3)', () => {
  const openConfirmation = async () => {
    chatState.messages = [
      assistantMessage(
        'c1',
        'The docs are at [Vercel](https://vercel.com/docs).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)
    await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))
  }

  it('is an accessibly-named modal dialog', async () => {
    await openConfirmation()

    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog).toHaveAccessibleName('Open external link?')
  })

  it('moves focus onto the confirming action when it opens', async () => {
    await openConfirmation()

    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Open link' }),
    )
  })

  it('traps Tab: from the last focusable back to the first', async () => {
    await openConfirmation()

    const dialog = screen.getByRole('dialog')
    const focusables = [...dialog.querySelectorAll<HTMLElement>('button')]
    // Sanity: the trap is only meaningful over more than one control, and a
    // wrong count here would make the cycling assertions below vacuous.
    expect(focusables.length).toBeGreaterThan(1)
    const first = focusables[0]
    const last = focusables[focusables.length - 1]

    last.focus()
    await userEvent.tab()

    expect(document.activeElement).toBe(first)
  })

  it('traps Shift+Tab: from the first focusable back to the last', async () => {
    await openConfirmation()

    const dialog = screen.getByRole('dialog')
    const focusables = [...dialog.querySelectorAll<HTMLElement>('button')]
    const first = focusables[0]
    const last = focusables[focusables.length - 1]

    first.focus()
    await userEvent.tab({ shift: true })

    expect(document.activeElement).toBe(last)
  })

  it('makes the chat surface behind it unreachable while open', async () => {
    // `docs/ACCESSIBILITY.md`: overlays trap and restore focus. A Tab trap
    // alone shuts only the keyboard door — the composer, the mic and every
    // citation must also leave a screen reader's virtual cursor.
    //
    // The REQUIREMENT is asserted here, not the mechanism (#169). This used to
    // read `surface.hasAttribute('inert')`, which pinned the hand-rolled
    // effect that set it. `DialogContent` now owns this: Radix's `hideOthers`
    // marks the portal's body-level siblings `aria-hidden`, so the card is
    // covered by an `aria-hidden` ancestor rather than carrying an attribute
    // of its own. Either way the surface is out of the accessibility tree,
    // which is the thing the visitor needs — so this asserts unreachability
    // and lets the primitive choose how.
    await openConfirmation()

    const surface = document.querySelector('[data-slot="chat-card"]')
    // Non-null FIRST: `surface?.closest(…)` on a missing surface is
    // `undefined`, which passes `.not.toBeNull()` vacuously.
    expect(surface).not.toBeNull()
    expect(surface?.closest('[aria-hidden="true"]')).not.toBeNull()
    // The composer is behind it, so it is hidden too — asserted through the
    // surface rather than by tabbing, which the trap above already covers.
    expect(surface?.contains(screen.getByLabelText('Message Corvus'))).toBe(
      true,
    )
  })

  it('gives the surface back when the dialog closes', async () => {
    await openConfirmation()
    await userEvent.keyboard('{Escape}')

    // Non-null FIRST, so this asserts "present and no longer hidden" rather
    // than being satisfied by a surface that vanished.
    const surface = document.querySelector('[data-slot="chat-card"]')
    expect(surface).not.toBeNull()
    expect(surface?.closest('[aria-hidden="true"]')).toBeNull()
  })

  /**
   * Several chat cards on one page, which is routine — the Storybook autodocs
   * page renders every `AI/CorvusChat` story at once.
   *
   * @remarks Written for a `document.querySelector` bug in the hand-rolled
   * `inert` effect (CodeRabbit on #179): it marked whichever card mounted
   * earliest, so the card that OWNED the open modal stayed reachable behind
   * it while an unrelated card froze. #169 deleted that effect, and with it
   * the class of bug — Radix does not query for cards at all. What survives
   * is the requirement underneath it: with a modal open, NO chat surface on
   * the page is reachable, and every one of them comes back on close. Hiding
   * all of them is correct modal behaviour rather than the old over-reach;
   * the old defect was that the owning card was simultaneously left
   * reachable, which cannot happen under the primitive.
   */
  it('takes every chat surface on the page out of reach, and gives them all back', async () => {
    chatState.messages = [
      assistantMessage(
        'c2',
        'The docs are at [Vercel](https://vercel.com/docs).',
      ) as ChatState['messages'][number],
    ]
    // Two independent mounts, as an autodocs page produces.
    render(
      <div>
        <CorvusChat />
        <CorvusChat />
      </div>,
    )

    const cards = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="chat-card"]'),
    ]
    expect(cards).toHaveLength(2)

    // Open from the link in the SECOND card, so "first in the document" and
    // "the one that owns this dialog" are different nodes.
    const triggers = screen.getAllByRole('button', { name: 'Vercel' })
    expect(triggers).toHaveLength(2)
    expect(cards[1].contains(triggers[1])).toBe(true)
    await userEvent.click(triggers[1])

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(cards[1].closest('[aria-hidden="true"]')).not.toBeNull()
    expect(cards[0].closest('[aria-hidden="true"]')).not.toBeNull()

    // And the close gives every one of them back — including the card that
    // never owned the dialog, which is what a leaked hide would strand.
    await userEvent.keyboard('{Escape}')
    expect(cards[1].closest('[aria-hidden="true"]')).toBeNull()
    expect(cards[0].closest('[aria-hidden="true"]')).toBeNull()
  })

  it('renders outside the chat card, so hiding the page cannot swallow it', async () => {
    // The dialog lives inside the chat card in the React tree; `DialogPortal`
    // renders it into `document.body`, which is what lets Radix hide
    // everything behind the modal without hiding the modal too.
    await openConfirmation()

    const surface = document.querySelector('[data-slot="chat-card"]')
    expect(surface?.contains(screen.getByRole('dialog'))).toBe(false)
  })

  it('closes on Escape and returns focus to the link that opened it', async () => {
    // The restore is the PRIMITIVE's now (#169), and it is asynchronous:
    // Radix's `FocusScope` cleanup defers `focus(previouslyFocusedElement)`
    // into a `setTimeout(…, 0)`
    // (`@radix-ui/react-focus-scope/dist/index.mjs`), so a bare assertion on
    // the tick after Escape sees `<body>` and the `waitFor` is load-bearing
    // rather than defensive — it is what lets jsdom observe a restore this
    // suite used to observe only because the component did it synchronously
    // in an effect cleanup.
    await openConfirmation()

    await userEvent.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Vercel' }),
      ),
    )
  })

  it('restores focus after Cancel too, not only after Escape', async () => {
    // All four close paths (Escape, Cancel, Confirm, backdrop) route through
    // one `close()` and therefore through one unmount, so this is the cheap
    // check that the shared path is the shared path.
    await openConfirmation()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Vercel' }),
      ),
    )
  })
})

/**
 * #158 item (c). `mailto:`/`tel:` are not this site, so they keep a
 * confirmation — but #144's conservative choice was to show them the
 * "external website" copy, which `linkSafety.ts` documented as a known lie.
 * Owning the dialog is what makes telling the truth free.
 */
describe('CorvusChat hand-off schemes (#158 item c)', () => {
  it('tells a visitor a mailto: opens their email app', async () => {
    chatState.messages = [
      assistantMessage(
        'd1',
        'Write to [Brandon](mailto:brandon@example-site.test).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'Brandon' }))

    expect(screen.getByText('Open your email app?')).toBeTruthy()
    expect(externalModal()).toBeNull()
  })

  it('hands a mailto: off in place rather than opening an empty tab', async () => {
    chatState.messages = [
      assistantMessage(
        'd2',
        'Write to [Brandon](mailto:brandon@example-site.test).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'Brandon' }))
    await userEvent.click(
      screen.getByRole('button', { name: 'Open email app' }),
    )

    expect(openSpy).toHaveBeenCalledWith(
      'mailto:brandon@example-site.test',
      '_self',
    )
  })

  it('tells a visitor a tel: starts a call', async () => {
    chatState.messages = [
      assistantMessage(
        'd3',
        'Call [the office](tel:+15550100).',
      ) as ChatState['messages'][number],
    ]
    render(<CorvusChat />)

    await userEvent.click(screen.getByRole('button', { name: 'the office' }))

    expect(screen.getByText('Start a phone call?')).toBeTruthy()
  })
})

/** Render one assistant reply, streaming or finished. */
function renderReply(text: string, status: ChatState['status'] = 'ready') {
  chatState.messages = [
    assistantMessage('r1', text) as ChatState['messages'][number],
  ]
  chatState.status = status
  return render(<CorvusChat />)
}

/** The reply's rendered markdown. */
const replyBody = () => {
  const body = document.querySelector('.corvus-markdown')
  if (!body) throw new Error('Expected a rendered reply')
  return body
}

/**
 * #626. Streamdown 2.5.0's default rehype pipeline ends in `rehype-harden`,
 * which ran before `components.a` and decided some links itself: an
 * unfinished link became `<text> [blocked]` while a reply streamed, a
 * finished `javascript:` link became `this [blocked]`, `//host/path` lost its
 * host and became the internal `/path`, and every allowed link gained
 * `target="_blank"`. Brandon's decision (2026-12-17): drop harden, keep
 * sanitize, and let `resolveCorvusLink` decide every link.
 */
describe('CorvusChat reply links without rehype-harden (#626)', () => {
  it('shows an unfinished link as plain text while the reply streams', () => {
    renderReply('Start with **About** and [the proj', 'streaming')

    expect(replyBody().textContent).not.toContain('[blocked]')
    expect(replyBody().textContent).toContain('the proj')
    expect(replyBody().querySelector('a')).toBeNull()
    expect(replyBody().querySelector('[title^="Blocked URL"]')).toBeNull()
  })

  it('shows a link whose address is half-streamed as plain text', () => {
    renderReply('Start with [the projects page](/pro', 'streaming')

    expect(replyBody().textContent).not.toContain('[blocked]')
    expect(replyBody().textContent).toContain('the projects page')
    expect(replyBody().querySelector('a')).toBeNull()
  })

  it('turns the same link into an internal anchor once it closes', () => {
    renderReply('Start with [the projects page](/projects). Done.')

    const link = screen.getByRole('link', { name: 'the projects page' })
    expect(link.getAttribute('href')).toBe('/projects')
    expect(link.getAttribute('data-corvus-link')).toBe('internal')
  })

  it('renders a finished javascript: link as text with no href and no [blocked]', () => {
    renderReply('Not [this](javascript:void0), please.')

    expect(replyBody().textContent).toContain('Not this, please.')
    expect(replyBody().textContent).not.toContain('[blocked]')
    expect(replyBody().querySelector('[href]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'this' })).toBeNull()
  })

  it.each([
    ['//example.test/path', 'far', 'Not [far](//example.test/path).'],
    // Raw HTML keeps the backslash as written. Markdown does not: see the
    // next test.
    [
      '/\\example.test/x',
      'slashed',
      'Not <a href="/\\example.test/x">slashed</a>.',
    ],
  ])(
    'hands %s to the link decision with its address intact, as an external link',
    async (href, name, markdown) => {
      renderReply(markdown)

      // Both resolve to another origin, so each keeps a confirmation instead
      // of becoming a same-tab anchor.
      expect(screen.queryByRole('link', { name })).toBeNull()
      const trigger = screen.getByRole('button', { name })
      expect(trigger.getAttribute('data-corvus-link')).toBe('external')

      // The dialog names, and Open link opens, the resolved URL and its host,
      // not the href as written (#626 re-review).
      const resolved = new URL(href, window.location.href)
      expect(resolved.host).toBe('example.test')
      await userEvent.click(trigger)
      expect(externalModal()).not.toBeNull()
      expect(screen.getByText(resolved.href)).toBeTruthy()
      expect(screen.getByText('example.test')).toBeTruthy()
      expect(screen.queryByText(href)).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Open link' }))
      expect(openSpy).toHaveBeenCalledWith(
        resolved.href,
        '_blank',
        'noopener,noreferrer',
      )
    },
  )

  it('keeps a markdown /\\host link on this site, as remark-rehype encodes it', () => {
    // remark-rehype percent-encodes the backslash when it builds the href
    // (`normalizeUri`), before any rehype plugin runs, so the link reaches
    // `resolveCorvusLink` as `/%5Cexample.test/x`. An encoded backslash is
    // no path separator: browsers resolve it to a path on this site, so it
    // is internal, as it was under harden.
    renderReply('Not [slashed](/\\example.test/x).')

    const link = screen.getByRole('link', { name: 'slashed' })
    expect(link.getAttribute('href')).toBe('/%5Cexample.test/x')
    expect(link.getAttribute('data-corvus-link')).toBe('internal')
    expect(link.hasAttribute('target')).toBe(false)
  })

  it('gives internal citations no target or rel of their own', () => {
    renderReply(
      'See [Uses](/uses), [top](#top) and [same host](https://example-site.test/tech).',
    )

    for (const [name, href] of [
      ['Uses', '/uses'],
      ['top', '#top'],
      ['same host', 'https://example-site.test/tech'],
    ]) {
      const link = screen.getByRole('link', { name })
      expect(link.getAttribute('href')).toBe(href)
      expect(link.getAttribute('data-corvus-link')).toBe('internal')
      expect(link.hasAttribute('target')).toBe(false)
      expect(link.hasAttribute('rel')).toBe(false)
    }
  })

  it('still sends an https link through the external confirmation', async () => {
    renderReply('The docs are at [Vercel](https://vercel.com/docs).')

    const trigger = screen.getByRole('button', { name: 'Vercel' })
    expect(trigger.getAttribute('data-corvus-link')).toBe('external')
    await userEvent.click(trigger)
    expect(externalModal()).not.toBeNull()
  })
})

/**
 * #626 review. With harden gone, raw HTML in a reply reaches
 * `resolveCorvusLink` with its `href` as written, and the browser's URL
 * parser strips ASCII tab and newline anywhere in it, plus leading and
 * trailing C0 controls and spaces, before it resolves. A raw-prefix check saw
 * `/<tab>/example.test/x` as a site path; the browser, and Next's router,
 * resolve it to `https://example.test/x`. Each case below is decided on the
 * URL the browser really resolves, and each internal link renders and
 * navigates to that resolved URL rather than the raw `href`.
 */
describe('CorvusChat reply links are decided on the resolved URL (#626 review)', () => {
  it.each([
    ['a tab entity after the first slash', '/&#9;/example.test/x'],
    ['an LF entity after the first slash', '/&#10;/example.test/x'],
    ['a literal tab after the first slash', '/\t/example.test/x'],
    ['a literal LF after the first slash', '/\n/example.test/x'],
    ['a literal CR after the first slash', '/\r/example.test/x'],
    ['a tab and an LF between the slashes', '/\t\n/example.test/x'],
    ['a tab between the slash and a backslash', '/\t\\example.test/x'],
    ['a tab entity before a backslash', '/&#9;\\example.test/x'],
    ['a leading space', ' //example.test/x'],
    ['a leading C0 control', '&#1;//example.test/x'],
  ])(
    'confirms a raw HTML link with %s, since it leaves the site',
    async (_label, href) => {
      renderReply(`Not <a href="${href}">far</a>.`)

      expect(screen.queryByRole('link', { name: 'far' })).toBeNull()
      expect(replyBody().querySelector('a[href]')).toBeNull()
      const trigger = screen.getByRole('button', { name: 'far' })
      expect(trigger.getAttribute('data-corvus-link')).toBe('external')

      await userEvent.click(trigger)
      expect(externalModal()).not.toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Open link' }))
      expect(push).not.toHaveBeenCalled()
      expect(openSpy).toHaveBeenCalledTimes(1)
      const [opened, target] = openSpy.mock.calls[0] ?? []
      // What the browser does with the string it is handed: another origin.
      expect(new URL(String(opened), window.location.href).host).toBe(
        'example.test',
      )
      expect(target).toBe('_blank')
    },
  )

  it('keeps a raw HTML %09 link on this site, as the parser leaves it encoded', async () => {
    // `%09` is an encoded tab inside a path segment, not a tab: the parser
    // does not strip it, so the URL resolves to a path on this site.
    expect(new URL('/%09/example.test/x', window.location.href).href).toBe(
      `${window.location.origin}/%09/example.test/x`,
    )
    renderReply('See <a href="/%09/example.test/x">here</a>.')

    const link = screen.getByRole('link', { name: 'here' })
    expect(link.getAttribute('data-corvus-link')).toBe('internal')
    expect(link.getAttribute('href')).toBe('/%09/example.test/x')

    await userEvent.click(link)
    expect(externalModal()).toBeNull()
    expect(push).toHaveBeenCalledWith('/%09/example.test/x')
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('renders and navigates to the resolved path, not the raw href', async () => {
    renderReply('See <a href="&#1;/uses/./../tech">the stack</a>.')

    const link = screen.getByRole('link', { name: 'the stack' })
    expect(link.getAttribute('data-corvus-link')).toBe('internal')
    expect(link.getAttribute('href')).toBe('/tech')

    await userEvent.click(link)
    expect(push).toHaveBeenCalledWith('/tech')
  })
})

/**
 * #626 re-review, blocking. A same-origin URL whose normalized pathname
 * starts with `//` is a path on this site, but a plain click used to hand it
 * to the router, and Next's full-page fallback strips the origin and
 * `location.assign`s the bare pathname, which reads as protocol-relative and
 * leaves the site. Now it is not internal: no anchor, no push, and the
 * external confirmation names where it resolves.
 */
describe('CorvusChat reply links with a // pathname (#626 re-review)', () => {
  it.each([
    ['a single-dot segment', '<a href="/.//example.test/x">far</a>'],
    ['a double-dot segment', '<a href="/..//example.test/x">far</a>'],
    ['a segment and a double dot', '<a href="/a/..//example.test/x">far</a>'],
    ['an encoded single dot', '<a href="/%2e//example.test/x">far</a>'],
    ['an encoded double dot', '<a href="/%2E%2E//example.test/x">far</a>'],
    ['a dot and a tab entity', '<a href="/.&#9;//example.test/x">far</a>'],
    ['a dot and an LF entity', '<a href="/.&#10;//example.test/x">far</a>'],
    ['a dot and a literal tab', '<a href="/.\t//example.test/x">far</a>'],
    ['a dot and a literal CRLF', '<a href="/.\r\n//example.test/x">far</a>'],
    [
      'a dot segment and a tab between slashes',
      '<a href="/./&#9;/example.test/x">far</a>',
    ],
    ['a dot and a backslash', '<a href="/.\\/example.test/x">far</a>'],
    [
      'a double dot and two backslashes',
      '<a href="/..\\\\example.test/x">far</a>',
    ],
    ['a leading C0 control', '<a href="&#1;/..//example.test/x">far</a>'],
    ['markdown', '[far](/.//example.test/x)'],
    ['markdown with a double dot', '[far](/..//example.test/x)'],
  ])('confirms a link with %s', async (_label, markup) => {
    renderReply(`Not ${markup}.`)

    expect(screen.queryByRole('link', { name: 'far' })).toBeNull()
    expect(replyBody().querySelector('a[href]')).toBeNull()
    const trigger = screen.getByRole('button', { name: 'far' })
    expect(trigger.getAttribute('data-corvus-link')).toBe('external')

    await userEvent.click(trigger)
    expect(externalModal()).not.toBeNull()
    expect(push).not.toHaveBeenCalled()
    // It really is the dangerous class: a URL on this site whose pathname
    // reads as another host once the origin is stripped.
    const resolved = `${window.location.origin}//example.test/x`
    expect(new URL(resolved).pathname).toBe('//example.test/x')
    expect(nextFallbackDestination(resolved, window.location.href).host).toBe(
      'example.test',
    )
    // The dialog names the resolved URL and its host, and opens that URL.
    expect(screen.getByText(resolved)).toBeTruthy()
    expect(screen.getByText(window.location.host)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Open link' }))
    expect(push).not.toHaveBeenCalled()
    expect(openSpy).toHaveBeenCalledWith(
      resolved,
      '_blank',
      'noopener,noreferrer',
    )
  })

  it('confirms a same-site link with userinfo', async () => {
    const href = `${window.location.protocol}//user@${window.location.host}/tech`
    renderReply(`Not [far](${href}).`)

    expect(screen.queryByRole('link', { name: 'far' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'far' }))
    expect(externalModal()).not.toBeNull()
    expect(push).not.toHaveBeenCalled()
  })

  it.each([
    ['/tech', '/tech'],
    ['/uses/../tech', '/tech'],
    ['&#1;/uses/./../tech', '/tech'],
    ['/%09/example.test/x', '/%09/example.test/x'],
    ['/./%2F/example.test/x', '/%2F/example.test/x'],
    ['/%5Cexample.test/x', '/%5Cexample.test/x'],
    ['/tech?', '/tech?'],
    ['/tech#', '/tech#'],
    ['#top', '#top'],
    ['#', '#'],
    ['?q=corvus', '?q=corvus'],
    ['?', '?'],
  ])(
    'pushes %j as %j, which Next cannot read as another origin',
    async (href, pushed) => {
      renderReply(`See <a href="${href}">here</a>.`)

      const link = screen.getByRole('link', { name: 'here' })
      expect(link.getAttribute('data-corvus-link')).toBe('internal')
      await userEvent.click(link)

      expect(externalModal()).toBeNull()
      expect(push).toHaveBeenCalledTimes(1)
      const arg = String(push.mock.calls[0]?.[0])
      expect(arg).toBe(pushed)
      // Followed through what Next does with it: one `/`, `?` or `#` first,
      // and the destination is the origin it was classified on.
      expect(arg.startsWith('//')).toBe(false)
      expect(new URL(arg, window.location.href).origin).toBe(
        window.location.origin,
      )
      expect(nextFallbackDestination(arg, window.location.href).origin).toBe(
        window.location.origin,
      )
    },
  )

  it('pushes a same-origin absolute link as its path', async () => {
    renderReply(`See <a href="${window.location.origin}/tech?">here</a>.`)

    await userEvent.click(screen.getByRole('link', { name: 'here' }))
    expect(push).toHaveBeenCalledWith('/tech?')
  })
})

/**
 * #626. A reply image renders as its alt text, so a reply never makes the
 * reader's browser fetch anything, from this site or another, and `data:`
 * images too (Brandon, 2026-12-17). Under harden, any `http(s)` or relative
 * image loaded (`allowedImagePrefixes: ["*"]`) and a `data:` image became
 * `[Image blocked: …]`.
 */
describe('CorvusChat reply images render as alt text (#626)', () => {
  it.each([
    [
      'remote',
      '![remote pixel](https://example.test/pixel.png)',
      'remote pixel',
    ],
    ['relative', '![local pixel](/pixel-repro.png)', 'local pixel'],
    [
      'data:',
      '![data pixel](data:image/png;base64,iVBORw0KGgo=)',
      'data pixel',
    ],
    [
      'raw HTML',
      '<img src="https://example.test/raw.png" alt="raw pixel">',
      'raw pixel',
    ],
  ])('renders a %s image as its alt text only', (_kind, markdown, alt) => {
    renderReply(`Before.\n\n${markdown}\n\nAfter.`)

    expect(replyBody().querySelector('img')).toBeNull()
    expect(replyBody().querySelector('[src], [srcset]')).toBeNull()
    expect(replyBody().textContent).toContain(alt)
    expect(replyBody().textContent).not.toContain('Image blocked')
  })

  it('renders an image inside a sentence as its alt text in place', () => {
    renderReply('A ![tiny chart](https://example.test/c.png) inline.')

    expect(replyBody().querySelector('img')).toBeNull()
    expect(replyBody().textContent).toContain('A tiny chart inline.')
  })

  it('renders an image with no alt text as nothing', () => {
    renderReply('Before ![](https://example.test/blank.png) after.')

    expect(replyBody().querySelector('img')).toBeNull()
    expect(replyBody().textContent).toContain('Before  after.')
  })

  it('renders no link when its only content is an image with no alt text', () => {
    renderReply(
      'See [![](https://example.test/d.png)](/tech) and [the stack](/tech).',
    )

    expect(replyBody().querySelector('img')).toBeNull()
    const links = screen.getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual(['the stack'])
    for (const link of replyBody().querySelectorAll('a, button')) {
      expect(link.textContent?.trim()).not.toBe('')
    }
  })

  it('keeps a link named only by its aria-label (#626 review)', () => {
    renderReply(
      'See <a href="/tech" aria-label="The stack"> </a> and <a href="https://example.test/x" aria-label="Example docs"> </a>.',
    )

    expect(
      screen.getByRole('link', { name: 'The stack' }).getAttribute('href'),
    ).toBe('/tech')
    expect(
      screen.getByRole('button', { name: 'Example docs' }),
    ).toHaveAttribute('data-corvus-link', 'external')
  })

  it('names a link by its title, not by an aria-label on an empty-alt image (#626 review)', () => {
    renderReply(
      'A <a href="/tech"><img src="/d.png" alt="" aria-label="Lost"></a> B ' +
        '<a href="/tech" title="The stack"><img src="/d.png" alt=""></a> C ' +
        '<a href="https://example.test/x" title="Example docs"><img src="/d.png" alt=""></a>',
    )

    expect(screen.queryByRole('link', { name: 'Lost' })).toBeNull()
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(
      screen.getByRole('link', { name: 'The stack' }).getAttribute('href'),
    ).toBe('/tech')
    expect(
      screen.getByRole('button', { name: 'Example docs' }),
    ).toHaveAttribute('data-corvus-link', 'external')
    for (const control of replyBody().querySelectorAll('a, button')) {
      expect(
        control.textContent?.trim() ||
          control.getAttribute('aria-label') ||
          control.getAttribute('title'),
      ).toBeTruthy()
    }
  })

  it('renders a linked image as a link labelled with the alt text', () => {
    renderReply('[![the logo](https://example.test/logo.png)](/about)')

    expect(replyBody().querySelector('img')).toBeNull()
    const link = screen.getByRole('link', { name: 'the logo' })
    expect(link.getAttribute('href')).toBe('/about')
  })
})

/**
 * #626 keeps `rehype-raw` and `rehype-sanitize`. With harden gone, sanitize
 * is the one plugin between model-written HTML and the DOM, so what it
 * removes is pinned here.
 */
describe('CorvusChat reply HTML stays sanitized (#626)', () => {
  it('drops event handlers, scripts, styles and frames from raw HTML', () => {
    renderReply(
      [
        'Raw:',
        '',
        '<p onclick="alert(1)" style="color:red">para</p>',
        '<script>window.__pwned = 1</script>',
        '<iframe src="https://example.test/frame"></iframe>',
        '<img src="x" onerror="alert(1)" alt="broken">',
        '<a href="javascript:alert(1)" onmouseover="alert(1)">bad link</a>',
      ].join('\n'),
    )

    const body = replyBody()
    expect(body.querySelector('script, iframe, img, style')).toBeNull()
    for (const element of body.querySelectorAll('*')) {
      for (const attribute of element.getAttributeNames()) {
        expect(attribute.startsWith('on')).toBe(false)
        expect(attribute).not.toBe('style')
      }
    }
    expect(body.querySelector('[href^="javascript:" i]')).toBeNull()
    expect(body.textContent).toContain('para')
    expect(body.textContent).toContain('bad link')
    expect(body.textContent).not.toContain('[blocked]')
  })
})
