import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CorvusChat from '@/components/CorvusChat'
import { activityResponse } from '@/lib/ai/build/contract'
import partialActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.partial.json'
import { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/**
 * #610, #614 re-review — a Build reply that finishes streaming hides its
 * Mermaid copy of the native figure in place.
 *
 * @remarks Like `CorvusChat.linkSafety.test.tsx`, this suite does not mock
 * `streamdown`: the behaviour is how Streamdown's own `memo` treats the props
 * `CorvusChat` passes when the reply ends. A changed React `key` removed the
 * copy but remounted the whole reply, so a focused citation lost focus and an
 * open link confirmation closed. The reply's text is the same before and
 * after, so only a prop Streamdown's `memo` compares can let the plugin in.
 */

type ChatState = {
  messages: Array<ReturnType<typeof buildAnswer>>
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
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/lib/motion/usePrefersReducedMotion', () => ({
  usePrefersReducedMotion: () => true,
}))
vi.mock('@/lib/security/useTurnstileToken', () => ({
  useTurnstileToken: () => ({
    containerRef: { current: null },
    getToken: () => Promise.resolve(null),
  }),
}))

function shippingChart() {
  const input = activityResponse.parse(partialActivity)
  if (input.status !== 'ok') throw new Error('Expected parsed activity')
  return projectWeeklyShipping(input)
}

function buildAnswer(
  text: string,
  sourceUrl = 'https://build.brandonperfetti.com/dashboard/activity?range=365',
) {
  const chart = shippingChart()
  return {
    id: 'build-answer',
    role: 'assistant' as const,
    parts: [
      { type: 'text' as const, text },
      {
        type: 'tool-build_shipping_activity' as const,
        state: 'output-available' as const,
        toolCallId: 'build-activity',
        output: {
          status: 'ok' as const,
          presentation: 'line' as const,
          chart,
          sourceUrl,
        },
      },
    ],
  }
}

// Where the copy sits: its own block, or inside a list item or a quote with
// the citations. Streamdown memoizes a list item or quote on its source
// position, so a nested copy needs that container re-rendered too.
const PLACEMENTS = {
  'at the top level': (line: string) => line,
  'inside a list item': (line: string, index: number) =>
    (index === 0 ? '- ' : line ? '  ' : '') + line,
  'inside a quote': (line: string) => (line ? '> ' + line : '>'),
}
type Placement = keyof typeof PLACEMENTS

/** A fenced Mermaid copy of the native figure, line by line. */
function copyLines() {
  const { rows } = shippingChart()
  return [
    '```mermaid',
    'xychart-beta',
    'title "Weekly merged pull requests"',
    'x-axis "Week" [' +
      rows.map((row) => '"' + row.start + '"').join(', ') +
      ']',
    'line [' + rows.map((row) => row.mergedPullRequests).join(', ') + ']',
    '```',
  ]
}

function replyWithCopy(placement: Placement) {
  return [
    'See the [tech page](/tech) and [Vercel](https://vercel.com/docs).',
    '',
    ...copyLines(),
    '',
    'The source is Build.',
  ]
    .map(PLACEMENTS[placement])
    .join('\n')
}

const MERMAID = '[data-streamdown="code-block"][data-language="mermaid"]'

/** The reply's copy of the chart, once Streamdown has rendered it. */
const chartCopy = () => document.querySelector(MERMAID)

/** Streams the reply, holds it open until the copy and citations render. */
async function streamReply(placement: Placement) {
  chatState.messages = [buildAnswer(replyWithCopy(placement))]
  chatState.status = 'streaming'
  const view = render(<CorvusChat />)
  await waitFor(() => expect(chartCopy()).not.toBeNull())
  expect(screen.getByRole('link', { name: 'tech page' })).toBeInTheDocument()
  return view
}

/** Ends the stream with the reply's text unchanged. */
function finishReply(
  placement: Placement,
  rerender: (ui: React.ReactElement) => void,
) {
  const text = replyWithCopy(placement)
  expect(chatState.messages[0].parts[0]).toEqual({ type: 'text', text })
  chatState.status = 'ready'
  act(() => rerender(<CorvusChat />))
}

