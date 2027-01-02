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
 * - under Streamdown 2.5.0, a footnote in the last chunk regrouped the reply
 *   into one block and remounted every code block after the first block.
 *   Streamdown 2.8.4 no longer does (#651): the footnote cases below check
 *   that the focused block stays mounted and keeps focus. The remount branch
 *   of `useReplyFocusRescue` is proven on its own in
 *   `useReplyFocusRescue.test.tsx`;
 * - #610 hides a Mermaid copy of the native Build chart, or drops a bubble
 *   that held only the copy, and the focused control goes with it. With no
 *   equivalent, focus moves to the figure's "View source on Build" link.
 *
 * The reply keeps Streamdown's default block splitter: rendering it as one
 * block leaves earlier elements stale, which the reference-link case at the
 * end checks.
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
function controlledResponse(
  opening = UNFINISHED_COPY,
  closing = COPY_END,
  { figure = true } = {},
) {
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
      ...(figure ? buildFigureFrames(toolCallId) : []),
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

/** The Build tool call and its output: the frames behind the native figure. */
function buildFigureFrames(toolCallId: string) {
  return [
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
  ]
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

/**
 * The footnote's reference and its back link each point at an element on the
 * page (#651). Under Streamdown 2.5.0 sanitize doubled the `user-content-`
 * prefix on the notes' ids while the links kept one, so neither link reached
 * anything; 2.8.4's `undoubleClobberPrefix`, which `CORVUS_REHYPE_PLUGINS`
 * keeps, repairs it.
 */
function expectFootnoteLinksReachTheirTargets() {
  const links = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-footnote-ref], [data-footnote-backref]',
    ),
  )
  expect(links.length).toBeGreaterThanOrEqual(2)
  for (const link of links) {
    const href =
      link.getAttribute('href') ?? link.getAttribute('data-href') ?? ''
    expect(href.startsWith('#')).toBe(true)
    expect(
      document.getElementById(decodeURIComponent(href.slice(1))),
    ).not.toBeNull()
  }
}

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

  it('leaves focus alone when a blur comes just before the removal', async () => {
    // Focus moved to nothing while the button was still on the page, and the
    // button left in a microtask, before any timer could run: the blur was
    // the reader's, so focus stays on `<body>`.
    await ask()

    await waitFor(() => expect(chartCopyCode()).not.toBeNull())
    const copyCode = chartCopyCode()!
    copyCode.focus()
    copyCode.blur()
    expect(copyCode.isConnected).toBe(true)
    await Promise.resolve().then(() => copyCode.remove())
    expect(copyCode.isConnected).toBe(false)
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
    'keeps focus on the Copy Code button for %s',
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
      // Streamdown 2.8.4 does not regroup the reply for a footnote (#651):
      // the block is never remounted, and focus stays on its Copy Code
      // button, not on `<body>`.
      expect(copyCode.isConnected).toBe(true)
      expect(blockCopyCode()).toBe(copyCode)
      expect(document.activeElement).toBe(copyCode)
      expectFootnoteLinksReachTheirTargets()
    },
  )

  it('keeps focus on the same one of two identical blocks', async () => {
    stream = controlledResponse(
      [
        'A summary.',
        '',
        '```sh',
        'pnpm test',
        '```',
        '',
        '```sh',
        'pnpm test',
        '```',
      ].join('\n'),
      FOOTNOTE,
    )
    const shCopyCodes = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          `[data-streamdown="code-block"][data-language="sh"] ${COPY_CODE}`,
        ),
      )
    await ask()

    await waitFor(() => expect(shCopyCodes()).toHaveLength(2))
    const second = shCopyCodes()[1]!
    second.focus()

    stream.finish()

    await waitFor(() =>
      expect(screen.getByText('From Build.')).toBeInTheDocument(),
    )
    await settle()
    expect(second.isConnected).toBe(true)
    expect(shCopyCodes()).toHaveLength(2)
    expect(shCopyCodes()[1]).toBe(second)
    expect(document.activeElement).toBe(second)
  })

  it('keeps focus on a Mermaid block from model HTML, beside a real copy that goes', async () => {
    // Model HTML may carry an old hidden-copy mark and a code element with the
    // copy's exact text. Streamdown renders it as a Mermaid code block, which
    // the plugin never touches. The real copy beside it is hidden in the same
    // commit; the block from model HTML stays, and focus stays on its Copy Code
    // button.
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
    expect(document.activeElement).toBe(firstCopyCode())
  })

  it.each([
    ['an ordinary reply', false],
    ['a Build reply', true],
  ])(
    'keeps focus on the block when its code gains text, in %s',
    async (_label, figure) => {
      // Focus is on an open `sh` fence that holds `pnpm`; the last chunk adds
      // ` test`, the closing fence and a footnote. Under Streamdown 2.8.4 the
      // same block, not a remounted one, now holds `pnpm test` (#651).
      stream = controlledResponse(
        'A summary.\n\n```sh\npnpm',
        ' test\n```' + FOOTNOTE,
        { figure },
      )
      const shCopyCode = () =>
        document.querySelector<HTMLElement>(
          `[data-streamdown="code-block"][data-language="sh"] ${COPY_CODE}`,
        )
      await ask()

      await waitFor(() => expect(shCopyCode()).not.toBeNull())
      const copyCode = shCopyCode()!
      copyCode.focus()
      expect(document.activeElement).toBe(copyCode)

      stream.finish()

      await waitFor(() =>
        expect(screen.getByText('From Build.')).toBeInTheDocument(),
      )
      await settle()
      expect(copyCode.isConnected).toBe(true)
      expect(
        document.querySelector('[data-streamdown="code-block-body"]'),
      ).toHaveTextContent('pnpm test')
      expect(shCopyCode()).toBe(copyCode)
      expect(document.activeElement).toBe(copyCode)
    },
  )
})

