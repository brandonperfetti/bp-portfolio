import type { ImgHTMLAttributes } from 'react'
import { defaultRehypePlugins, type StreamdownProps } from 'streamdown'

/**
 * The rehype plugins for a Corvus reply: Streamdown's defaults without
 * `rehype-harden` (#626).
 *
 * @remarks Streamdown 2.8.4's defaults are `raw`, `sanitize`,
 * `undoubleClobberPrefix` and `harden`, in that order (2.5.0 had no
 * `undoubleClobberPrefix`). Harden runs in rehype, before React components exist, so it
 * decided some links before `CorvusReplyLink` (`components.a`) could:
 *
 * - an unfinished link, which remend closes as
 *   `streamdown:incomplete-link` and sanitize then strips, became
 *   `<text> [blocked]` for as long as the link streamed;
 * - a finished `javascript:` link became `this [blocked]`;
 * - `//host/path` became the internal `/path`, so the reply's link pointed
 *   somewhere the reply never named;
 * - every allowed link gained `target="_blank"`, internal citations
 *   included.
 *
 * Without it, `resolveCorvusLink` (`src/lib/ai/linkSafety.ts`) decides every
 * link, and a link sanitize stripped reaches `CorvusReplyLink` with no
 * `href`, which renders plain text. Images are `CorvusReplyImage`'s.
 *
 * `raw` and `sanitize` stand, sanitize with Streamdown's own schema (GitHub's,
 * plus `tel:` links and code `metastring`): sanitize is what keeps
 * model-written HTML to safe elements, attributes and link protocols.
 * `undoubleClobberPrefix` stands too (#651): sanitize prefixes every `id`
 * with `user-content-`, doubling the prefix GFM already gives a footnote, so
 * it collapses the double prefix and points a `#id` link at the prefixed
 * `id` it names. It rewrites only fragments, so `resolveCorvusLink` still
 * decides every link.
 *
 * Built from Streamdown's exported defaults rather than copied, so an upgrade
 * that changes `raw` or the sanitize schema carries through. Module scope,
 * so its identity is stable: Streamdown memoizes its rehype pipeline and
 * every block on the list's identity, and a fresh array per render would
 * rebuild the reply on every streamed token.
 */
export const CORVUS_REHYPE_PLUGINS: NonNullable<
  StreamdownProps['rehypePlugins']
> = Object.entries(defaultRehypePlugins)
  .filter(([name]) => name !== 'harden')
  .map(([, plugin]) => plugin)

/**
 * The image component for a Corvus reply: its alt text, and no `<img>`
 * (#626).
 *
 * @remarks Brandon's decision (2026-12-17): a reply never makes the reader's
 * browser fetch anything, from this site or another, so an image renders as
 * its alt text only. That covers markdown images, raw HTML `<img>` that
 * sanitize kept, and `data:` images alike; an image with no alt text renders
 * nothing. Harden allowed every image host (`allowedImagePrefixes: ["*"]`),
 * so before #626 a reply could load a pixel from any server.
 */
export function CorvusReplyImage({
  alt,
}: ImgHTMLAttributes<HTMLImageElement> & { node?: unknown }) {
  if (!alt) return null
  return <span data-corvus-image-alt="">{alt}</span>
}

/** The parts of a hast node {@link hasReplyLabel} reads. */
type ReplyHastNode = {
  type?: string
  tagName?: string
  value?: unknown
  properties?: Record<string, unknown>
  children?: ReplyHastNode[]
}

/**
 * Does this reply node render any text a reader or a screen reader can name
 * it by? (#626 review)
 *
 * @remarks Text counts, and so does an image's alt text, because
 * {@link CorvusReplyImage} renders exactly that, and so does an
 * `aria-label` or `title` on the link or on an element inside it other than
 * an image, which loses both. An image with no alt text
 * renders nothing, so `[![](/diagram.png)](/tech)` would otherwise leave a
 * focusable link with no name.
 *
 * @param node - The hast node Streamdown passes a component as `node`.
 * @returns True when the node renders some non-blank text.
 */
export function hasReplyLabel(node: ReplyHastNode): boolean {
  if (node.type === 'text') {
    return typeof node.value === 'string' && node.value.trim() !== ''
  }
  if (node.type === 'element') {
    // An image renders as its alt text and nothing else, so only the alt
    // names it: an `aria-label` or `title` on the `<img>` is dropped with it.
    if (node.tagName === 'img') return isNonBlank(node.properties?.alt)
    // Any other element keeps its `aria-label` and `title`, which sanitize
    // allows, and either names it whatever its content (#626 review).
    if (
      isNonBlank(node.properties?.ariaLabel) ||
      isNonBlank(node.properties?.title)
    ) {
      return true
    }
  }
  return (node.children ?? []).some(hasReplyLabel)
}

/** Is `value` a string with something other than whitespace in it? */
function isNonBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}
