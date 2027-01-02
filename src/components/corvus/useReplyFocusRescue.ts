import { useEffect, type RefObject } from 'react'

/** Marks the element that holds one assistant reply and its Build figure. */
export const REPLY_ATTRIBUTE = 'data-corvus-reply'

// Where focus goes when a control inside a reply leaves the page and has no
// equivalent: the Build figure's "View source on Build" link, else the
// figure's "Weekly data" summary. `CorvusReplyLink` marks every link it
// renders with `data-streamdown="link"`; a link still streaming is a `span`
// with `data-incomplete`, and takes no focus.
const FIGURE_TARGETS = [
  '[data-slot="build-shipping-result"] [data-streamdown="link"]:not([data-incomplete])',
  '[data-slot="build-shipping-result"] summary',
]

const CODE_BLOCK = '[data-streamdown="code-block"]'
const CODE_BODY = '[data-streamdown="code-block-body"]'

/**
 * What makes a control the same control after Streamdown remounts it: its
 * kind, its label and, inside a code block, that block's language. The block's
 * text is compared apart, in {@link matches}.
 */
function signature(element: HTMLElement): string {
  return JSON.stringify([
    element.tagName,
    element.getAttribute('data-streamdown') ??
      element.getAttribute('data-slot'),
    element.getAttribute('aria-label') ??
      element.getAttribute('title') ??
      element.textContent?.trim(),
    element.getAttribute('href'),
    element.closest<HTMLElement>(CODE_BLOCK)?.getAttribute('data-language'),
  ])
}

/** The text of the code block `element` sits in, if it sits in one. */
function codeText(element: HTMLElement): string | undefined {
  return (
    element.closest<HTMLElement>(CODE_BLOCK)?.querySelector(CODE_BODY)
      ?.textContent ?? undefined
  )
}

/** Elements in `reply` that could be `element`'s equivalent: same tag and mark. */
function peers(reply: HTMLElement, element: HTMLElement): HTMLElement[] {
  const mark = element.getAttribute('data-streamdown')
    ? 'data-streamdown'
    : element.getAttribute('data-slot')
      ? 'data-slot'
      : null
  const selector = mark
    ? `${element.tagName}[${mark}="${CSS.escape(element.getAttribute(mark)!)}"]`
    : element.tagName
  return Array.from(reply.querySelectorAll<HTMLElement>(selector))
}

/**
 * A focused control, as it can be found again: its signature, its code
 * block's text, its ordinal among the controls that match both, and those
 * controls themselves.
 */
type Description = {
  signature: string
  text: string | undefined
  ordinal: number
  matching: HTMLElement[]
}

/**
 * Whether `peer` matches `was`: the same signature, and a code block whose
 * text starts with the text `was` remembers. A block still streaming when it
 * was focused may gain text before it remounts, so `pnpm` matches `pnpm test`.
 */
function matches(
  peer: HTMLElement,
  was: Omit<Description, 'ordinal' | 'matching'>,
) {
  if (signature(peer) !== was.signature) return false
  if (was.text === undefined) return true
  return codeText(peer)?.startsWith(was.text) ?? false
}

/** The controls in `reply` that match `was`, in document order. */
function matching(
  reply: HTMLElement,
  element: HTMLElement,
  was: Omit<Description, 'ordinal' | 'matching'>,
): HTMLElement[] {
  return peers(reply, element).filter((peer) => matches(peer, was))
}

function describe(reply: HTMLElement, element: HTMLElement): Description {
  const own = { signature: signature(element), text: codeText(element) }
  const found = matching(reply, element, own)
  return { ...own, ordinal: found.indexOf(element), matching: found }
}