describe('the first of two identical charts, hidden as a copy (#617)', () => {
  it('moves focus to the figure, not to the chart that stays', async () => {
    // The first chart is a plain `mermaid` fence and an exact copy, so it is
    // hidden. The second carries fence metadata, so it stays. Focus was on
    // the first chart's Copy Code button: the chart that stays is not its
    // equivalent, so focus goes to the figure's source link.
    const body = COPY.split('\n').slice(1, -1).join('\n')
    stream = controlledResponse(
      ['A summary.', '', COPY, '', '```mermaid title', body, '```'].join('\n'),
      '\n\nThat is the year.',
    )
    const charts = () => document.querySelectorAll(MERMAID)
    await ask()

    await waitFor(() => expect(charts()).toHaveLength(2))
    const copyCode = chartCopyCode()!
    copyCode.focus()
    expect(document.activeElement).toBe(copyCode)

    stream.finish()

    await waitFor(() => expect(charts()).toHaveLength(1))
    await waitFor(() =>
      expect(screen.getByText('That is the year.')).toBeInTheDocument(),
    )
    await settle()
    expect(copyCode.isConnected).toBe(false)
    expect(sourceLink()).toHaveFocus()
  })
})

describe('a chart that is a copy until its last line arrives with the end (#617 known limit)', () => {
  it('keeps the chart and focus on its Copy Code button', async () => {
    // The reply's text and its end arrive together. Here the previous text,
    // its fence closed by Streamdown, is an exact copy; the last line, a
    // comment, makes the final chart not one. Under Streamdown 2.5.0 the
    // previous text rendered once more with the settled plugins, so the chart
    // was hidden for one commit and came back with a new Copy Code button,
    // and focus landed on the figure's source link. Streamdown 2.8.4 never
    // shows that commit (#651): the chart is never hidden, and focus stays on
    // its button.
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
    expect(shown).not.toContain(false)
    expect(chartCopy()).not.toBeNull()
    expect(copyCode.isConnected).toBe(true)
    expect(copyCode).toHaveFocus()
  })
})

describe('a reference definition that arrives with the end of the reply', () => {
  it('resolves a reference link in an earlier quote', async () => {
    // The definition and a footnote arrive in the last chunk. The quote was
    // rendered long before; it must still re-render with the link resolved,
    // not keep `[the guide][docs]` as literal text.
    stream = controlledResponse(
      [
        'A summary.',
        '',
        '> Read [the guide][docs].',
        '',
        '```sh',
        'pnpm test',
        '```',
      ].join('\n'),
      '\n\n[docs]: https://example.org/guide' + FOOTNOTE,
    )
    await ask()

    await waitFor(() =>
      expect(document.querySelector('blockquote')).toHaveTextContent(
        'Read [the guide][docs].',
      ),
    )

    stream.finish()

    await waitFor(() =>
      expect(screen.getByText('From Build.')).toBeInTheDocument(),
    )
    await settle()
    const quote = document.querySelector('blockquote')!
    expect(quote).toHaveTextContent('Read the guide.')
    expect(quote).not.toHaveTextContent('[docs]')
    expect(
      screen.getByRole('button', { name: 'the guide' }),
    ).toBeInTheDocument()
  })
})
