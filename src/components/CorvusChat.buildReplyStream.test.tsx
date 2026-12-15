import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CorvusChat from '@/components/CorvusChat'
import { activityResponse } from '@/lib/ai/build/contract'
import partialActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.partial.json'
import { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/**
 * #614 re-review 4 — focus on a hidden copy's Copy Code button, when the
 * reply's last text and the end of its stream arrive together.
 *
 * @remarks `CorvusChat.buildReply.test.tsx` drives `useChat`'s state by hand,
 * one change per render. Here the real `useChat` and `DefaultChatTransport`
 * read a fixture response, under StrictMode, and only `fetch` is stubbed. When
 * the remaining counts, the closing fence and the end of the stream come in
 * one chunk, the reply settles in the same commit as its text changes.
 * Streamdown applies the new text's blocks in a transition, so the copy goes
 * one commit after the reply settles, not in it.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/lib/motion/usePrefersReducedMotion', () => ({
  usePrefersReducedMotion: () => true,
}))

function shippingChart() {
  const input = activityResponse.parse(partialActivity)
  if (input.status !== 'ok') throw new Error('Expected parsed activity')
  return projectWeeklyShipping(input)
}

const encoder = new TextEncoder()
const frames = (...chunks: object[]) =>
  encoder.encode(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''),
  )

const chart = shippingChart()
const counts = chart.rows.map((row) => row.mergedPullRequests)
const half = Math.ceil(counts.length / 2)

/** Prose, then a matching copy whose series is still unfinished. */
const UNFINISHED_COPY = [
  'A summary.',
  '',
  '```mermaid',
  'xychart-beta',
  'title "Weekly merged pull requests"',
  'x-axis "Week" [' +
    chart.rows.map((row) => '"' + row.start + '"').join(', ') +
    ']',
  'line [' + counts.slice(0, half).join(', ') + ', ',
].join('\n')
/** The copy's remaining counts and its closing fence. */
const COPY_END = counts.slice(half).join(', ') + ']\n```'

/**
 * A UI-message-stream response whose body the test writes: the Build figure
 * and `opening`, the start of the reply, at once; `closing` and the end of
 * the stream, in one chunk, on `finish`.
 */
function controlledResponse(opening = UNFINISHED_COPY, closing = COPY_END) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController
    },
  })
  const toolCallId = 'build-activity'
  controller.enqueue(
    frames(
      { type: 'start' },
      {
        type: 'tool-input-available',
        toolCallId,
        toolName: 'build_shipping_activity',
        input: { rangeDays: 365, presentation: 'line' },
      },
      {
        type: 'tool-output-available',
        toolCallId,
        output: {
          status: 'ok',
          presentation: 'line',
          chart,
          sourceUrl:
            'https://build.brandonperfetti.com/dashboard/activity?range=365',
        },
      },
      { type: 'text-start', id: 'answer' },
      { type: 'text-delta', id: 'answer', delta: opening },
    ),
  )
  return {
    response: new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
      },
    }),
    /** `closing` and the end of the stream, in one chunk. */
    finish() {
      const rest = new Uint8Array([
        ...frames(
          { type: 'text-delta', id: 'answer', delta: closing },
          { type: 'text-end', id: 'answer' },
          { type: 'finish' },
        ),
        ...encoder.encode('data: [DONE]\n\n'),
      ])
      controller.enqueue(rest)
      controller.close()
    },
  }
}

const MERMAID = '[data-streamdown="code-block"][data-language="mermaid"]'
const COPY_CODE = '[data-streamdown="code-block-copy-button"]'
const chartCopy = () => document.querySelector(MERMAID)
const chartCopyCode = () =>
  document.querySelector<HTMLElement>(`${MERMAID} ${COPY_CODE}`)

let stream: ReturnType<typeof controlledResponse>

beforeEach(() => {
  // jsdom has no Element#scrollTo; the conversation scroll-follows messages.
  Element.prototype.scrollTo = vi.fn()
  stream = controlledResponse()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => stream.response),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a Build reply whose last text and end arrive together (#614 re-review 4)', () => {
  it('moves focus from the hidden copy’s Copy Code button to the figure', async () => {
    render(
      <StrictMode>
        <CorvusChat />
      </StrictMode>,
    )
    await userEvent.type(
      screen.getByLabelText('Message Corvus'),
      'Show my Build activity',
    )
    await userEvent.click(screen.getByRole('button', { name: /send/i }))

    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    expect(screen.getByText('A summary.')).toBeInTheDocument()
    const copyCode = chartCopyCode()!
    copyCode.focus()
    expect(document.activeElement).toBe(copyCode)

    stream.finish()

    await waitFor(() => expect(chartCopy()).toBeNull())
    expect(screen.getByText('A summary.')).toBeInTheDocument()
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'View source on Build' }),
      ),
    )
  })
})

/**
 * #614 re-review 5 — a code block that stays visible keeps focus.
 *
 * @remarks A footnote makes Streamdown parse the reply as one block instead
 * of one per paragraph, so the last chunk regroups the reply's blocks and
 * remounts every code block in it. The block is still on screen with a new
 * Copy Code button; only a block the plugin hid hands focus to the figure.
 */
describe('a code block that remounts when the reply ends (#614 re-review 5)', () => {
  const FOOTNOTE = '\n\nSee notes[^1].\n\n[^1]: From Build.'

  it.each([
    ['an `sh` block', 'sh', 'pnpm test'],
    ['an unrelated Mermaid flowchart', 'mermaid', 'flowchart LR\n  A --> B'],
  ])(
    'keeps focus on the Copy Code button of %s',
    async (_label, language, code) => {
      stream = controlledResponse(
        ['A summary.', '', '```' + language, code, '```'].join('\n'),
        FOOTNOTE,
      )
      const block = `[data-streamdown="code-block"][data-language="${language}"]`
      const blockCopyCode = () =>
        document.querySelector<HTMLElement>(`${block} ${COPY_CODE}`)
      render(
        <StrictMode>
          <CorvusChat />
        </StrictMode>,
      )
      await userEvent.type(
        screen.getByLabelText('Message Corvus'),
        'Show my Build activity',
      )
      await userEvent.click(screen.getByRole('button', { name: /send/i }))

      await waitFor(() => expect(blockCopyCode()).not.toBeNull())
      const copyCode = blockCopyCode()!
      copyCode.focus()
      expect(document.activeElement).toBe(copyCode)

      stream.finish()

      await waitFor(() =>
        expect(screen.getByText('From Build.')).toBeInTheDocument(),
      )
      // The block was remounted, not kept: its Copy Code button is new.
      await waitFor(() => expect(blockCopyCode()).not.toBe(copyCode))
      expect(copyCode.isConnected).toBe(false)
      expect(document.querySelector(block)).toHaveTextContent(
        code.replace(/\s+/g, ' '),
      )
      await waitFor(() => expect(document.activeElement).toBe(blockCopyCode()))
      expect(
        screen.getByRole('button', { name: 'View source on Build' }),
      ).not.toHaveFocus()
    },
  )
})
