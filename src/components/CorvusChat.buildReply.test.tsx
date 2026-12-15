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

function buildAnswer(text: string) {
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
          sourceUrl:
            'https://build.brandonperfetti.com/dashboard/activity?range=365',
        },
      },
    ],
  }
}

function replyWithCopy() {
  const { rows } = shippingChart()
  return [
    'See the [tech page](/tech) and [Vercel](https://vercel.com/docs).',
    '',
    '```mermaid',
    'xychart-beta',
    'title "Weekly merged pull requests"',
    'x-axis "Week" [' +
      rows.map((row) => '"' + row.start + '"').join(', ') +
      ']',
    'line [' + rows.map((row) => row.mergedPullRequests).join(', ') + ']',
    '```',
    '',
    'The source is Build.',
  ].join('\n')
}

const MERMAID = '[data-streamdown="code-block"][data-language="mermaid"]'

/** The reply's copy of the chart, once Streamdown has rendered it. */
const chartCopy = () => document.querySelector(MERMAID)

/** Streams the reply, holds it open until the copy and citations render. */
async function streamReply() {
  chatState.messages = [buildAnswer(replyWithCopy())]
  chatState.status = 'streaming'
  const view = render(<CorvusChat />)
  await waitFor(() => expect(chartCopy()).not.toBeNull())
  expect(screen.getByRole('link', { name: 'tech page' })).toBeInTheDocument()
  return view
}

/** Ends the stream with the reply's text unchanged. */
function finishReply(rerender: (ui: React.ReactElement) => void) {
  const text = replyWithCopy()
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

describe('a Build reply that finishes streaming (#614 re-review)', () => {
  it('hides the copy and keeps focus on a citation', async () => {
    const { rerender } = await streamReply()
    const citation = screen.getByRole('link', { name: 'tech page' })
    citation.focus()
    expect(document.activeElement).toBe(citation)

    finishReply(rerender)

    await waitFor(() => expect(chartCopy()).toBeNull())
    expect(screen.getByText(/The source is Build/)).toBeInTheDocument()
    // The same element, still connected and still focused: the reply was
    // re-rendered in place, not remounted.
    expect(citation.isConnected).toBe(true)
    expect(document.activeElement).toBe(citation)
  })

  it('hides the copy and keeps an open link confirmation open', async () => {
    const { rerender } = await streamReply()
    await userEvent.click(screen.getByRole('button', { name: 'Vercel' }))
    expect(screen.getByRole('dialog')).toHaveAccessibleName(
      'Open external link?',
    )

    finishReply(rerender)

    await waitFor(() => expect(chartCopy()).toBeNull())
    expect(screen.getByRole('dialog')).toHaveAccessibleName(
      'Open external link?',
    )
  })
})
