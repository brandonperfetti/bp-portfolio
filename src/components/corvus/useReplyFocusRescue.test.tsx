import { render, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it } from 'vitest'

import {
  REPLY_ATTRIBUTE,
  useReplyFocusRescue,
} from '@/components/corvus/useReplyFocusRescue'

/**
 * `useReplyFocusRescue`'s equivalent-control branch, on a remount made by hand
 * (#651).
 *
 * @remarks Streamdown 2.5.0 remounted every block after the first when a
 * footnote ended the reply, and `CorvusChat.buildReplyStream.test.tsx` proved
 * this branch through that remount. Streamdown 2.8.4 no longer remounts there
 * (measured in that file), so nothing in the real renderer is known to reach
 * the branch. It stays, because any remount of a focused control would drop
 * focus to `<body>` without it. So these cases replace a block with a fresh
 * copy of itself, as a remount does, and check where focus lands.
 */

const COPY_CODE = '[data-streamdown="code-block-copy-button"]'

/** One Streamdown-shaped code block, with its Copy Code button. */
function codeBlock(language: string, code: string): HTMLElement {
  const block = document.createElement('div')
  block.setAttribute('data-streamdown', 'code-block')
  block.setAttribute('data-language', language)
  const body = document.createElement('pre')
  body.setAttribute('data-streamdown', 'code-block-body')
  body.textContent = code
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('data-streamdown', 'code-block-copy-button')
  button.setAttribute('title', 'Copy Code')
  block.append(body, button)
  return block
}

/** A reply container the hook watches, empty until a test fills it. */
function Harness() {
  const root = useRef<HTMLDivElement>(null)
  useReplyFocusRescue(root)
  return (
    <div ref={root}>
      <div data-testid="reply" {...{ [REPLY_ATTRIBUTE]: '' }} />
    </div>
  )
}

function setup(...blocks: HTMLElement[]) {
  const { getByTestId } = render(<Harness />)
  const reply = getByTestId('reply')
  reply.append(...blocks)
  const copyCodes = () =>
    Array.from(reply.querySelectorAll<HTMLElement>(COPY_CODE))
  return { reply, copyCodes }
}

describe('useReplyFocusRescue after a remount (#617, #651)', () => {
  it('moves focus to the remounted Copy Code button', async () => {
    const block = codeBlock('sh', 'pnpm test')
    const { copyCodes } = setup(block)
    const before = copyCodes()[0]!
    before.focus()
    expect(document.activeElement).toBe(before)

    block.replaceWith(codeBlock('sh', 'pnpm test'))

    await waitFor(() => expect(document.activeElement).toBe(copyCodes()[0]))
    expect(before.isConnected).toBe(false)
  })

  it('moves focus to the same one of two identical blocks', async () => {
    const first = codeBlock('sh', 'pnpm test')
    const second = codeBlock('sh', 'pnpm test')
    const { copyCodes } = setup(first, second)
    const before = copyCodes()[1]!
    before.focus()

    first.replaceWith(codeBlock('sh', 'pnpm test'))
    second.replaceWith(codeBlock('sh', 'pnpm test'))

    await waitFor(() => expect(document.activeElement).toBe(copyCodes()[1]))
    expect(before.isConnected).toBe(false)
  })

  it('moves focus to a remounted block whose code gained text', async () => {
    const block = codeBlock('sh', 'pnpm')
    const { copyCodes } = setup(block)
    copyCodes()[0]!.focus()

    block.replaceWith(codeBlock('sh', 'pnpm test'))

    await waitFor(() => expect(document.activeElement).toBe(copyCodes()[0]))
  })

  it('does not take a block of another language as the equivalent', async () => {
    const block = codeBlock('sh', 'pnpm test')
    const { copyCodes } = setup(block)
    copyCodes()[0]!.focus()

    block.replaceWith(codeBlock('ts', 'pnpm test'))

    // No equivalent and no Build figure: focus is left where the removal put
    // it, on `<body>`.
    await waitFor(() => expect(copyCodes()[0]!.isConnected).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.activeElement).toBe(document.body)
  })
})
