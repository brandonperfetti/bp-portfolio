import type { Project } from '@/payload-types'

/**
 * The one rule for "this Lexical value has words in it", and the case-study
 * rule built on it (#568, #582).
 *
 * @remarks Pure on purpose: the bpOS projection, the projects repo and the
 * Corvus chunker all ask it, and the chunker must not pull in Payload config
 * or `next/cache` to do so. Moved here from `src/lib/bpos/projection.ts`,
 * which re-exports it unchanged.
 */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Characters that render as nothing: Unicode white space and the default
 * ignorable code points. That covers the zero-width, direction, joiner and
 * filler marks an editor paste can carry (U+00AD, U+061C, U+180E,
 * U+200B–U+200F, U+202A–U+202E, U+2060–U+206F, U+FEFF and the rest).
 *
 * @remarks Not `\p{Cf}`: some format characters render visibly on their own,
 * such as U+0600 ARABIC NUMBER SIGN, and a case study of one is not blank
 * (Unicode core spec §9.2).
 */
const INVISIBLE = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu

/**
 * Whether a Lexical document holds any visible text.
 *
 * @remarks The #567 decision is about visible **text**: #567 stores the common
 * emptied state (only blank paragraphs) as `null` at save time, and a body of
 * only tabs, zero-width or direction marks slips past it by design and is
 * nulled here, on #568's acceptance list. An image with no words is not a
 * case study, so non-text nodes do not count.
 */
export const hasVisibleContent = (node: unknown): boolean => {
  if (!isObject(node)) return false
  if (
    typeof node.text === 'string' &&
    node.text.replace(INVISIBLE, '') !== ''
  ) {
    return true
  }
  const children = isObject(node.root) ? [node.root] : node.children
  return Array.isArray(children) && children.some(hasVisibleContent)
}

/**
 * Whether a project has a case study to serve at `/projects/<slug>` (#582).
 *
 * @remarks The bpOS projection's rule ({@link hasVisibleContent}, #568), so
 * the site, Corvus and bpOS agree on which projects have one: a case study
 * holding no visible text is no case study, and the page for it 404s.
 *
 * @param project - Any projection carrying `slug` and `caseStudy`.
 */
export const hasCaseStudy = (
  project: Pick<Project, 'caseStudy' | 'slug'>,
): boolean =>
  typeof project.slug === 'string' &&
  project.slug.length > 0 &&
  Boolean(project.caseStudy) &&
  hasVisibleContent(project.caseStudy)
