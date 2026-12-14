import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CorvusChat from '@/components/CorvusChat'
import {
  requestedBuildPresentation,
  withoutDuplicateBuildChart,
} from '@/components/corvus/buildPresentation'
import { activityResponse } from '@/lib/ai/build/contract'
import { BuildShippingResult } from '@/components/corvus/BuildShippingResult'
import okActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.ok.json'
import partialActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.partial.json'
import { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

type ActivityPart = {
  type: 'tool-build_shipping_activity'
  toolCallId: string
} & (
  | { state: 'input-available' }
  | {
      state: 'output-available'
      output: {
        status: 'ok'
        presentation: 'line' | 'bar' | 'table'
        chart: ReturnType<typeof projectWeeklyShipping>
        sourceUrl: string
      }
    }
)

// useChat is mocked so each test controls transport state (status, messages,
// error) without a network; the component's own composer/submit/copy logic
// runs for real. Storybook interaction tests cover the same surface in a
// real browser — this suite pins the transport-dependent states jsdom can
// exercise faster (busy, error, rate-limit copy).
type ChatState = {
  messages: Array<{
    id: string
    role: 'user' | 'assistant'
    parts: Array<
      | { type: 'text'; text: string }
      | ActivityPart
      | {
          type: 'data-build-presentation'
          data: { messageId: string; presentation: string }
        }
    >
  }>
  sendMessage: ReturnType<typeof vi.fn>
  setMessages: ReturnType<typeof vi.fn>
  status: 'ready' | 'submitted' | 'streaming' | 'error'
  error?: Error
}

const chatState: ChatState = {
  messages: [],
  sendMessage: vi.fn(),
  setMessages: vi.fn(),
  status: 'ready',
  error: undefined,
}

vi.mock('@ai-sdk/react', () => ({
  useChat: () => chatState,
}))
vi.mock('ai', () => ({
  DefaultChatTransport: vi.fn(),
}))
vi.mock('streamdown', () => ({
  Streamdown: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))
// #158: CorvusChat's reply-link component calls `useRouter` so an internal
// citation can navigate in-app. Mocked here for the same reason every other
// client-component suite in this repo mocks it — there is no app-router
// context in jsdom. Link BEHAVIOUR is asserted in
// `CorvusChat.linkSafety.test.tsx`, which drives the real streamdown.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/lib/motion/usePrefersReducedMotion', () => ({
  usePrefersReducedMotion: () => true,
}))
const turnstile = vi.hoisted(() => ({
  getToken: (): Promise<string | null> => Promise.resolve(null),
}))
vi.mock('@/lib/security/useTurnstileToken', () => ({
  useTurnstileToken: () => ({
    containerRef: { current: null },
    getToken: () => turnstile.getToken(),
  }),
}))

const assistantMessage = (id: string, text: string) => ({
  id,
  role: 'assistant' as const,
  parts: [{ type: 'text' as const, text }],
})

function fixtureShippingRows() {
  const input = activityResponse.parse(partialActivity)
  if (input.status !== 'ok') throw new Error('Expected parsed activity')
  return projectWeeklyShipping(input)
}

function buildMermaidBody() {
  const { rows } = fixtureShippingRows()
  return [
    'xychart-beta',
    'title "Weekly merged pull requests"',
    'x-axis "Week" [' +
      rows.map((row) => '"' + row.start + '"').join(', ') +
      ']',
    'line [' + rows.map((row) => row.mergedPullRequests).join(', ') + ']',
  ]
}

function activityAnswer(...parts: ChatState['messages'][number]['parts']) {
  return {
    id: 'build-answer',
    role: 'assistant' as const,
    parts: [
      ...parts,
      {
        type: 'tool-build_shipping_activity' as const,
        state: 'output-available' as const,
        toolCallId: 'build-activity',
        output: {
          status: 'ok' as const,
          presentation: 'line' as const,
          chart: fixtureShippingRows(),
          sourceUrl:
            'https://build.brandonperfetti.com/dashboard/activity?range=365',
        },
      },
    ],
  }
}

