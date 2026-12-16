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
 * kind, its label and, inside a code block, that block's language and text.
 */
function signature(element: HTMLElement): string {
  const block = element.closest<HTMLElement>(CODE_BLOCK)
  return JSON.stringify([
    element.tagName,
    element.getAttribute('data-streamdown') ??
      element.getAttribute('data-slot'),
    element.getAttribute('aria-label') ??
      element.getAttribute('title') ??
      element.textContent?.trim(),
    element.getAttribute('href'),
    block?.getAttribute('data-language'),
    block?.querySelector(CODE_BODY)?.textContent,
  ])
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

/** A focused control, as it can be found again: its signature and ordinal. */
type Description = { signature: string; ordinal: number }

function describe(reply: HTMLElement, element: HTMLElement): Description {
  const own = signature(element)
  const ordinal = peers(reply, element)
    .filter((peer) => signature(peer) === own)
    .indexOf(element)
  return { signature: own, ordinal }
}

/**
 * Keeps keyboard focus inside a reply when the focused control leaves the page
 * as the reply streams or settles (#617).
 *
 * @remarks Two things remove a focused control from a reply:
 *
 * - Streamdown 2.5.0 splits a reply into blocks keyed by index, and a footnote
 *   (`[^1]`) makes it parse the reply as one block. When a footnote arrives,
 *   every block after the first unmounts and its content renders again inside
 *   the first: a focused Copy Code button is replaced by an identical one.
 *   Focus moves to that equivalent: the control with the same kind, label and
 *   code block text, at the same position among identical controls in the
 *   reply.
 * - #610 hides a Mermaid copy of the native Build chart, or drops a bubble
 *   that held only the copy. The control has no equivalent, so focus moves to
 *   the Build figure's "View source on Build" link (its "Weekly data" summary
 *   if there is no link).
 *
 * A `focusin` listener remembers the focused element while it sits inside a
 * reply (an element with {@link REPLY_ATTRIBUTE}), and a `MutationObserver`
 * on `root` refreshes its description after each DOM change and acts once the
 * element is gone. It acts only when focus was inside a reply when the
 * element left, focus is now on nothing (`<body>` or `null`), and the reply is
 * still on the page.
 *
 * A reader who moves focus to nothing, by clicking an empty part of the page
 * or by script calling `blur()`, is never overridden. A blur while the control
 * is still on the page forgets it, however soon the control is removed after.
 * The check runs in a microtask queued from `focusout`: Chromium fires
 * `focusout` from inside the removal itself, while the element is still
 * connected, and that microtask runs after the removal finishes and before the
 * observer's callback (measured in Chromium, #617). Only a blur in the same
 * synchronous step as the removal cannot be told apart from the removal.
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

    // The control in `owner` that is `gone`'s equivalent: the same signature,
    // at the same position among controls that share it.
    const equivalent = (
      owner: HTMLElement,
      gone: HTMLElement,
      was: Description,
    ) =>
      peers(owner, gone).filter((peer) => signature(peer) === was.signature)[
        was.ordinal
      ] ?? null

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
