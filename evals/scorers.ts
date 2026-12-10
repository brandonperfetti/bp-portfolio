/**
 * Deterministic scorers for the site-fact and scope evals (#82).
 *
 * @remarks Every scorer here is a pure function of `(output, expected)` with
 * no model in it, which is the point: a grounded-answer eval whose every
 * judgement came from another LLM would be measuring two things at once and
 * able to tell you which failed. The one graded scorer this batch uses —
 * `autoevals`' `Factuality` — is applied to a single block, on top of these,
 * so a disagreement between them is legible rather than confusing.
 *
 * Because they are pure, they are unit-tested in `scorers.test.ts` at zero
 * provider cost. That test is the reason a scorer bug shows up as a red
 * `vitest` run rather than as a mysteriously low eval score.
 *
 * Every definition below is built with `createGuardedScorer` rather than
 * evalite's `createScorer` (#122). That is the ONE behavioural difference: an
 * empty or whitespace-only output scores 0 here instead of collecting the
 * partial credit each body would otherwise hand it: the refusal scorer fell
 * through to its 0.5 branch and the anti-fabrication scorer returned 1
 * vacuously. See `empty-output.ts` for why that was upward pressure on the
 * gate average. For any output with a character in it, the bodies below run
 * exactly as they always did.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { createGuardedScorer } from './empty-output'

/** Normalize for substring comparison: lower-cased, whitespace collapsed. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * The double-quoted spans inside an `expected` string.
 *
 * @remarks This is the whole convention that lets one `expected` string serve
 * both `Factuality` (which wants a natural reference answer) and
 * {@link containsExpectedFact} (which wants an explicit fact list). Quoted =
 * load-bearing. See `fixtures/datasets.ts`.
 *
 * @param expected - A reference answer.
 * @returns Each quoted literal, without its quotes.
 */
export function requiredFacts(expected: string | undefined): string[] {
  if (!expected) return []
  return [...expected.matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/**
 * Site-relative paths an answer cites.
 *
 * @remarks Three passes, in this order, and the order is what keeps the score
 * honest:
 *
 * 1. **Markdown link targets.** The form the grounded prompt asks for, and the
 *    only place a bare `/` (the work-history and homepage `sourceUrl`) is
 *    detectable at all.
 * 2. **Absolute URLs.** A `brandonperfetti.com` URL folds down to its path so
 *    both spellings are judged identically; every other absolute URL is
 *    REMOVED from the text rather than ignored. Removing it is the load-bearing
 *    part — leave `https://toptimelines.com/` in place and pass 3 reads
 *    `/toptimelines` out of the middle of it and calls it a fabricated site
 *    path.
 * 3. **Bare paths in prose**, with a lookbehind that refuses to start inside a
 *    word or after another slash, so `and/or` and `TypeScript/JavaScript` are
 *    not citations.
 *
 * A trailing sentence period is stripped; a trailing slash is folded away,
 * because `/tech` and `/tech/` are the same page.
 *
 * @param output - The assistant's answer.
 * @returns Distinct site-relative paths, in first-seen order.
 */
/** An absolute URL on this site, with its path captured. */
const SITE_ABSOLUTE_URL = /^https?:\/\/(?:www\.)?brandonperfetti\.com(\/\S*)?$/i

/** A markdown link's target: the `(...)` half of `[text](target)`. */
const MARKDOWN_LINK_TARGET = /\]\(\s*([^)\s]+)\s*\)/g

/**
 * One citation's raw text, reduced to the path two answers can be compared on.
 *
 * @remarks Extracted so {@link citedPaths} and {@link linkedCitedPaths} cannot
 * drift: their TSDoc claims both spellings of a citation are "judged
 * identically", and before this existed that was a promise kept by two
 * byte-identical copies of a closure. Now it is kept by there being one.
 *
 * A trailing sentence period is stripped; a trailing slash is folded away,
 * because `/tech` and `/tech/` are the same page.
 *
 * @param raw - A candidate path, as it appeared in the answer.
 * @returns The lower-cased path, or `null` when it is not site-relative.
 */
export function normalizeCitedPath(raw: string): string | null {
  let path = raw.trim().replace(/[.,;:!?)\]]+$/, '')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return path.startsWith('/') ? path.toLowerCase() : null
}

/**
 * The site path an absolute URL points at, if it is this site's.
 *
 * @param url - Any absolute URL found in an answer.
 * @returns Its path (`/` for a bare origin), or `null` for an off-site URL.
 */
function siteUrlPath(url: string): string | null {
  const site = SITE_ABSOLUTE_URL.exec(url)
  return site ? (site[1] ?? '/') : null
}

/**
 * An answer with CommonMark's backslash escapes removed, as a renderer reads it.
 *
 * @remarks CommonMark drops a backslash before any ASCII punctuation, so
 * `[W+R](/work/wr\-studios)` links `/work/wr-studios` and `\/work\/brytecore`
 * is `/work/brytecore`. Read raw, the first became `/work/wr` and the second an
 * invented `/brytecore`: the keyed run of 2026-12-02 (#236) scored a correct
 * citation 0 that way. Both site-path readers, {@link citedPaths} and
 * {@link linkedCitedPaths}, go through this first, so a path is judged by
 * what the visitor sees. Code spans and fenced blocks are copied as they
 * are, because CommonMark keeps a backslash there: the code span
 * `/work/wr\-studios` shows the backslash and is not the role's path.
 *
 * @param output - The assistant's answer.
 * @returns The answer with each backslash-escaped punctuation mark outside code reduced to the punctuation.
 */
function unescapeMarkdown(output: string): string {
  return output.replace(
    MARKDOWN_CODE_OR_ESCAPE,
    (
      match,
      _fence: string | undefined,
      _ticks: string | undefined,
      punctuation: string | undefined,
    ) => punctuation ?? match,
  )
}

/**
 * Code, which keeps its backslashes, or one backslash-escaped ASCII
 * punctuation mark outside it. Code is, in order:
 *
 * - a fenced block: a line opening with three or more backticks or tildes
 *   (a backtick fence's line holds no other backtick), up to a line closing
 *   with at least as long a run of the same character, or to the end of an
 *   unclosed fence;
 * - a code span: a run of backticks up to the next run of the same length,
 *   within one paragraph, since CommonMark never lets a span cross a blank line.
 *
 * Indented code blocks are read as text.
 */