beforeEach(() => {
  chatState.messages = []
  chatState.sendMessage = vi.fn()
  chatState.setMessages = vi.fn()
  chatState.status = 'ready'
  chatState.error = undefined
  Element.prototype.scrollTo = vi.fn()
  vi.stubGlobal('open', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(Object.keys(PLACEMENTS) as Placement[])(
  'a Build reply that finishes streaming with a copy %s (#614 re-review)',
  (placement) => {
    it('hides the copy and keeps focus on a citation', async () => {
      const { rerender } = await streamReply(placement)
      const citation = screen.getByRole('link', { name: 'tech page' })
      citation.focus()
      expect(document.activeElement).toBe(citation)

      finishReply(placement, rerender)

      await waitFor(() => expect(chartCopy()).toBeNull())
      expect(screen.getByText(/The source is Build/)).toBeInTheDocument()
      // The same element, still connected and still focused: the reply was
      // re-rendered in place, not remounted.
      expect(citation.isConnected).toBe(true)
      expect(document.activeElement).toBe(citation)
    })

    it('hides the copy and keeps an open link confirmation open', async () => {
      const { rerender } = await streamReply(placement)
      await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))
      expect(screen.getByRole('dialog')).toHaveAccessibleName(
        'Open external link?',
      )

      finishReply(placement, rerender)

      await waitFor(() => expect(chartCopy()).toBeNull())
      expect(screen.getByRole('dialog')).toHaveAccessibleName(
        'Open external link?',
      )
    })
  },
)

const COPY_CODE = '[data-streamdown="code-block-copy-button"]'

/** Streams `text` beside the figure until its copy renders, then ends it. */
async function streamThenFinish(text: string, sourceUrl?: string) {
  chatState.messages = [buildAnswer(text, sourceUrl)]
  chatState.status = 'streaming'
  const view = render(<CorvusChat />)
  await waitFor(() => expect(chartCopy()).not.toBeNull())
  return () => {
    chatState.status = 'ready'
    act(() => view.rerender(<CorvusChat />))
  }
}

describe('a code block that stays beside a hidden copy (#614 re-review 2)', () => {
  it('keeps focus on its Copy Code button when the copy before it goes', async () => {
    // The copy and a `txt` block share a quote. Streamdown keys sibling
    // elements by tag and count, so deleting the copy's `pre` would rekey
    // the `txt` block and remount it.
    const finish = await streamThenFinish(
      [
        '> Intro.',
        '>',
        ...copyLines().map((line) => '> ' + line),
        '>',
        '> ```txt',
        '> plain text',
        '> ```',
      ].join('\n'),
    )
    const txt = '[data-streamdown="code-block"][data-language="txt"]'
    await waitFor(() =>
      expect(document.querySelector(`${txt} ${COPY_CODE}`)).not.toBeNull(),
    )
    const copyCode = document.querySelector<HTMLElement>(`${txt} ${COPY_CODE}`)!
    copyCode.focus()
    expect(document.activeElement).toBe(copyCode)

    finish()

    await waitFor(() => expect(chartCopy()).toBeNull())
    expect(copyCode.isConnected).toBe(true)
    expect(document.activeElement).toBe(copyCode)
  })
})

describe('a reply that only redraws the figure, when it settles (#614 CodeRabbit review)', () => {
  const chartOnly = () => copyLines().join('\n')
  const messageCopy = () =>
    document.querySelector<HTMLElement>('[data-slot="message-copy-button"]')

  it.each([
    ['its Copy button', messageCopy],
    [
      'a control inside the bubble',
      () => document.querySelector<HTMLElement>(`${MERMAID} ${COPY_CODE}`),
    ],
  ])(
    'moves focus from %s to the figure’s source link',
    async (_label, focused) => {
      const finish = await streamThenFinish(chartOnly())
      await waitFor(() => expect(focused()).not.toBeNull())
      focused()!.focus()

      finish()

      await waitFor(() => expect(messageCopy()).toBeNull())
      expect(chartCopy()).toBeNull()
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'View source on Build' }),
      )
    },
  )

  it('moves focus to the weekly data when the source link cannot take it', async () => {
    const finish = await streamThenFinish(chartOnly(), '')
    expect(screen.getByText('View source on Build').tagName).toBe('SPAN')
    messageCopy()!.focus()

    finish()

    await waitFor(() => expect(messageCopy()).toBeNull())
    expect(document.activeElement).toBe(screen.getByText('Weekly data'))
  })

  it('leaves focus alone when it is outside the bubble', async () => {
    const finish = await streamThenFinish(chartOnly())
    const input = screen.getByRole('textbox', { name: 'Message Corvus' })
    input.focus()

    finish()

    await waitFor(() => expect(messageCopy()).toBeNull())
    expect(document.activeElement).toBe(input)
  })
})

describe('a reply with prose beside the copy, when it settles (#614 re-review 3)', () => {
  const withProse = () => ['A summary.', '', ...copyLines()].join('\n')
  const chartCopyCode = () =>
    document.querySelector<HTMLElement>(`${MERMAID} ${COPY_CODE}`)

  it.each([
    ['the figure’s source link', undefined, 'View source on Build'],
    ['the weekly data when the source link cannot take it', '', 'Weekly data'],
  ])(
    'moves focus from the chart’s Copy Code button to %s',
    async (_label, sourceUrl, target) => {
      const finish = await streamThenFinish(withProse(), sourceUrl)
      await waitFor(() => expect(chartCopyCode()).not.toBeNull())
      chartCopyCode()!.focus()

      finish()

      await waitFor(() => expect(chartCopy()).toBeNull())
      expect(screen.getByText('A summary.')).toBeInTheDocument()
      expect(document.activeElement).toBe(
        sourceUrl === ''
          ? screen.getByText(target)
          : screen.getByRole('button', { name: target }),
      )
    },
  )

  it('leaves focus on the reply’s Copy button, which stays', async () => {
    const finish = await streamThenFinish(withProse())
    const messageCopy = document.querySelector<HTMLElement>(
      '[data-slot="message-copy-button"]',
    )!
    messageCopy.focus()

    finish()

    await waitFor(() => expect(chartCopy()).toBeNull())
    expect(messageCopy.isConnected).toBe(true)
    expect(document.activeElement).toBe(messageCopy)
  })
})
