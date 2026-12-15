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

const FOOTNOTE = '\n\nSee notes[^1].\n\n[^1]: From Build.'
const sourceLink = () =>
  screen.getByRole('button', { name: 'View source on Build' })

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

/** The whole copy, fenced. */
const COPY = UNFINISHED_COPY.split('\n').slice(2).join('\n') + COPY_END

/**
 * #614 re-review 6 — a code block that stays visible but remounts.
 *
 * @remarks A footnote makes Streamdown parse the reply as one block instead
 * of one per paragraph, so the last chunk regroups the reply's blocks and
 * remounts every code block in it: the old Copy Code button leaves the page
 * and a new one renders. Focus falls to the page body. This is `develop`'s
 * behaviour, measured by running these cases against `origin/develop`'s
 * `CorvusChat`, and this PR keeps it: restoring that focus is #617. What the
 * PR must not do is send it to the Build figure, which is only for a copy the
 * plugin hid. On 10aec118, focus was restored to the new button instead.
 */
describe('a code block that stays visible and remounts when the reply ends (#614 re-review 6)', () => {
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
    'leaves focus where it fell, as on develop, for %s',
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
      // The block was remounted, not kept: its Copy Code button is new.
      await waitFor(() => expect(blockCopyCode()).not.toBe(copyCode))
      expect(copyCode.isConnected).toBe(false)
      expect(document.querySelector(block)).toHaveTextContent(
        code.replace(/\s+/g, ' '),
      )
      if (after)
        await waitFor(() =>
          expect(document.body).not.toHaveTextContent('xychart-beta'),
        )
      // Let any queued handoff run before reading focus.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(document.activeElement).toBe(document.body)
      expect(sourceLink()).not.toHaveFocus()
    },
  )

  it('leaves focus where it fell for a copy forged in model HTML, beside a real one', async () => {
    // Finding 4: model HTML may carry the old hidden-copy mark and a code
    // element with the copy's exact text. Streamdown renders it as a Mermaid
    // code block, which the plugin never touches. The real copy beside it is
    // hidden in the same commit, so the forged block's text begins one the
    // plugin hid; it is still on the page after it remounts, so focus stays
    // where it fell.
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
    const forgedCopyCode = () =>
      document.querySelector<HTMLElement>(`${MERMAID} ${COPY_CODE}`)
    await ask()

    await waitFor(() =>
      expect(document.querySelectorAll(MERMAID)).toHaveLength(2),
    )
    const copyCode = forgedCopyCode()!
    copyCode.focus()

    stream.finish()

    await waitFor(() =>
      expect(screen.getByText('From Build.')).toBeInTheDocument(),
    )
    await waitFor(() =>
      expect(document.querySelectorAll(MERMAID)).toHaveLength(1),
    )
    expect(copyCode.isConnected).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sourceLink()).not.toHaveFocus()
    expect(document.activeElement).toBe(document.body)
  })
})

/**
 * #614 re-review 6, finding 3 — a hidden copy that leaves with its whole
 * `pre`.
 *
 * @remarks Focus is on the Copy Code button of a matching copy beneath
 * prose, at the top level, in a list item or in a quote. The last chunk finishes the copy and adds a footnote. The footnote
 * regroups the reply, so the copy's whole `pre` unmounts and the slot that
 * replaces it is new. On 10aec118 the focus record lived in that `pre`, and
 * focus landed on the page body. The record is now the reply's.
 */
const PLACEMENTS = {
  'at the top level': (line: string) => line,
  'inside a list item': (line: string, index: number) =>
    (index === 0 ? '- ' : line ? '  ' : '') + line,
  'inside a quote': (line: string) => (line ? '> ' + line : '>'),
}

describe.each(Object.entries(PLACEMENTS))(
  'a hidden copy %s whose last chunk adds a footnote (#614 re-review 6)',
  (_placement, place) => {
    it('moves focus from its Copy Code button to the figure', async () => {
      // The prose is its own block before the copy's container, so the
      // regroup takes the copy's whole `pre`, whatever holds it.
      const whole =
        'A summary.\n\n' +
        ['In short:', '', ...COPY.split('\n')].map(place).join('\n') +
        FOOTNOTE
      // Cut inside the series, so the copy is still growing when focused.
      const cut = whole.indexOf(COPY_END.slice(0, 2))
      stream = controlledResponse(whole.slice(0, cut), whole.slice(cut))
      await ask()

      await waitFor(() => expect(chartCopyCode()).not.toBeNull())
      expect(screen.getByText('A summary.')).toBeInTheDocument()
      chartCopyCode()!.focus()

      stream.finish()

      await waitFor(() =>
        expect(screen.getByText('From Build.')).toBeInTheDocument(),
      )
      await waitFor(() => expect(chartCopy()).toBeNull())
      expect(screen.getByText('A summary.')).toBeInTheDocument()
      await waitFor(() => expect(sourceLink()).toHaveFocus())
    })
  },
)
