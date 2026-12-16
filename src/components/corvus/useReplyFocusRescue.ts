import { useEffect, type RefObject } from 'react'

/** Marks the element that holds one assistant reply and its Build figure. */
export const REPLY_ATTRIBUTE = 'data-corvus-reply'

// Where focus goes when a control inside a reply leaves the page: the Build
// figure's "View source on Build" link, else the figure's "Weekly data"
// summary. `CorvusReplyLink` marks every link it renders with
// `data-streamdown="link"`; a link still streaming is a `span` with
// `data-incomplete`, and takes no focus.
const RESCUE_TARGETS = [
  '[data-slot="build-shipping-result"] [data-streamdown="link"]:not([data-incomplete])',
  '[data-slot="build-shipping-result"] summary',
]

/**
 * Moves focus to the reply's Build figure when the focused control inside a
 * reply leaves the page (#617).
 *
 * @remarks When a reply settles, #610 hides a Mermaid copy of the native
 * Build chart, or drops a bubble that held only the copy. A keyboard user on
 * the copy's Copy Code button, or on the bubble's Copy button, would lose
 * focus to `<body>` and have to Tab back from the top of the page. The figure
 * that replaces the copy is the sensible place to land.
 *
 * One mechanism, with no knowledge of Streamdown or the plugin: a `focusin`
 * listener remembers the focused element while it sits inside a reply (an
 * element with {@link REPLY_ATTRIBUTE}), and a `MutationObserver` on `root`
 * checks after each DOM change whether that element is gone. It acts only
 * when all of these hold:
 *
 * - focus was inside a reply when the element left (focus elsewhere, such as
 *   the composer, is never remembered, so never moved);
 * - focus is now on nothing, `<body>` or `null`: the browser dropped it, and
 *   nothing else has claimed it since;
 * - the reply itself is still on the page, and has a figure to land on.
 *
 * A remount would also trip it, but Corvus replies no longer remount their
 * blocks (`parseReplyAsOneBlock` in `CorvusChat`), so in practice only a
 * hidden copy or a dropped bubble does. The observer is used rather than a
 * post-render effect because Streamdown commits its blocks in its own
 * transition, a render after the one in which the reply settled, so no effect
 * in `CorvusChat` sees the removal.
 *
 * `preventScroll` keeps the viewport where the reader left it; the figure sits
 * where the copy was. Nothing animates, so reduced motion needs no branch.
 */
export function useReplyFocusRescue(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const container = root.current
    if (!container) return
    let focused: HTMLElement | null = null
    let reply: HTMLElement | null = null
    let blurCheck: ReturnType<typeof setTimeout> | undefined

    const forget = () => {
      focused = null
      reply = null
    }

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return forget()
      reply = target.closest<HTMLElement>(`[${REPLY_ATTRIBUTE}]`)
      focused = reply ? target : null
    }

    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget
      if (next instanceof Node) {
        // Focus is moving to a known element; inside the chat, `focusin`
        // records it next.
        if (!container.contains(next)) forget()
        return
      }
      // Focus went to nothing. A reader who clicked an empty part of the
      // page leaves the element connected; a removal does not. Decide after
      // the current task, by which time any removal has been observed.
      const left = focused
      clearTimeout(blurCheck)
      blurCheck = setTimeout(() => {
        if (left && focused === left && left.isConnected) forget()
      })
    }

    const observer = new MutationObserver(() => {
      if (!focused || focused.isConnected) return
      const owner = reply
      forget()
      const active = document.activeElement
      if (active && active !== document.body) return
      if (!owner?.isConnected) return
      for (const selector of RESCUE_TARGETS) {
        const target = owner.querySelector<HTMLElement>(selector)
        if (target) {
          target.focus({ preventScroll: true })
          return
        }
      }
    })

    container.addEventListener('focusin', onFocusIn)
    container.addEventListener('focusout', onFocusOut)
    observer.observe(container, { childList: true, subtree: true })
    return () => {
      clearTimeout(blurCheck)
      observer.disconnect()
      container.removeEventListener('focusin', onFocusIn)
      container.removeEventListener('focusout', onFocusOut)
    }
  }, [root])
}