/**
 * Keeps keyboard focus inside a reply when the focused control leaves the page
 * as the reply streams or settles (#617).
 *
 * @remarks Two things remove a focused control from a reply:
 *
 * - A remount. Streamdown 2.5.0 split a reply into blocks keyed by index, and
 *   a footnote (`[^1]`) made it parse the reply as one block. When a footnote
 *   arrived, every block after the first unmounted and its content rendered
 *   again inside the first: a focused Copy Code button was replaced by an
 *   identical one. Streamdown 2.8.4 no longer does this (#651), and no other
 *   remount is known, but one would drop focus to `<body>`, so the branch
 *   stays (`useReplyFocusRescue.test.tsx`). Focus moves to that equivalent: a new control with the same kind, label
 *   and code block language, whose block's text starts with the text the
 *   focused block had (a block still streaming may gain text in the same
 *   chunk), at the same position among the controls that match.
 * - #610 hides a Mermaid copy of the native Build chart, or drops a bubble
 *   that held only the copy. The control has no equivalent, so focus moves to
 *   the Build figure's "View source on Build" link (its "Weekly data" summary
 *   if there is no link). A control that was already on the page beside the
 *   focused one is never its equivalent, so an identical chart that stays
 *   does not take focus from a hidden one.
 *
 * A `focusin` listener remembers the focused element while it sits inside a
 * reply (an element with {@link REPLY_ATTRIBUTE}), and a `MutationObserver`
 * on `root` refreshes its description after each DOM change and acts once the
 * element is gone. It acts only when focus was inside a reply when the
 * element left, focus is now on nothing (`<body>` or `null`), and the reply is
 * still on the page.
 *
 * A reader who moves focus to nothing, by clicking an empty part of the page,
 * is never overridden: the click moves focus in its own task, while the
 * control is still on the page, and that forgets it, however soon the control
 * is removed after. The check runs in a microtask queued from `focusout`:
 * Chromium fires `focusout` from inside the removal itself, while the element
 * is still connected, and that microtask runs after the removal finishes and
 * before the observer's callback (measured in Chromium, #617). A script's
 * `blur()` is honoured when its `focusout` microtask runs before the removal,
 * as when the removal comes in a later microtask. One that runs in the same
 * synchronous step as the removal, or is queued after a pending removal (later
 * in the same task, or in a microtask after it), cannot be told apart from the
 * removal and may be overridden: focus moves to the equivalent or the figure.
 * A real click or Tab does not reach this.
 *
 * Splitting the reply as one block from the first token would avoid the
 * remount, but Streamdown memoises each element on its source position, so an
 * earlier element never re-renders: a reference link whose definition comes
 * later stays literal text, and every token re-parses the whole reply.
 *
 * `preventScroll` keeps the viewport where the reader left it. Nothing
 * animates, so reduced motion needs no branch.
 */
export function useReplyFocusRescue(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const container = root.current
    if (!container) return
    let focused: HTMLElement | null = null
    let reply: HTMLElement | null = null
    let description: Description | null = null

    const forget = () => {
      focused = null
      reply = null
      description = null
    }

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return forget()
      reply = target.closest<HTMLElement>(`[${REPLY_ATTRIBUTE}]`)
      focused = reply ? target : null
      description = reply ? describe(reply, target) : null
    }

    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget
      if (next instanceof Node) {
        // Focus is moving to a known element; inside the chat, `focusin`
        // records it next.
        if (!container.contains(next)) forget()
        return
      }
      // Focus went to nothing. A removal has detached the element by the
      // time this microtask runs; a blur, even one followed by a removal in
      // a later microtask, has not.
      const left = focused
      queueMicrotask(() => {
        if (left && focused === left && left.isConnected) forget()
      })
    }

    // The control in `owner` that is `gone`'s equivalent: a match at the same
    // position among the controls that match. A remount makes new elements,
    // so a control that was already on the page beside `gone` is never its
    // equivalent: when `gone`'s block is hidden as a copy, an identical block
    // that stays takes its position, and is a different chart.
    const equivalent = (
      owner: HTMLElement,
      gone: HTMLElement,
      was: Description,
    ) => {
      const found = matching(owner, gone, was)[was.ordinal]
      return found && !was.matching.includes(found) ? found : null
    }

    const observer = new MutationObserver(() => {
      if (!focused) return
      if (focused.isConnected) {
        if (reply) description = describe(reply, focused)
        return
      }
      const owner = reply
      const gone = focused
      const was = description
      forget()
      const active = document.activeElement
      if (active && active !== document.body) return
      if (!owner?.isConnected) return
      const target =
        (was && equivalent(owner, gone, was)) ??
        FIGURE_TARGETS.map((selector) =>
          owner.querySelector<HTMLElement>(selector),
        ).find(Boolean)
      target?.focus({ preventScroll: true })
    })

    container.addEventListener('focusin', onFocusIn)
    container.addEventListener('focusout', onFocusOut)
    observer.observe(container, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      container.removeEventListener('focusin', onFocusIn)
      container.removeEventListener('focusout', onFocusOut)
    }
  }, [root])
}
