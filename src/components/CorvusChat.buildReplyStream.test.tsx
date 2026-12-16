import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CorvusChat from '@/components/CorvusChat'
import { activityResponse } from '@/lib/ai/build/contract'
import partialActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.partial.json'
import { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/**
 * Focus across a Build reply that settles (#617), through the real `useChat`
 * and `DefaultChatTransport` reading a fixture response, under StrictMode,
 * with only `fetch` stubbed.
 *
 * @remarks Two things used to drop focus to `<body>` when a reply ended:
 *
 * - a footnote in the last chunk made Streamdown regroup the reply into one
 *   block and remount every code block in it. Corvus now renders a reply as
 *   one block from its first token, so nothing regroups and the focused
 *   button stays (`parseReplyAsOneBlock`);
 * - #610 hides a Mermaid copy of the native Build chart, or drops a bubble
 *   that held only the copy, and the focused control goes with it. Focus now
 *   moves to the figure's "View source on Build" link
 *   (`useReplyFocusRescue`).
 *
 * When the remaining counts, the closing fence and the end of the stream come
 * in one chunk, the reply settles in the same commit as its text changes, and
 * Streamdown applies the new text in a transition: the copy goes one commit
 * after the reply settles. Each case waits for the DOM, then a further 50 ms
 * for any deferred focus move, before reading focus.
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

const sourceLink = () =>
  screen.getByRole('button', { name: 'View source on Build' })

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

const FOOTNOTE = '\n\nSee notes[^1].\n\n[^1]: From Build.'

/** Renders the chat and sends one message, so the fixture response streams. */
async function ask() {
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
}

/** Lets any deferred focus move run before focus is read. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

const messageCopy = () =>
  document.querySelector<HTMLElement>('[data-slot="message-copy-button"]')

/** The whole copy, fenced. */
const COPY = UNFINISHED_COPY.split('\n').slice(2).join('\n') + COPY_END

describe('a hidden copy of the Build chart, with focus on one of its controls (#617)', () => {
  it('moves focus from the copy’s Copy Code button to the figure’s source link', async () => {
    await ask()

    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    expect(screen.getByText('A summary.')).toBeInTheDocument()
    const copyCode = chartCopyCode()!
    copyCode.focus()
    expect(document.activeElement).toBe(copyCode)

    stream.finish()

    await waitFor(() => expect(chartCopy()).toBeNull())
    expect(screen.getByText('A summary.')).toBeInTheDocument()
    expect(copyCode.isConnected).toBe(false)
    await settle()
    expect(sourceLink()).toHaveFocus()
  })

  it('moves focus from the copy’s Copy Code button when the copy was the whole reply', async () => {
    // A chart-only reply: once the copy is hidden there is no bubble left.
    stream = controlledResponse(UNFINISHED_COPY.split('\n').slice(2).join('\n'))
    await ask()

    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    const copyCode = chartCopyCode()!
    copyCode.focus()

    stream.finish()

    await waitFor(() => expect(messageCopy()).toBeNull())
    expect(chartCopy()).toBeNull()
    await settle()
    expect(sourceLink()).toHaveFocus()
  })

  it('moves focus from the reply’s Copy button when the bubble goes', async () => {
    stream = controlledResponse(UNFINISHED_COPY.split('\n').slice(2).join('\n'))
    await ask()

    await waitFor(() => expect(messageCopy()).not.toBeNull())
    const copy = messageCopy()!
    copy.focus()
    expect(document.activeElement).toBe(copy)

    stream.finish()

    await waitFor(() => expect(messageCopy()).toBeNull())
    expect(copy.isConnected).toBe(false)
    await settle()
    expect(sourceLink()).toHaveFocus()
  })

  it('leaves focus alone when it is outside the reply', async () => {
    await ask()

    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    const input = screen.getByRole('textbox', { name: 'Message Corvus' })
    input.focus()

    stream.finish()

    await waitFor(() => expect(chartCopy()).toBeNull())
    await settle()
    expect(document.activeElement).toBe(input)
  })

  it('leaves focus alone when the reader moved it off the copy to nothing', async () => {
    // Focus was in the reply, then the reader clicked an empty part of the
    // page: focus is on `<body>` by choice, and stays there.
    await ask()

    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    const copyCode = chartCopyCode()!
    copyCode.focus()
    copyCode.blur()
    expect(document.activeElement).toBe(document.body)
    await settle()

    stream.finish()

    await waitFor(() => expect(chartCopy()).toBeNull())
    await settle()
    expect(document.activeElement).toBe(document.body)
  })
})

describe('a code block that stays visible when a footnote ends the reply (#617)', () => {
  it.each([
    ['an `sh` block', 'sh', 'pnpm test', ''],
    [
      'an unrelated Mermaid flowchart',
      'mermaid',
      'flowchart LR\n  A --> B',
      '',
    ],
    [
      'an `sh` block beside a copy hidden in the same commit',
      'sh',
      'pnpm test',
      COPY,
    ],
  ])(
    'keeps the same Copy Code button, and focus on it, for %s',
    async (_label, language, code, after) => {
      stream = controlledResponse(
        [
          'A summary.',
          '',
          '```' + language,
          code,
          '```',
          ...(after ? ['', after] : []),
        ].join('\n'),
        FOOTNOTE,
      )
      const block = `[data-streamdown="code-block"][data-language="${language}"]`
      const blockCopyCode = () =>
        document.querySelector<HTMLElement>(`${block} ${COPY_CODE}`)
      await ask()

      await waitFor(() => expect(blockCopyCode()).not.toBeNull())
      const copyCode = blockCopyCode()!
      copyCode.focus()
      expect(document.activeElement).toBe(copyCode)

      stream.finish()

      await waitFor(() =>
        expect(screen.getByText('From Build.')).toBeInTheDocument(),
      )
      if (after)
        await waitFor(() =>
          expect(document.body).not.toHaveTextContent('xychart-beta'),
        )
      await settle()
      // The same element, still connected and still focused: the footnote
      // did not regroup the reply, so the block was not remounted.
      expect(blockCopyCode()).toBe(copyCode)
      expect(copyCode.isConnected).toBe(true)
      expect(document.activeElement).toBe(copyCode)
    },
  )

  it('keeps focus on a Mermaid block from model HTML, beside a real copy that goes', async () => {
    // Model HTML may carry an old hidden-copy mark and a code element with the
    // copy's exact text. Streamdown renders it as a Mermaid code block, which
    // the plugin never touches. The real copy beside it is hidden in the same
    // commit; the block from model HTML stays, and so does focus.
    const body = COPY.split('\n').slice(1, -1).join('\n')
    stream = controlledResponse(
      [
        'A summary.',
        '',
        '<pre data-hidden-build-chart-copy=""><code class="language-mermaid">' +
          body +
          '</code></pre>',
        '',
        COPY,
      ].join('\n'),
      FOOTNOTE,
    )
    const firstCopyCode = () =>
      document.querySelector<HTMLElement>(`${MERMAID} ${COPY_CODE}`)
    await ask()

    await waitFor(() =>
      expect(document.querySelectorAll(MERMAID)).toHaveLength(2),
    )
    const copyCode = firstCopyCode()!
    copyCode.focus()

    stream.finish()

    await waitFor(() =>
      expect(screen.getByText('From Build.')).toBeInTheDocument(),
    )
    await waitFor(() =>
      expect(document.querySelectorAll(MERMAID)).toHaveLength(1),
    )
    await settle()
    expect(copyCode.isConnected).toBe(true)
    expect(document.activeElement).toBe(copyCode)
  })
})

describe('a chart that is a copy until its last line arrives with the end (#617 known limit)', () => {
  it('lands focus on the figure, not on `<body>`, when the chart is briefly hidden', async () => {
    // The reply's text and its end arrive together, and Streamdown renders
    // the previous text once more with the settled plugins before the final
    // text installs. Here the previous text, its fence closed by Streamdown,
    // is an exact copy; the last line, a comment, makes the final chart not
    // one. So the chart is hidden for one commit and comes back with a new
    // Copy Code button: #614's timing, not a regroup. Focus moves to the
    // figure's source link rather than dropping to `<body>`.
    stream = controlledResponse(
      'A summary.\n\n' + COPY.split('\n').slice(0, -1).join('\n') + '\n',
      '%% The last week is partial.\n```',
    )
    await ask()
    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    const copyCode = chartCopyCode()!
    copyCode.focus()
    const shown: boolean[] = []
    const observer = new MutationObserver(() => shown.push(!!chartCopy()))
    observer.observe(document.body, { childList: true, subtree: true })

    stream.finish()

    await waitFor(() =>
      expect(document.body).toHaveTextContent('The last week is partial'),
    )
    await settle()
    observer.disconnect()
    expect(shown).toContain(false)
    expect(chartCopy()).not.toBeNull()
    expect(copyCode.isConnected).toBe(false)
    expect(sourceLink()).toHaveFocus()
  })
})