beforeEach(() => {
  chatState.messages = []
  chatState.sendMessage = vi.fn()
  chatState.setMessages = vi.fn(
    (update: (messages: ChatState['messages']) => ChatState['messages']) => {
      chatState.messages = update(chatState.messages)
    },
  )
  chatState.status = 'ready'
  chatState.error = undefined
  turnstile.getToken = () => Promise.resolve(null)
  // jsdom has no Element#scrollTo; the component scroll-follows messages.
  Element.prototype.scrollTo = vi.fn()
})

describe('CorvusChat', () => {
  afterEach(() => {
    // The fake-clock test below restores real timers itself, but only when
    // its assertions pass — restore here too so a failed assertion can't
    // leave fake timers active for the rest of the file.
    vi.useRealTimers()
  })

  it('renders the idle intro (dynamic time-of-day greeting) and an enabled composer', () => {
    // Fixed clock so the greeting bucket is deterministic (#78): the
    // component computes it from `new Date().getHours()` at render time.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T09:00:00'))

    render(<CorvusChat />)

    expect(screen.getByText('Morning.')).toBeInTheDocument()
    expect(
      screen.getByText('Ask about Brandon Perfetti and his work.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/whatever else is on your mind/)).toBeNull()
    expect(screen.getByRole('button', { name: /send/i })).toBeEnabled()

    vi.useRealTimers()
  })

  it('sends trimmed input on Enter and clears the composer', async () => {
    const user = userEvent.setup()
    render(<CorvusChat />)
    const input = screen.getByLabelText('Message Corvus')

    await user.type(input, '  What does Brandon build?  ')
    await user.keyboard('{Enter}')

    expect(chatState.sendMessage).toHaveBeenCalledWith({
      text: 'What does Brandon build?',
    })
    expect(input).toHaveValue('')
  })

  it('does not submit on Shift+Enter (newline stays in the composer)', async () => {
    const user = userEvent.setup()
    render(<CorvusChat />)
    const input = screen.getByLabelText('Message Corvus')

    await user.type(input, 'line one')
    await user.keyboard('{Shift>}{Enter}{/Shift}')

    expect(chatState.sendMessage).not.toHaveBeenCalled()
  })

  it('refocuses the composer on empty submit instead of sending (v3 nicety)', async () => {
    const user = userEvent.setup()
    render(<CorvusChat />)

    await user.click(screen.getByRole('button', { name: /send/i }))

    expect(chatState.sendMessage).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Message Corvus')).toHaveFocus()
  })

  it('disables Send and shows the thinking indicator while submitted', async () => {
    chatState.status = 'submitted'
    const user = userEvent.setup()
    render(<CorvusChat />)

    expect(screen.getByRole('button', { name: /send/i })).toBeDisabled()
    expect(screen.getByText(/corvus is out looking/i)).toBeInTheDocument()

    // Enter must not fire while a response is in flight.
    const input = screen.getByLabelText('Message Corvus')
    await user.type(input, 'another question')
    await user.keyboard('{Enter}')
    expect(chatState.sendMessage).not.toHaveBeenCalled()
  })

  it('replaces Build tool progress with the measured table and its source', () => {
    const input = activityResponse.parse(partialActivity)
    if (input.status !== 'ok') throw new Error('Expected parsed activity')
    const chart = projectWeeklyShipping(input)
    chatState.status = 'streaming'
    chatState.messages = [
      {
        id: 'answer',
        role: 'assistant',
        parts: [
          {
            type: 'tool-build_shipping_activity',
            toolCallId: 'build-activity',
            state: 'input-available',
          },
        ],
      },
    ]

    const { rerender } = render(<CorvusChat />)
    expect(screen.getByText('Checking Build…')).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()

    chatState.status = 'error'
    rerender(<CorvusChat />)
    expect(screen.queryByText('Checking Build…')).toBeNull()

    chatState.status = 'streaming'
    chatState.messages[0].parts = [
      {
        type: 'tool-build_shipping_activity',
        toolCallId: 'build-activity',
        state: 'output-available',
        output: {
          status: 'ok',
          presentation: 'table',
          chart,
          sourceUrl:
            'https://build.brandonperfetti.com/dashboard/activity?range=365',
        },
      },
    ]
    rerender(<CorvusChat />)

    expect(screen.queryByText('Checking Build…')).toBeNull()
    expect(
      screen.getByRole('table', { name: 'Weekly Build activity' }),
    ).toBeVisible()
    expect(screen.getAllByRole('cell', { name: '0' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('cell', { name: 'Unavailable' })).toHaveLength(
      chart.rows.length,
    )
    expect(
      screen.getByRole('button', { name: 'View source on Build' }),
    ).toHaveAttribute('data-corvus-link', 'external')
    expect(screen.getByText(chart.definitions.mergedPullRequests)).toBeVisible()
  })

  it('preserves markdown indentation around a duplicate Mermaid chart', () => {
    const indentedCode = '    const value = 1'
    expect(
      withoutDuplicateBuildChart(
        [indentedCode, '', '```mermaid', ...buildMermaidBody(), '```'].join(
          '\n',
        ),
        fixtureShippingRows().rows,
      ),
    ).toBe(indentedCode + '\n')
  })

  it('leaves an unrelated Mermaid XY example intact', () => {
    const example =
      '```mermaid\nxychart-beta\ntitle "Fibonacci sequence"\nline [0, 1, 1, 2, 3]\n```'
    expect(
      withoutDuplicateBuildChart(example, fixtureShippingRows().rows),
    ).toBe(example)
  })

  it('keeps a chart for a different window even when its Build metric matches', () => {
    const [directive, title, dates, counts] = buildMermaidBody()
    const otherWindow = [
      '~~~mermaid',
      directive,
      title.replace(
        '"Weekly merged pull requests"',
        '"Merged pull requests in 2020"',
      ),
      dates.replaceAll('2025-', '2020-').replaceAll('2026-', '2021-'),
      counts,
      '~~~',
    ].join('\n')
    chatState.messages = [activityAnswer({ type: 'text', text: otherWindow })]

    render(<CorvusChat />)

    expect(screen.getByText(/Merged pull requests in 2020/)).toBeVisible()
    expect(screen.getByRole('figure')).toBeVisible()
  })

  it('keeps matched dates with different counts and titles without dates', () => {
    const [directive, title, dates, counts] = buildMermaidBody()
    const differentCounts = counts.replace(/\d+/, '99999')
    const markdown = [
      '~~~mermaid',
      directive,
      title,
      dates,
      differentCounts,
      '~~~',
      '',
      '~~~mermaid',
      directive,
      title,
      counts,
      '~~~',
    ].join('\n')

    expect(
      withoutDuplicateBuildChart(markdown, fixtureShippingRows().rows),
    ).toBe(markdown)
  })

  it('keeps a list-fenced duplicate and reads ordinary format wording', () => {
    const listed = [
      '- ```mermaid',
      ...buildMermaidBody().map((line) => '  ' + line),
      '  ```',
      '- Keep this.',
    ].join('\n')
    expect(withoutDuplicateBuildChart(listed, fixtureShippingRows().rows)).toBe(
      listed,
    )
    expect(
      requestedBuildPresentation('Could I see that as a table instead?'),
    ).toBe('table')
    expect(
      requestedBuildPresentation('Could I see that as a table, instead?'),
    ).toBe('table')
    expect(
      requestedBuildPresentation('Could I see releases as a table?'),
    ).toBeUndefined()
  })

  it('keeps a list-fenced duplicate whatever follows its item', () => {
    const markdown = [
      '100. ~~~mermaid',
      ...buildMermaidBody().map((line) => '     ' + line),
      '     ~~~',
      '     See [source](/articles).',
    ].join('\n')
    expect(
      withoutDuplicateBuildChart(markdown, fixtureShippingRows().rows),
    ).toBe(markdown)
    const tabbed = markdown.replace('     See [source]', '\n\t See [source]')
    expect(withoutDuplicateBuildChart(tabbed, fixtureShippingRows().rows)).toBe(
      tabbed,
    )
    const quoted = [
      '> 100. ~~~mermaid',
      ...buildMermaidBody().map((line) => '>      ' + line),
      '>      ~~~',
      '>   \tSee [source](/articles).',
    ].join('\n')
    expect(withoutDuplicateBuildChart(quoted, fixtureShippingRows().rows)).toBe(
      quoted,
    )
    // A tab right after the quote marker hid this continuation from the
    // earlier guard (the release fix review's F2 counterexample).
    const quotedTab = [
      '> - ~~~mermaid',
      ...buildMermaidBody().map((line) => '>   ' + line),
      '>   ~~~',
      '>',
      '>\tSee [source](/articles).',
      '>',
      '>      Further [details](/articles).',
    ].join('\n')
    expect(
      withoutDuplicateBuildChart(quotedTab, fixtureShippingRows().rows),
    ).toBe(quotedTab)
  })

  it('keeps a duplicate with text right above or below it', () => {
    // Removing these charts would join a paragraph to `---` and make it a
    // heading (the release fix review's F3 counterexample).
    const inItem = [
      '- Keep this paragraph.',
      '  ~~~mermaid',
      ...buildMermaidBody().map((line) => '  ' + line),
      '  ~~~',
      '  ---',
    ].join('\n')
    const plain = [
      'Keep this paragraph.',
      '~~~mermaid',
      ...buildMermaidBody(),
      '~~~',
      '---',
    ].join('\n')
    const quoted = plain
      .split('\n')
      .map((line) => '> ' + line)
      .join('\n')
    for (const markdown of [inItem, plain, quoted]) {
      expect(
        withoutDuplicateBuildChart(markdown, fixtureShippingRows().rows),
      ).toBe(markdown)
    }
    const separated = plain.replace('~~~mermaid', '\n~~~mermaid')
    expect(
      withoutDuplicateBuildChart(
        separated.replace('\n---', '\n\n---'),
        fixtureShippingRows().rows,
      ),
    ).toBe('Keep this paragraph.\n\n\n---')
  })

  it('distinguishes release bars by shape and lets a keyboard scroll the weeks', () => {
    const input = activityResponse.parse(okActivity)
    if (input.status !== 'ok') throw new Error('Expected parsed activity')
    render(
      <BuildShippingResult
        chart={projectWeeklyShipping(input)}
        presentation="bar"
        sourceLink={null}
      />,
    )
    const region = screen.getByRole('region', {
      name: 'Weekly Build activity table',
    })
    expect(region).toHaveAttribute('tabindex', '0')
    // The base [tabindex] focus rule (teal-600 / teal-400) draws the ring.
    expect(region.className).not.toMatch(/focus-visible:/)
    const swatch = document.querySelector(
      '[data-swatch="bar-publishedReleases"]',
    )
    expect(swatch?.className).toContain('border-dashed')
    expect(swatch?.className).not.toContain('border-t-2')
  })

  it('removes a quoted duplicate chart without swallowing following prose', () => {
    expect(
      withoutDuplicateBuildChart(
        [
          '> ```mermaid',
          ...buildMermaidBody().map((line) => '> ' + line),
          '> ```',
          '',
          'Source: Build.',
        ].join('\n'),
        fixtureShippingRows().rows,
      ),
    ).toBe('\nSource: Build.')
  })

  it('removes duplicate Mermaid chart source while keeping prose and other diagrams', () => {
    chatState.messages = [
      activityAnswer({
        type: 'text',
        text: [
          'A real answer.',
          '',
          '```mermaid',
          ...buildMermaidBody(),
          '```',
          '',
          '```mermaid',
          'flowchart LR',
          'A-->B',
          '```',
          '',
          'The source is Build.',
        ].join('\n'),
      }),
    ]

    render(<CorvusChat />)

    expect(screen.queryByText(/xychart/)).not.toBeInTheDocument()
    expect(screen.getByText(/A real answer/)).toHaveTextContent('flowchart LR')
    expect(screen.getByText(/A real answer/)).toHaveTextContent(
      'The source is Build.',
    )
    expect(screen.getByRole('figure')).toHaveTextContent(
      'Build activity by week',
    )
  })

  it('reformats the latest chart locally and sends changed-window questions normally', async () => {
    const user = userEvent.setup()
    const original = activityAnswer()
    chatState.messages = [original]
    const { rerender } = render(<CorvusChat />)
    const input = screen.getByRole('textbox', { name: 'Message Corvus' })

    await user.type(input, 'Can you show me that as a table?{Enter}')
    expect(chatState.sendMessage).not.toHaveBeenCalled()
    expect(chatState.messages[0]).toBe(original)
    expect(chatState.messages[2].parts).toContainEqual({
      type: 'data-build-presentation',
      data: { messageId: original.id, presentation: 'table' },
    })
    rerender(<CorvusChat />)
    const [line, table] = screen.getAllByRole('figure')
    const renderedTable = within(table).getByRole('table', {
      name: 'Weekly Build activity',
    })
    expect(renderedTable).toBeVisible()
    expect(renderedTable.textContent).toBe(
      line.querySelector('table')?.textContent,
    )

    await user.type(input, 'Show the same period as bars.{Enter}')
    expect(chatState.sendMessage).not.toHaveBeenCalled()
    expect(chatState.messages[4].parts).toContainEqual({
      type: 'data-build-presentation',
      data: { messageId: original.id, presentation: 'bar' },
    })

    await user.type(input, 'Show the last 30 days as a table{Enter}')
    await vi.waitFor(() =>
      expect(chatState.sendMessage).toHaveBeenCalledWith({
        text: 'Show the last 30 days as a table',
      }),
    )
  })

  it('holds a format request while a new turn waits for its token', async () => {
    const user = userEvent.setup()
    let release: (token: string | null) => void = () => {}
    turnstile.getToken = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const original = activityAnswer()
    chatState.messages = [original]
    render(<CorvusChat />)
    const input = screen.getByRole('textbox', { name: 'Message Corvus' })

    await user.type(input, 'Show the last 30 days as a table{Enter}')
    await user.type(input, 'Show that as bars{Enter}')
    expect(chatState.messages).toEqual([original])
    expect(chatState.sendMessage).not.toHaveBeenCalled()

    release('token')
    await vi.waitFor(() =>
      expect(chatState.sendMessage).toHaveBeenCalledWith(
        { text: 'Show the last 30 days as a table' },
        { body: { turnstileToken: 'token' } },
      ),
    )
    expect(chatState.messages).toEqual([original])
  })

  it('shows the generic error state as an alert', () => {
    chatState.status = 'error'
    chatState.error = new Error('fetch failed')
    render(<CorvusChat />)

    expect(screen.getByRole('alert')).toHaveTextContent(
      /something went wrong reaching corvus/i,
    )
  })

  it('shows the rate-limit copy for 429-flavored errors', () => {
    chatState.status = 'error'
    chatState.error = new Error('Request failed with status 429')
    render(<CorvusChat />)

    expect(screen.getByRole('alert')).toHaveTextContent(/rate limit/i)
  })

  it('shows the sign-in prompt, not the red error alert, when the anon free-message gate rejects (#74)', () => {
    // useChat's fetch transport turns a non-ok response into
    // `new Error(await response.text())` — the route's JSON body text ends
    // up verbatim in `error.message`, exactly like the 429 case above.
    chatState.status = 'error'
    chatState.error = new Error(
      JSON.stringify({
        error:
          "You've used your free Corvus messages — sign in to keep chatting.",
        code: 'sign_in_required',
      }),
    )
    render(<CorvusChat />)

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(
      screen.getByText(/used your free corvus messages/i),
    ).toBeInTheDocument()

    const signInLink = screen.getByRole('link', {
      name: /sign in to continue/i,
    })
    expect(signInLink).toHaveAttribute(
      'href',
      expect.stringContaining('/sign-in?redirect_url='),
    )
  })

  it('disables the composer while the sign-in prompt is showing, so a gated attempt cannot be typed', () => {
    chatState.status = 'error'
    chatState.error = new Error(JSON.stringify({ code: 'sign_in_required' }))
    render(<CorvusChat />)

    expect(screen.getByLabelText('Message Corvus')).toBeDisabled()
    expect(screen.getByRole('button', { name: /send/i })).toBeDisabled()
  })

  it('renders assistant messages with a working copy button', async () => {
    chatState.messages = [assistantMessage('m1', 'Hello from Corvus')]
    const writeText = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    // Define AFTER setup(): userEvent installs its own clipboard stub, and
    // jsdom's navigator.clipboard is getter-only (define, don't assign).
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(<CorvusChat />)
    expect(screen.getByText('Hello from Corvus')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /copy/i }))
    expect(writeText).toHaveBeenCalledWith('Hello from Corvus')
    expect(await screen.findByText('Copied')).toBeInTheDocument()
  })

  it('keeps the copy button’s light-theme hover above the AA floor', () => {
    // #82 / PR #123 carry. "Copy" is 12px text, so the 4.5:1 floor applies:
    // teal-600 on the light page is 3.67:1 (fail), teal-700 is 5.36:1. Dark
    // was already fine — teal-400 on zinc-900 is 9.50:1 — and is pinned here
    // only so a future sweep does not "harmonize" it downward. Ratios computed
    // from the OKLCH tokens Tailwind 4.3.3 resolves.
    //
    // On /corvus this class is overridden by `.corvus-surface
    // [data-slot='message-copy-button']:hover` (--corvus-accent, which since
    // #202 aliases the same --link-accent token); this pins the component's
    // own behaviour. The utility is `hover:text-link-accent` rather than the
    // literal pair since #202 — one class, because the token inverts on
    // `.dark` instead of the call site carrying a `dark:` variant. Its
    // identity as teal-700/teal-400 is pinned in
    // `src/styles/shadcn-token-contrast.test.ts`, which is where the ratios
    // quoted above are recomputed.
    chatState.messages = [assistantMessage('m1', 'Hello from Corvus')]
    render(<CorvusChat />)

    const className = screen.getByRole('button', { name: /copy/i }).className

    expect(className).not.toContain('hover:text-teal-600')
    expect(className).toContain('hover:text-link-accent')
  })

  it('focuses the composer when / is pressed outside a field', () => {
    render(<CorvusChat />)

    fireEvent.keyDown(window, { key: '/' })

    expect(screen.getByLabelText('Message Corvus')).toHaveFocus()
  })

  it('does NOT claim / when globalShortcut is false', () => {
    // The listener is on `window`, so an instance that does not own the page
    // would otherwise hijack a key another surface already owns — the CMS
    // block is exactly that caller.
    render(<CorvusChat globalShortcut={false} />)

    fireEvent.keyDown(window, { key: '/' })

    expect(screen.getByLabelText('Message Corvus')).not.toHaveFocus()
  })

  it('advertises / in the empty state only when it owns the key', () => {
    // The listener above is gated on `globalShortcut`; the empty-state copy
    // has to follow it, or a CMS block tells visitors to press a key that does
    // nothing (CodeRabbit on #235, src/components/CorvusChat.tsx:549).
    const { unmount } = render(<CorvusChat />)
    expect(screen.getByText(/to focus this chat anytime/)).toBeInTheDocument()
    unmount()

    render(<CorvusChat globalShortcut={false} />)
    expect(screen.queryByText(/to focus this chat anytime/)).toBeNull()
  })
})