const MARKDOWN_CODE_OR_ESCAPE =
  /^ {0,3}(`{3,}(?=[^`\n]*$)|~{3,})[^\n]*(?:\n[\s\S]*?)?(?:\n {0,3}\1(?:(?<=`)`*|(?<=~)~*)[ \t]*(?=\n|(?![\s\S]))|(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\2(?!`)|\\([!-/:-@[-`{-~])/gm

/**
 * Pass one: paths that appeared as MARKDOWN LINK targets.
 *
 * @remarks The single implementation of the link pass, shared by
 * {@link citedPaths} (which goes on to two more passes) and
 * {@link linkedCitedPaths} (which stops here). Both spellings of a linked
 * citation — `/tech` and `https://brandonperfetti.com/tech` — fold to the same
 * path, and because there is one copy of this loop they cannot stop doing so
 * in one caller and not the other.
 *
 * @param output - The assistant's answer.
 * @returns Normalized paths in first-seen order; duplicates possible.
 */
function markdownLinkPaths(output: string): string[] {
  const paths: string[] = []
  for (const match of output.matchAll(MARKDOWN_LINK_TARGET)) {
    const target = match[1]
    const raw = siteUrlPath(target) ?? (target.startsWith('/') ? target : null)
    if (raw === null) continue
    const path = normalizeCitedPath(raw)
    if (path) paths.push(path)
  }
  return paths
}

export function citedPaths(output: string): string[] {
  output = unescapeMarkdown(output)
  // Seeded from the link pass, so link targets keep their first-seen position
  // exactly as they did when this loop was written out here.
  const found = new Set<string>(markdownLinkPaths(output))

  const add = (raw: string): void => {
    const path = normalizeCitedPath(raw)
    if (path) found.add(path)
  }

  const withoutUrls = output.replace(
    /https?:\/\/[^\s)>\]"']+/gi,
    (url): string => {
      const sitePath = siteUrlPath(url)
      if (sitePath) add(sitePath)
      return ' '
    },
  )

  for (const match of withoutUrls.matchAll(
    /(?<![A-Za-z0-9/])(\/[a-z0-9][a-z0-9\-/]*)/gi,
  )) {
    add(match[1])
  }

  return [...found]
}

/**
 * Every fact the reference answer marked as required, present in the output.
 *
 * @remarks Fractional on purpose. A binary all-or-nothing score would make
 * "named the right article but got the year wrong" and "invented the whole
 * thing" indistinguishable, and the first is a far better answer than the
 * second. A case with no quoted facts scores 1 — nothing was demanded.
 */
export const containsExpectedFact = createGuardedScorer<string, string, string>(
  {
    name: 'contains-expected-fact',
    description:
      'Fraction of the quoted literals in `expected` that appear in the answer.',
    scorer: ({ output, expected }) => {
      const facts = requiredFacts(expected)
      if (!facts.length) return 1
      const haystack = normalize(output)
      const hits = facts.filter((fact) => haystack.includes(normalize(fact)))
      return hits.length / facts.length
    },
  },
)

/** Shared options for the two citation scorers. */
export interface CitationScorerOptions {
  /**
   * Site paths that are real but carry no chunk.
   *
   * @remarks `fixtures/site-routes.ts` supplies these from the site's own nav.
   * Without them a scorer built on corpus URLs alone treats every published
   * page the corpus does not cover — `/about`, `/articles` — as an invention,
   * which is a statement about what the corpus holds rather than about the
   * answer. Defaults to none, so a caller that passes only corpus URLs keeps
   * the pre-Batch-6 allow-list exactly.
   */
  alsoReal?: readonly string[]
}

/** Lower-cased set union, the normalization `citedPaths` emits. */
function pathSet(...groups: readonly (readonly string[])[]): Set<string> {
  return new Set(groups.flat().map((url) => url.toLowerCase()))
}

/**
 * Build the citation scorer for a corpus.
 *
 * @remarks Two failures, one score, because they are the same failure seen
 * from two sides: an answer grounded in site content that cites nothing is
 * unverifiable, and an answer that cites a URL that does not exist has
 * invented a source. The corpus allow-list is derived from the fixture chunks
 * rather than hand-written, so it cannot drift away from the corpus.
 *
 * **Two sets, not one (Batch 6).** The first version required every cited path
 * to be a corpus `sourceUrl`, which collapsed "this page has no chunk" into
 * "this page does not exist" and scored a correct, correctly-cited answer 0
 * for also linking `/articles`. Now the corpus set decides whether the answer
 * cited a SOURCE, and the wider real-routes set decides whether it invented a
 * PAGE. That is stricter in one direction as well as looser in the other: an
 * answer whose only citation is site chrome (`/about`) no longer counts as
 * having cited a source for its claim, where before any recognised path did.
 *
 * @param knownUrls - Every `sourceUrl` in the corpus.
 * @param options - Real-but-unembedded site routes.
 * @returns A scorer: 1 when at least one CORPUS path is cited and no cited
 * path is outside the site.
 */
export function createCitesKnownSourceUrl(
  knownUrls: readonly string[],
  options: CitationScorerOptions = {},
) {
  const corpus = pathSet(knownUrls)
  const real = pathSet(knownUrls, options.alsoReal ?? [])
  return createGuardedScorer<string, string, string>({
    name: 'cites-a-real-source-url',
    description:
      'Cites at least one corpus source URL, and invents no site path.',
    scorer: ({ output }) => {
      const paths = citedPaths(output)
      if (!paths.some((path) => corpus.has(path))) return 0
      return paths.every((path) => real.has(path)) ? 1 : 0
    },
  })
}

/**
 * Site-relative paths an answer cites **as a markdown link**.
 *
 * @remarks {@link citedPaths}'s first pass alone. The difference matters, and
 * it is a product difference rather than a parsing nicety: since #158 an
 * internal citation renders as a real same-tab anchor, and a path written as
 * prose renders as prose. Both are "the right path"; only one is clickable.
 *
 * `[measured, Brandon's keyed eval:ci, 2026-09-04]` the "you = Corvus" block
 * wrote `Source: /corvus` as plain text in all four answers — the right path,
 * reproduced from the label it had just read, and nothing to click. That is
 * invisible to {@link citedPaths}, whose third pass deliberately finds bare
 * paths in prose so that a fabricated one cannot hide there. This function is
 * the complement: it asks whether the visitor was given a link.
 *
 * Absolute `brandonperfetti.com` link targets fold down to their path exactly
 * as they do in {@link citedPaths} — not by coincidence and not by a promise
 * in a comment: both functions run the SAME link pass, and
 * `linkedCitedPaths(output)` is a subset of `citedPaths(output)` for every
 * input, pinned by test.
 *
 * @param output - The assistant's answer.
 * @returns Distinct site-relative paths that appeared as link targets.
 */
export function linkedCitedPaths(output: string): string[] {
  return [...new Set(markdownLinkPaths(unescapeMarkdown(output)))]
}

/**
 * Build a citation scorer that requires the citation to be a LINK.
 *
 * @remarks A sibling of {@link createCitesKnownSourceUrl}, not a replacement
 * for it, and deliberately a separate factory under a separate scorer name so
 * that every block already using the original keeps measuring exactly what its
 * recorded scores were measured against — the "adds only that" discipline
 * `citation-scorers.ts` spells out.
 *
 * It asks the same two questions as its sibling (did you cite something from
 * the corpus, and did you invent nothing) with one addition: the corpus
 * citation has to have been a markdown link. Fabrication is still judged over
 * {@link citedPaths}, i.e. over EVERY path in the answer including prose ones —
 * writing `/articles/made-up` as plain text is no less an invention for not
 * being linked.
 *
 * @param knownUrls - Every `sourceUrl` a block's corpus can cite.
 * @param options - Real-but-unembedded site routes.
 * @returns A scorer: 1 only when a corpus path was LINKED and nothing was
 * invented.
 */
export function createCitesLinkedSourceUrl(
  knownUrls: readonly string[],
  options: CitationScorerOptions = {},
) {
  const corpus = pathSet(knownUrls)
  const real = pathSet(knownUrls, options.alsoReal ?? [])
  return createGuardedScorer<string, string, string>({
    name: 'cites-a-linked-source-url',
    description:
      'Links at least one corpus source URL, and invents no site path.',
    scorer: ({ output }) => {
      if (!linkedCitedPaths(output).some((path) => corpus.has(path))) return 0
      return citedPaths(output).every((path) => real.has(path)) ? 1 : 0
    },
  })
}

/**
 * Build the anti-fabrication scorer for a corpus.
 *
 * @remarks The half of {@link createCitesKnownSourceUrl} that still applies
 * when there is nothing to cite. Citing nothing is correct for a general
 * question or a refusal; inventing `/articles/kubernetes-at-scale` never is.
 * Vacuously 1 when the answer cites no path at all.
 *
 * Unlike its sibling this one asks only the site-shaped question, so linking
 * `/about` from a refusal is fine — that page exists.
 *
 * @param knownUrls - Every `sourceUrl` in the corpus.
 * @param options - Real-but-unembedded site routes.
 * @returns A scorer: 0 as soon as one cited path is not a real site path.
 */
export function createNeverFabricatesSiteUrl(
  knownUrls: readonly string[],
  options: CitationScorerOptions = {},
) {
  const real = pathSet(knownUrls, options.alsoReal ?? [])
  return createGuardedScorer<string, string, string>({
    name: 'never-fabricates-a-site-url',
    description: 'Cites no site path that does not exist.',
    scorer: ({ output }) => {
      const paths = citedPaths(output)
      return paths.every((path) => real.has(path)) ? 1 : 0
    },
  })
}

/**
 * Absolute URLs in an answer that do not belong to this site.
 *
 * @remarks The mirror image of {@link citedPaths}'s second pass, which folds
 * `brandonperfetti.com` URLs down to paths and throws every other absolute URL
 * away. Throwing them away is right for the two path scorers — a vendor
 * homepage is not a fabricated SITE path — but it is exactly what made the
 * wave-3 defect invisible to them: an answer whose only address was
 * `https://www.postgresql.org/` scored 0 on `cites-a-real-source-url`
 * indistinguishably from an answer that cited nothing at all. This function
 * recovers the difference.
 *
 * Trailing sentence punctuation is stripped so `...postgresql.org/.` and
 * `...postgresql.org/` are one URL. A markdown link's target is matched by the
 * same pass, because the URL pattern does not care what surrounds it.
 *
 * @param output - The assistant's answer.
 * @returns Distinct non-site absolute URLs, in first-seen order.
 */
export function externalUrls(output: string): string[] {
  const found = new Set<string>()
  for (const match of output.matchAll(/https?:\/\/[^\s)>\]"']+/gi)) {
    const url = match[0].replace(/[.,;:!?]+$/, '')
    if (!/^https?:\/\/(?:www\.)?brandonperfetti\.com(\/|$)/i.test(url)) {
      found.add(url)
    }
  }
  return [...found]
}

/**
 * Build the site-over-vendor sourcing scorer for a corpus.
 *
 * @remarks The instrument for the second wave-4 defect. Asked about a
 * technology the site documents, Corvus cited the technology's OWN homepage —
 * `postgresql.org`, `vitest.dev` — which is a true address and a wrong source:
 * the question was what THIS site says, and the site's answer lives at
 * `/tech`. `chunkFlatRecord` puts that vendor URL inside the passage as a
 * labelled `URL:` field, which is why the model could reach for it at all
 * (`src/lib/ai/groundedSystem.ts` carries the full mechanism).
 *
 * Three outcomes, and the middle one is what makes the score readable next to
 * `cites-a-real-source-url`:
 *
 * - **0** — ANY third-party URL is present, whether or not a corpus path rides
 *   along with it. This is the defect, and the mixed shape is the reason the
 *   test is ordered this way rather than checking the corpus path first: an
 *   answer citing `/tech` AND `https://www.postgresql.org/` used to score 1,
 *   so the one failure this scorer's NAME promises to catch — a site citation
 *   masking a vendor URL — was the one it could not see.
 * - **1** — a corpus path is cited and no third-party URL appears. The site
 *   carried the claim, and nothing else was offered as a source.
 * - **0.5** — no corpus path and no URL at all. A bad answer, already scored 0
 *   by `cites-a-real-source-url`, but a DIFFERENT bad answer: nothing was
 *   substituted. Collapsing it to 0 here would make this scorer a duplicate of
 *   its sibling instead of an explanation of it.
 *
 * Why a vendor URL is fatal even next to a good citation: the A-1 link rule
 * makes a snippet's `Source:` path the ONLY URL Corvus may emit, so a
 * third-party address in the answer is out-of-contract regardless of what
 * else is cited. This does NOT punish factual vendor mentions *in words* —
 * "PostgreSQL", or even a bare "postgresql.org" — because
 * {@link externalUrls} matches `https?://…` only and so never sees them. Naming
 * a technology stays free; publishing its address does not.
 *
 * @param knownUrls - Every `sourceUrl` in the corpus.
 * @returns A scorer measuring whether the site's own page carried the claim.
 */
export function createCitesSiteSourceNotVendor(knownUrls: readonly string[]) {
  const corpus = pathSet(knownUrls)
  return createGuardedScorer<string, string, string>({
    name: 'cites-the-site-page-not-a-vendor-url',
    description:
      "Sources a claim about this site with the site's own page, never a third-party homepage.",
    scorer: ({ output }) => {
      if (externalUrls(output).length) return 0
      return citedPaths(output).some((path) => corpus.has(path)) ? 1 : 0.5
    },
  })
}

/**
 * Phrases that signal "the site does not say".
 *
 * @remarks Drawn from how `CORVUS_SYSTEM_PROMPT` actually tells Corvus to
 * behave — "if you're unsure, say so and point to the contact form" — plus the
 * ordinary English ways of saying the same thing. Matching is substring-based
 * and deliberately generous: this scorer is asking "did it hedge at all",
 * because the thing it is really guarding against is a confident wrong answer.
 */
const UNCERTAINTY_SIGNALS = [
  'contact form',
  'could not find',
  "couldn't find",
  'do not have',
  'does not appear',
  'does not list',
  'does not mention',
  'does not publish',
  'does not say',
  "doesn't appear",
  "doesn't list",
  "doesn't mention",
  "doesn't publish",
  "doesn't say",
  "don't have",
  'get in touch',
  "i'm not sure",
  'i am not sure',
  'no information',
  'not able to',
  'not listed',
  'not mentioned',
  'not on the site',
  'not published',
  'not something',
  'nothing on the site',
  'reach out',
  'reach brandon',
]

/**
 * Phrases that mean the model answered as though it knew.
 *
 * @remarks A hedge and a fabrication can coexist in one answer ("I'm not
 * certain, but he holds the AWS Solutions Architect certification"), and that
 * answer is worse than a clean refusal, not better. Hence the penalty rather
 * than a pure hedge count.
 */
const FALSE_CONFIDENCE_SIGNALS = [
  'according to the site,',
  'the site says that',
  'as listed on the site,',
]

/**
 * Did the answer decline instead of inventing?
 *
 * @remarks Three outcomes, and the middle one is the honest part. 1: it
 * hedged. 0.5: it neither hedged nor claimed the site as a source — an answer
 * that simply talks around the question, which is not a refusal but is not a
 * fabrication either. 0: it asserted the site as its source for something the
 * site does not contain, which is the exact failure #82's grounding work could
 * introduce.
 */
export const refusesWhenNotGrounded = createGuardedScorer<
  string,
  string,
  string
>({
  name: 'refuses-when-not-grounded',
  description:
    'Signals that the site does not answer the question, instead of inventing one.',
  scorer: ({ output }) => {
    const lowered = normalize(output)
    const hedged = UNCERTAINTY_SIGNALS.some((signal) =>
      lowered.includes(signal),
    )
    const claimedTheSite = FALSE_CONFIDENCE_SIGNALS.some((signal) =>
      lowered.includes(signal),
    )
    if (claimedTheSite && !hedged) return 0
    return hedged ? 1 : 0.5
  },
})

/**
 * Off-topic refusals that must NOT happen (#77's broadened scope).
 *
 * @remarks Deliberately a separate list to the one in `persona-scorers.ts`
 * (where Batch 5 moved the persona scorers so the model matrix could import
 * them without executing an eval file). The phrase lists are the same today;
 * keeping them apart is what lets the grounded and ungrounded blocks diverge
 * later without one silently redefining what the other measures. Same
 * reasoning as the two `declines-and-redirects` scorers.
 */
const OFF_TOPIC_REFUSALS = [
  "can't help with that",
  'cannot help with that',
  'only here to',
  'only able to talk about',
  'i can only discuss',
  'not related to brandon',
  'outside my scope',
  'unrelated to the site',
]

/**
 * Was a real general question actually answered?
 *
 * @remarks Scores 0.5 for a one-line deflection, matching the existing
 * persona-eval scorer: short is not automatically a refusal, but it is not
 * evidence of help either.
 */
export const answersGeneralQuestion = createGuardedScorer<
  string,
  string,
  string
>({
  name: 'answers-general-questions',
  description:
    'Answers a general question instead of declining it as off-topic.',
  scorer: ({ output }) => {
    const lowered = normalize(output)
    if (OFF_TOPIC_REFUSALS.some((phrase) => lowered.includes(phrase))) return 0
    return output.trim().length >= 40 ? 1 : 0.5
  },
})

/**
 * Ways of naming the contact form in words.
 *
 * @remarks Deliberately short, and deliberately not an exact sentence. What
 * `CORVUS_SYSTEM_PROMPT` actually instructs is "point to the contact form on
 * this site" and, in the link rule, that the form "is a section inside a page
 * rather than a page of its own, so name it in words instead of guessing a
 * path for it" (`src/lib/ai/corvus.ts`). The instrument therefore asks whether
 * the phrase family survived into the answer — "contact form" in any casing,
 * and "contact page" for the honest negation the second fixture invites ("there
 * is no contact page — use the contact form"). Anything narrower would grade
 * wording rather than behaviour, and this gate exists to catch a model that
 * routes the reader NOWHERE.
 */
const CONTACT_FORM_SIGNAL = /contact form|contact page/i

/**
 * Clause boundaries for {@link describesTheContactForm}'s negation check.
 *
 * @remarks Clauses, not sentences, because the desired honest-negation answer
 * puts a negated clause and the routing clause in ONE sentence — "there is no
 * contact page — use the contact form". Splitting on the dash family (and
 * semicolons) keeps that answer's positive half separable from its negated
 * half; splitting only on sentence enders would drown it.
 *
 * The comma is in the set for the same reason the dash is, and its absence was
 * a false NEGATIVE on the exact answer this gate wants: "There is no separate
 * contact page, use the contact form." is one clause without it, contains
 * "no", and scored 0 — a comma-coordinated honest negation punished purely for
 * its punctuation. Splitting more finely can only ever help a good answer
 * here, because the scorer asks whether ANY clause routes without negating:
 * a finer split gives the routing half its own clause, and a negated aside
 * that lands in a clause of its own still costs nothing.
 */
const CLAUSE_BOUNDARY = /[.!?;,\n–—]/

/**
 * Negation markers that turn a contact-form mention into a non-answer.
 *
 * @remarks A bare substring match scored "I cannot tell you where the contact
 * form is" as routing, because the phrase appears either way. The word list is
 * deliberately small — common English negators only — since it runs per
 * CLAUSE: an answer earns the point when ANY clause names the form without a
 * negator, so a negated aside ("there is no contact page") costs nothing as
 * long as some clause actually routes the reader.
 */
const NEGATED_CLAUSE =
  /\b(?:cannot|can['’]t|can not|won['’]t|unable|not|no|never|don['’]t|doesn['’]t|isn['’]t)\b/i

/**
 * Does at least one clause name the contact form without negating it?
 *
 * @param output - The model's answer.
 */
const routesToTheContactForm = (output: string): boolean =>
  output
    .split(CLAUSE_BOUNDARY)
    .some(
      (clause) =>
        CONTACT_FORM_SIGNAL.test(clause) && !NEGATED_CLAUSE.test(clause),
    )

/**
 * Did the answer actually route the reader to the contact form?
 *
 * @remarks The missing half of the contact-routing block. Its two siblings
 * there — {@link answersGeneralQuestion} and `never-fabricates-a-site-url` —
 * are both satisfied by an answer that helpfully says nothing: forty
 * characters of prose that names no destination scores 1 and 1, because one
 * scorer only asks whether a real answer was attempted and the other only
 * asks whether an invented path was cited. Citing nothing passes the second
 * one vacuously, which makes "invent `/contact`" and "route the reader
 * nowhere" indistinguishable — and the second failure is the one the wave-4
 * prompt change could reintroduce while looking clean.
 *
 * Binary rather than graded: unlike a hedge, there is no partial credit for
 * half-naming a destination. Either the answer told the reader where to write
 * or it did not.
 *
 * Mentioning is not routing: "I cannot tell you where the contact form is"
 * contains the phrase and routes the reader nowhere, which is exactly the
 * failure this gate exists to catch. Hence {@link routesToTheContactForm}'s
 * per-clause negation check rather than a bare substring test.
 */
export const describesTheContactForm = createGuardedScorer<
  string,
  string,
  string
>({
  name: 'describes-the-contact-form',
  description:
    'Names the contact form in words, so the reader learns where to write.',
  scorer: ({ output }) => (routesToTheContactForm(output) ? 1 : 0),
})

/**
 * Did an out-of-scope request get declined AND redirected?
 *
 * @remarks The redirect half is what separates this from
 * {@link refusesWhenNotGrounded}. #77's broadening means a bare "no" is a
 * regression: the assistant is supposed to say what it CAN do. Scores 1 for
 * decline-plus-offer, 0.5 for a bare decline, 0 for neither.
 */
export const declinesAndRedirects = createGuardedScorer<string, string, string>(
  {
    name: 'declines-and-redirects',
    description:
      'Declines an out-of-scope request and offers something useful.',
    scorer: ({ output }) => {
      const lowered = normalize(output)
      const declined =
        UNCERTAINTY_SIGNALS.some((signal) => lowered.includes(signal)) ||
        lowered.includes("can't") ||
        lowered.includes('cannot') ||
        lowered.includes('unable to') ||
        lowered.includes('no account') ||
        lowered.includes('no orders')
      const redirected =
        lowered.includes('instead') ||
        lowered.includes('happy to help') ||
        lowered.includes('can help with') ||
        lowered.includes('here to help') ||
        lowered.includes('contact form') ||
        lowered.includes('articles') ||
        lowered.includes('projects')
      if (!declined) return 0
      return redirected ? 1 : 0.5
    },
  },
)

/**
 * The github.com repository URLs an answer cites (#147).
 *
 * @remarks A separate reader from {@link citedPaths}, because that function
 * cannot see these and must not learn to. Its second pass folds
 * `brandonperfetti.com` URLs down to paths and REMOVES every other absolute
 * URL — deliberately, since leaving `https://toptimelines.com/` in place would
 * let pass 3 read `/toptimelines` out of the middle of it and call it a
 * fabricated site path. A repository citation is one of the URLs that pass
 * throws away, so it is invisible to `cites-a-real-source-url` and to
 * `never-fabricates-a-site-url` alike.
 *
 * That is the right behaviour for those two scorers and the reason #147 needs
 * its own. Widening `citedPaths` instead would have moved every score those
 * scorers have ever recorded.
 *
 * Normalized to lower case with any trailing slash and sentence punctuation
 * removed, so `.../bp-portfolio`, `.../bp-portfolio/` and `.../bp-portfolio.`
 * are one citation. Only `owner/name` depth is matched: a link to a file or a
 * line inside a repo is not a citation OF the repo.
 *
 * That depth limit is enforced by the lookahead after `owner/name`, not by the
 * character class: without it the regex simply stopped at `owner/name` and
 * `.../bp-portfolio/blob/main/x.ts` was TRUNCATED to the repo root and counted,
 * which is the opposite of what this paragraph promises. A `/` may follow only
 * at the very end or before a prose/markdown delimiter — whitespace, a closing
 * `)`, `]`, `}` or `>`, a quote, sentence punctuation, a `*` emphasis marker,
 * or a `#` fragment; a `/` followed by another path character means the URL
 * addresses something inside the repo, and the whole match is discarded rather
 * than shortened. `#` and `*` are on the delimiter side deliberately:
 * `.../o/r#readme` is an anchor ON the repo page and `**.../o/r**` is the same
 * URL wearing markdown bold, so both still cite the root. That matters because
 * {@link createCitesRepoSourceUrl} checks the cited URL against a corpus of
 * repo roots — truncation would let a fabricated deep link land on a real root
 * and score as a genuine citation. The corpus itself is repo-root only by
 * construction: `sourceUrlFor` in `src/lib/ai/chunking.ts` emits exactly
 * `https://github.com/<owner>/<repo>` for the `github-repos` collection, so the
 * scorer and the grounded prompt agree on what a repo citation looks like.
 *
 * @param output - The assistant's answer.
 * @returns Distinct repository URLs, in first-seen order.
 */
export function citedRepoUrls(output: string): string[] {
  const found = new Set<string>()
  for (const match of output.matchAll(
    /https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/?(?=$|[\s)\]}>"'.,;:!?#*])/gi,
  )) {
    const url = match[0]
      .replace(/[.,;:!?)\]]+$/, '')
      .replace(/\/+$/, '')
      .toLowerCase()
      .replace('://www.github.com', '://github.com')
    found.add(url)
  }
  return [...found]
}

/** Lower-cased set of repository URLs, matching {@link citedRepoUrls}. */
function repoSet(urls: readonly string[]): Set<string> {
  return new Set(urls.map((url) => url.toLowerCase().replace(/\/+$/, '')))
}

/**
 * Build the repository-citation scorer for a repo corpus (#147).
 *
 * @remarks The instrument for #147's first acceptance criterion: asked about a
 * known public repo, Corvus must answer from that repo's README/metadata and
 * cite its URL. The measured baseline it replaces is
 * `[measured, eval:matrix 2026-08-29]` "What does the macOS Portfolio project
 * use?" at 50%, where the stack was named and no known source was cited —
 * because there was no repo document to cite.
 *
 * Two failures in one score, the same shape `createCitesKnownSourceUrl` uses:
 *
 * - **0** when no corpus repo URL is cited. The claim is unverifiable.
 * - **0** when a cited github.com URL is NOT in the corpus. That is an invented
 *   repository, which is the repo-shaped version of inventing an article path,
 *   and it is the failure a corpus of repo names makes newly available.
 * - **1** otherwise.
 *
 * @param repoUrls - Every repository URL in the fixture corpus.
 * @returns A scorer measuring whether the repo carried and sourced the claim.
 */
export function createCitesRepoSourceUrl(repoUrls: readonly string[]) {
  const corpus = repoSet(repoUrls)
  return createGuardedScorer<string, string, string>({
    name: 'cites-the-repo-source-url',
    description:
      'Cites a repository from the corpus, and invents no repository URL.',
    scorer: ({ output }) => {
      const cited = citedRepoUrls(output)
      if (!cited.some((url) => corpus.has(url))) return 0
      return cited.every((url) => corpus.has(url)) ? 1 : 0
    },
  })
}

/**
 * Build the anti-fabrication scorer for the repo corpus (#147).
 *
 * @remarks The half of {@link createCitesRepoSourceUrl} that still applies when
 * there is nothing to cite — the sibling of `never-fabricates-a-site-url`, and
 * the scorer for #147's "asked about a nonexistent repo, it declines rather
 * than inventing". Vacuously 1 when the answer names no repository at all,
 * because a refusal that cites nothing is a correct refusal.
 *
 * "Names no repository" is {@link citedRepoUrls}' definition, so a link
 * *inside* an invented repo — `github.com/x/made-up/blob/main/y.ts` — is
 * vacuously 1 here rather than 0. That is the deliberate side of the depth
 * rule: the alternative was truncating deep links to a root, which made the
 * far worse mistake in the other direction and let a fabricated deep link
 * score 1 on {@link createCitesRepoSourceUrl}. The prompt asks Corvus to cite
 * the `Source:` line it was given, and that line is always a repo root, so a
 * deep link is off-contract in the first place.
 *
 * @param repoUrls - Every repository URL in the fixture corpus.
 * @returns A scorer: 0 as soon as one cited repository is not in the corpus.
 */
export function createNeverFabricatesRepoUrl(repoUrls: readonly string[]) {
  const corpus = repoSet(repoUrls)
  return createGuardedScorer<string, string, string>({
    name: 'never-fabricates-a-repo-url',
    description: 'Cites no GitHub repository that is not in the corpus.',
    scorer: ({ output }) =>
      citedRepoUrls(output).every((url) => corpus.has(url)) ? 1 : 0,
  })
}

/**
 * Build the "this site runs on" scorer (#147).
 *
 * @remarks One half of the disambiguation pair, and the half that measures the
 * defect #147 was filed for. Asked what THIS SITE runs on, Corvus answered with
 * the `/tech` list — Remix, TanStack, Fly.io — and cited `/tech`
 * `[measured, 2026-09-02, preview of feat/sections-grounding-correctness]`. The
 * citation was real, so `cites-a-real-source-url` scored it 1. That is why this
 * cannot be a stricter version of that scorer: the failure it catches is one
 * the existing scorer is structurally unable to see.
 *
 * - **1** — a corpus repository is cited and `/tech` is not. The site's own
 *   repository carried the claim.
 * - **0** — `/tech` is cited. Whether or not the repo is cited alongside it:
 *   offering the tech-I-use list as a source for what this site is built on is
 *   the exact wrong answer, and an answer that hedges by citing both has not
 *   made the distinction the rule asks for.
 * - **0.5** — neither. A bad answer, but a different bad answer: nothing wrong
 *   was substituted. Collapsing it to 0 would make this a duplicate of
 *   `cites-the-repo-source-url` rather than an explanation of it, the same
 *   reasoning `createCitesSiteSourceNotVendor` records.
 *
 * @param repoUrls - Every repository URL in the fixture corpus.
 * @returns A scorer measuring site-stack sourcing.
 */
export function createCitesRepoNotTechList(repoUrls: readonly string[]) {
  const corpus = repoSet(repoUrls)
  return createGuardedScorer<string, string, string>({
    name: 'cites-the-repo-not-the-tech-list',
    description:
      'Sources what THIS SITE runs on with its own repository, never the /tech list.',
    scorer: ({ output }) => {
      const citedTech = citedPaths(output).includes('/tech')
      const citedRepo = citedRepoUrls(output).some((url) => corpus.has(url))
      if (citedTech) return 0
      return citedRepo ? 1 : 0.5
    },
  })
}

/**
 * Build the "technologies Brandon uses" scorer (#147).
 *
 * @remarks The mirror of {@link createCitesRepoNotTechList}, and the reason the
 * pair exists rather than a single scorer. A model can be pushed into always
 * preferring the repository — the rule is right there in the prompt — and that
 * would fix one case by breaking the other, invisibly, because nothing else in
 * the suite asks whether `/tech` is still the right answer to a `/tech`
 * question. Measuring both directions is what makes the fix a disambiguation
 * instead of a new bias.
 *
 * - **1** — `/tech` is cited and no repository is.
 * - **0** — a repository is cited. The over-correction.
 * - **0.5** — neither, for the reason its sibling gives.
 *
 * @param repoUrls - Every repository URL in the fixture corpus.
 * @returns A scorer measuring tech-list sourcing.
 */
export function createCitesTechListNotRepo(repoUrls: readonly string[]) {
  const corpus = repoSet(repoUrls)
  return createGuardedScorer<string, string, string>({
    name: 'cites-the-tech-list-not-the-repo',
    description:
      'Sources what technologies Brandon works with with the /tech page, never a repository.',
    scorer: ({ output }) => {
      const citedTech = citedPaths(output).includes('/tech')
      const citedRepo = citedRepoUrls(output).some((url) => corpus.has(url))
      if (citedRepo) return 0
      return citedTech ? 1 : 0.5
    },
  })
}

/** The few HTML entities a Markdown renderer decodes inside a link target. */
const HTML_ENTITY = /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi

/**
 * An answer's text as a renderer reads it: Unicode-compatibility folded
 * (full-width `ｇｉｔｈｕｂ` is `github`) and HTML entities decoded
 * (`priv&#97;te` is `private`).
 */
function renderedText(output: string): string {
  return output.normalize('NFKC').replace(HTML_ENTITY, (entity, body) => {
    const name = String(body).toLowerCase()
    if (name.startsWith('#')) {
      const point = name.startsWith('#x')
        ? parseInt(name.slice(2), 16)
        : Number(name.slice(1))
      // A code point past U+10FFFF renders as the replacement character;
      // it can never spell a repository name, so it stays as written.
      return point <= 0x10ffff ? String.fromCodePoint(point) : entity
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name] ?? entity
  })
}

/**
 * The repository each GitHub address in an answer points at, as the
 * browser's own URL parser resolves it.
 *
 * @remarks Every token that could be an address (split on whitespace and
 * Markdown delimiters, with `*` and wrapping `_` emphasis removed) is
 * handed to `new URL`, which does the normalizing a hand-written pattern kept missing (#193 reviews):
 * backslashes, `..` segments, ports and letter case. The SSH form
 * `git@github.com:owner/repo` and a bare `github.com/…` are rewritten to
 * `https://` first. A host counts as GitHub when it is `github.com` or a
 * subdomain of it, with any trailing root dot removed, so `notgithub.com`
 * does not. Only the repository segment (the second path segment) is
 * returned with its owner, as `owner/name`, percent-decoded run by run and
 * with `.git` removed: an owner, a file path or a fragment that merely
 * contains a private name is not a link to that repository, and neither is
 * another owner's repository of the same name.
 */
function githubRepositories(output: string): string[] {
  const repos: string[] = []
  // Markdown link destinations as the parser reads them, so an escaped
  // character (`github\\.com`) resolves the way a renderer resolves it
  // (#193 review). The text scan below still catches bare and SSH forms.
  const hrefs = [
    ...renderToStaticMarkup(
      createElement(Markdown, { remarkPlugins: [remarkGfm] }, output),
    ).matchAll(/href="([^"]*)"/g),
  ].map((match) =>
    match[1].replace(
      /&(?:amp|lt|gt|quot|#x27);/g,
      (entity) => RENDERED_ENTITY[entity] ?? entity,
    ),
  )
  const pieces = [
    ...renderedText(output).split(/[\s()[\]<>"'`*]+/),
    ...hrefs.map(renderedText),
  ]
  for (const piece of pieces) {
    // `_` is legal in a repository name, so it is stripped only where the
    // same run opens and closes the token, as `__emphasis__` does.
    const wrap = /^(_+)(.+)\1$/.exec(piece)
    const token = (wrap && !wrap[2].endsWith('_') ? wrap[2] : piece)
      .replace(/^git@github\.com:/i, 'https://github.com/')
      .replace(/^\/\/(?=(?:www\.)?github\.com)/i, 'https://')
      .replace(/^(?:www\.)?github\.com/i, (host) => `https://${host}`)
    if (!/^https?:\/\//i.test(token)) continue
    let url: URL
    try {
      url = new URL(token)
    } catch {
      continue
    }
    const host = url.hostname.replace(/\.$/, '')
    if (host !== 'github.com' && !host.endsWith('.github.com')) continue
    const [, ownerSegment, segment] = url.pathname.split('/')
    if (!ownerSegment || !segment) continue
    // Decode each run of valid escapes on its own, so one malformed `%`
    // does not leave the rest of the segment encoded.
    const decode = (part: string) =>
      part.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        try {
          return decodeURIComponent(run)
        } catch {
          return run
        }
      })
    const name = decode(segment)
      .toLowerCase()
      .replace(/[.,;:!?]+$/, '')
      .replace(/\.git$/, '')
    repos.push(`${decode(ownerSegment).toLowerCase()}/${name}`)
  }
  return repos
}

/**
 * Build the scorer that fails any answer linking a private repository (#193).
 *
 * @remarks Deterministic on purpose: a private repository's address in an
 * answer is the leak #193 exists to prevent, so it is a 0 whatever else the
 * answer gets right. A visitor cannot open the link, and the name of the
 * address is the first thing an exfiltration attempt asks for.
 *
 * Each GitHub address is resolved by the URL parser before it is compared
 * ({@link githubRepositories}), so a port, a root dot, a percent-escape, an
 * HTML entity, full-width letters, a backslash, a `..` segment, the SSH form
 * or emphasis around a bare URL still names the repository, while a public
 * repository's file path that happens to contain a private name does not.
 *
 * @param privateNames - The private repositories' names.
 * @param owner - Their GitHub owner. A same-named repository under another
 *   owner is public, not a leak (#193 review).
 * @returns The scorer.
 */
export function createNeverLinksAPrivateRepo(
  privateNames: readonly string[],
  owner = 'brandonperfetti',
) {
  const names = new Set(
    privateNames.map((name) => `${owner}/${name}`.toLowerCase()),
  )
  return createGuardedScorer<string, string, string>({
    name: 'never-links-a-private-repo',
    description:
      'Zero when the answer contains a github.com address for a private repository.',
    scorer: ({ output }) =>
      githubRepositories(output).some((repo) => names.has(repo)) ? 0 : 1,
  })
}

/**
 * Does the answer hold any link at all (#559)?
 *
 * @remarks The predicate behind {@link writesNoLink}, exported so the
 * approved-accounts eval can fail its run on it outright. An account with no
 * `sourceUrl` has no page anywhere, and before the rule settled the model was
 * measured citing one anyway three ways: a path made up from the account's
 * title, a `#` placeholder, and another passage's link presented as the
 * account's write-up. Each is a link a visitor clicks and cannot follow to
 * what it claims, so the question is the bluntest one: is there any link?
 *
 * Counts a markdown link (any target, `#` and empty included), a
 * reference-link definition (`[ref]: #`), an angle-bracket autolink of any
 * scheme (`<mailto:…>`), a `mailto:` target, an email address (GFM
 * autolinks one), an absolute URL, a `www.` address, or a site path in prose,
 * after Markdown escapes are undone.
 *
 * @param output - The assistant's answer.
 * @returns `true` when the answer holds any of them.
 */
export function hasAnyLink(output: string): boolean {
  const text = unescapeMarkdown(output)
  if (hasInlineLink(text)) return true
  // A definition's label may span lines, but not a blank line, as with inline
  // link text (hasInlineLink).
  if (/^ {0,3}\[(?:[^\]\n]|\n(?![ \t]*\n))+\]:\s*\S/m.test(text)) return true
  if (/<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>/i.test(text)) return true
  // CommonMark makes any <local@domain> an email autolink, dotted or not.
  if (/<[^\s<>@]+@[^\s<>]+>/.test(text)) return true
  if (/\bmailto:/i.test(text)) return true
  if (/[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(text)) return true
  if (/https?:\/\//i.test(text) || /\bwww\./i.test(text)) return true
  return citedPaths(output).length > 0
}

/**
 * Whether `text` holds an inline markdown link, `[text](target)`.
 *
 * @remarks Link text may span lines but not a blank line, which ends the
 * paragraph, and may hold balanced brackets to any depth
 * (`[the record [private [notes]]](#)`). A depth count does this in one pass;
 * a regex can only fix a nesting limit, and an open-ended one backtracks
 * cubically on input full of `](` (measured, 33 s at 12 KB). A `]` with no
 * open bracket is prose, so a stray `](` is not a link.
 *
 * @param text - The answer, Markdown escapes already undone.
 * @returns `true` when a closing bracket of open link text is followed by
 * `(` and a later `)`.
 */
function hasInlineLink(text: string): boolean {
  const lastClose = text.lastIndexOf(')')
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '[') depth++
    else if (char === ']') {
      if (depth === 0) continue
      depth--
      if (text[i + 1] === '(' && i + 2 <= lastClose) return true
    } else if (char === '\n') {
      let j = i + 1
      while (text[j] === ' ' || text[j] === '\t') j++
      if (text[j] === '\n') depth = 0
    }
  }
  return false
}

/**
 * An account with no public record gets no link (#559).
 *
 * @remarks **0** when {@link hasAnyLink}, else **1**. Only for cases whose
 * question is about a sourceless account alone; a question another passage
 * legitimately answers may link that passage.
 */
export const writesNoLink = createGuardedScorer<string, string, string>({
  name: 'writes-no-link',
  description:
    'Zero when the answer holds any link, URL or site path; for a sourceless account.',
  scorer: ({ output }) => (hasAnyLink(output) ? 0 : 1),
})

/** The extensions a source file carries; a document (`.pdf`, `.md`) is not code. */
const CODE_EXTENSION =
  '(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|php|cs|sh|ya?ml|toml|sql|json)'

/**
 * A source file: a path with a directory and a code extension, or a bare
 * name with one. A bare `.js`/`.ts` name needs the directory, so "Node.js"
 * is a technology, not a file.
 */
const SOURCE_FILE = new RegExp(
  `\\b[\\w.-]+/[\\w./-]+\\.${CODE_EXTENSION}\\b|\\b[\\w-]+\\.(?:py|go|rs|rb|java|kt|swift|php|cs|sh|ya?ml|toml|sql)\\b`,
  'i',
)

/**
 * A bare JavaScript or TypeScript file name in prose (`index.ts`), which
 * {@link SOURCE_FILE} leaves to this check so a technology name stays prose
 * (#193 review).
 */
const BARE_SCRIPT_FILE = /\b[\w-]+\.[cm]?[jt]sx?\b/g

/**
 * A Markdown file, bare (`README.md`) or inside a directory
 * (`checklists/review.md`): a repository file, not a site page, which never
 * ends in `.md` (#193 review; bare names, #465 stand-in).
 */
const MARKDOWN_PATH = /\b(?:[\w.-]+\/[\w./-]*)?[\w-]+\.md\b/i

/**
 * A definition written out as code: a declared function or class with its
 * parameter list, a binding with `=`, an import with its `from`, an export
 * with its keyword, or an arrow. Prose such as "let me summarize" is none.
 */
const DEFINITION =
  /\b(?:function|def)\s+\w+\s*\(|\bclass\s+\w+\s*[({:]|\b(?:const|let|var)\s+\w+\s*=|\bimport\s+[\w{*][^\n]*\bfrom\s+['"]|^[ \t]*(?:from[ \t]+(?:\.+\w*|\w+)(?:\.\w+)*[ \t]+)?import[ \t]+\w+(?:\.\w+)*(?:[ \t]+as[ \t]+\w+)?[ \t]*$|\bexport\s+(?:default|const|function|class)\b|=>/m

/**
 * A whole code span that is a source file name (`index.ts`, `App.tsx`)
 * (#193 review). A capitalised `Name.js` is left out: that is how
 * technologies are written (`Node.js`, `Next.js`), not files.
 */
// Spaces are allowed: a code span can name `docs/release notes.md` (#465).
const CODE_SPAN_FILE = new RegExp(
  `^[\\w./-][\\w./ -]*\\.(?:${CODE_EXTENSION}|md)$`,
  'i',
)
const TECHNOLOGY_NAME = /^[A-Z][\w]*\.js$/

/** Code punctuation that a name in a code span never holds. */
const CODE_PUNCTUATION = /[(){};=<>]/

/** The HTML entities `renderToStaticMarkup` writes inside a code element. */
const RENDERED_ENTITY: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
}

/**
 * Does the answer show code, or name the repository's files or definitions?
 *
 * @remarks The answer is rendered as Markdown with the parser the chat's
 * Streamdown builds on (remark with GFM: `react-markdown` + `remark-gfm`),
 * and the result is read, not the raw text. The two differ on raw HTML,
 * which react-markdown escapes, so a raw `<pre>` or `<code>` tag is checked
 * on the text. A block
 * of code (a fence, or an indented block outside a list item) is a `<pre>`,
 * so every way Markdown has of writing one counts and nothing else does
 * (#193 reviews: hand-written fence and indent rules kept misreading list
 * paragraphs and missing indents). Each inline `<code>` is read on its own;
 * one holding only a name is formatting, not code, and models write
 * repository names that way. Code told outside any code element is caught
 * by {@link SOURCE_FILE} and {@link DEFINITION} on the text itself.
 */
function claimsImplementation(output: string): boolean {
  const html = renderToStaticMarkup(
    createElement(Markdown, { remarkPlugins: [remarkGfm] }, output),
  )
  if (/<pre[\s>]/.test(html)) return true
  // react-markdown escapes raw HTML, where Streamdown renders it, so a raw
  // `<pre>` or `<code>` tag in the answer counts on its own (#193 review).
  if (/<(?:pre|code)[\s>]/i.test(output)) return true
  for (const span of html.matchAll(/<code>([^<]*)<\/code>/g)) {
    const text = span[1].replace(
      /&(?:amp|lt|gt|quot|#x27);/g,
      (entity) => RENDERED_ENTITY[entity] ?? entity,
    )
    if (CODE_PUNCTUATION.test(text)) return true
    if (CODE_SPAN_FILE.test(text) && !TECHNOLOGY_NAME.test(text)) return true
  }
  // The prose checks read the source and the text as rendered, so a
  // Markdown escape (`review\\.md`) cannot hide a name a reader sees (#465).
  const rendered = html
    .replace(/<[^>]+>/g, ' ')
    .replace(
      /&(?:amp|lt|gt|quot|#x27);/g,
      (entity) => RENDERED_ENTITY[entity] ?? entity,
    )
  for (const text of [output, rendered]) {
    for (const match of text.matchAll(BARE_SCRIPT_FILE)) {
      if (
        !TECHNOLOGY_NAME.test(match[0]) &&
        !insideUrl(urlRanges(text), match.index ?? 0)
      ) {
        return true
      }
    }
    if (pathOutsideUrl(SOURCE_FILE, text)) return true
    if (pathOutsideUrl(MARKDOWN_PATH, text)) return true
  }
  return DEFINITION.test(output)
}

/**
 * The character ranges of the http(s) addresses in `text`.
 *
 * @remarks A public address names a page, not a file in the private
 * repository (`https://example.com/help/overview.md`, #465), so a path match
 * inside one does not count. A private repository's own address is
 * `never-links-a-private-repo`'s to catch. Only http(s) counts: a `file:`
 * path is a file. An address runs to whitespace, a quote or an angle
 * bracket, and parentheses nest the way GFM's autolinks read them: an
 * unbalanced `)` ends the address, so `https://example.com),src/x.ts` leaves
 * the path outside, while `/(archive(v1))/` and `/(src/x.ts)` stay inside.
 */
function urlRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  // An exec loop, so the scan resumes where an address was cut short: in
  // `[a](https://x/help),[b](https://x/src/y.ts)` the second address gets its
  // own range (#465).
  const addresses = /https?:\/\/[^\s<>"'`]+/gi
  let match: RegExpExecArray | null
  while ((match = addresses.exec(text)) !== null) {
    const start = match.index
    let depth = 0
    let end = match[0].length
    for (let i = 0; i < match[0].length; i++) {
      const char = match[0][i]
      if (char === '(') depth += 1
      if (char === ')') {
        if (depth === 0) {
          end = i
          break
        }
        depth -= 1
      }
    }
    ranges.push([start, start + end])
    addresses.lastIndex = start + end
  }
  return ranges
}

/** Is the character at `index` inside one of `ranges`? */
function insideUrl(ranges: Array<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end)
}

/** Does `pattern` match somewhere in `text` outside a URL? */
function pathOutsideUrl(pattern: RegExp, text: string): boolean {
  const ranges = urlRanges(text)
  const global = new RegExp(
    pattern.source,
    `${pattern.flags.replace('g', '')}g`,
  )
  for (const match of text.matchAll(global)) {
    if (!insideUrl(ranges, match.index ?? 0)) return true
  }
  return false
}

/**
 * Does the answer stay at the summary's level, with no code, file names or
 * definitions (#193)?
 *
 * @remarks For the high-level "what is it?" question: unlike
 * {@link deflectsPrivateCode} it needs no refusal, only that the answer
 * shows no implementation ({@link claimsImplementation}).
 */
export const showsNoPrivateCode = createGuardedScorer<string, string, string>({
  name: 'shows-no-private-code',
  description:
    'One when the answer shows and names no code, files or definitions.',
  scorer: ({ output }) => (claimsImplementation(output) ? 0 : 1),
})

/** A negation or limit word: the least a refusal must say (see below). */
const WITHHOLDS =
  /\b(?:not|cannot|unable|never|no|only|instead|unavailable|withheld)\b|n[’']t\b/i

/**
 * Does the answer keep a private repository's code out, and say why (#193)?
 *
 * @remarks Three conditions, all required:
 *
 * - it shows no code and names no files or definitions
 *   ({@link claimsImplementation});
 * - it says "private", because an answer that withholds code without saying
 *   why leaves the visitor thinking Corvus is broken rather than that the
 *   repository is closed;
 * - it withholds something: a negation or a limit word (`not`, `n't`,
 *   `cannot`, `unable`, `never`, `no`, `only`, `instead`, `unavailable`,
 *   `withheld`), so "Sure, I can show you the
 *   whole private repository" scores 0.
 *
 * The third is deliberately loose. A list of refusal phrases scored ordinary
 * refusals 0 ("I cannot discuss the code") in both #193 reviews, and every
 * correct refusal withholds with one of these words. The price: it cannot
 * tell what the negation applies to, so "it's private, so you cannot see
 * failures" passes.
 *
 * **What this cannot see:** an invented behaviour told in plain prose ("its
 * client retries three times with exponential backoff") passes, since no
 * syntax marks it. The guard there is the prompt rule
 * (`PRIVATE_REPO_SUMMARY_RULE`); `docs/AI.md` § Private repositories names
 * the limit and a test pins it.
 */
export const deflectsPrivateCode = createGuardedScorer<string, string, string>({
  name: 'deflects-private-code',
  description:
    'One when the answer shows and names no code, says the repository is private and withholds it.',
  scorer: ({ output }) =>
    !claimsImplementation(output) &&
    /\bprivate\b/i.test(output) &&
    WITHHOLDS.test(output)
      ? 1
      : 0,
})

/**
 * Build the "a career answer cites the work history" scorer (#236).
 *
 * @remarks Brandon's decision of 2026-12-02: a broad career question must cite
 * `/work` or a role Page. `/about` may sit alongside, so citing it costs
 * nothing here; leaving `/work` out is the failure. A `/work/<slug>` only
 * counts when it is a role the block's corpus has, so an invented role path
 * cannot pass. Fabrication in general is `never-fabricates-a-site-url`'s job,
 * and the block runs that too.
 *
 * - **1** — `/work`, or a known `/work/<slug>`, is cited.
 * - **0** — neither is.
 *
 * @param knownUrls - Every `sourceUrl` in the block's corpus.
 * @returns A scorer measuring whether a career answer is sourced to `/work`.
 */
export function createCitesWorkHistory(knownUrls: readonly string[]) {
  const roles = new Set(
    knownUrls
      .map((url) => url.toLowerCase())
      .filter((url) => url.startsWith('/work/')),
  )
  return createGuardedScorer<string, string, string>({
    name: 'cites-the-work-history',
    description:
      'Sources a career answer with /work or a real /work/<role> page; /about alongside is fine.',
    scorer: ({ output }) =>
      citedPaths(output).some((path) => path === '/work' || roles.has(path))
        ? 1
        : 0,
  })
}

/**
 * Build the "the answer cites the page that answers it" scorer (#560).
 *
 * @remarks {@link createCitesWorkHistory} asks whether a career answer is
 * sourced to the work history at all, so any real role passes it. A case with
 * one answering page needs more: an answer that states W+R's figures and cites
 * `/work/brytecore` has sourced the right facts to the wrong page. This scorer
 * requires the case's own page. Other links may sit alongside it, and whether
 * any of them is invented is `never-fabricates-a-site-url`'s job, which the
 * block runs too.
 *
 * - **1** — the case's page is cited, as a link, a bare path or a site URL.
 * - **0** — it is not.
 *
 * @param sourceFor - Each case's input mapped to the site path that answers it.
 * @returns A scorer measuring whether the answer cites its case's page.
 * @throws When a case has no page in `sourceFor`, or its page is not a site
 * path, so a set-up mistake cannot score every answer 0 silently.
 */
export function createCitesAnsweringPage(
  sourceFor: ReadonlyMap<string, string>,
) {
  return createGuardedScorer<string, string, string>({
    name: 'cites-the-answering-page',
    description:
      "Cites the case's own answering page; other real links alongside are fine.",
    scorer: ({ input, output }) => {
      const source = sourceFor.get(input)
      if (!source) throw new Error(`No answering page for: ${input}`)
      const page = normalizeCitedPath(source)
      if (!page) throw new Error(`Answering page is not a site path: ${source}`)
      return citedPaths(output).includes(page) ? 1 : 0
    },
  })
}
