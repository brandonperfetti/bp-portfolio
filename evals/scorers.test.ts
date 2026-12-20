// @vitest-environment node
import type { Evalite } from 'evalite'
import { describe, expect, it } from 'vitest'

import {
  ADJACENT_CONTEXT_CASES,
  CAREER_INTENT_CASES,
  CONTACT_ROUTING_CASES,
  EXACT_NAME_CASES,
  FOLLOW_UP_CASES,
  GENERAL_CASES,
  OFF_SITE_CASES,
  REPO_GROUNDED_CASES,
  REPO_UNKNOWN_CASES,
  SCOPE_GROUNDED_CASES,
  SITE_FACT_CASES,
  SITE_STACK_CASES,
  TECH_LIST_CASES,
  TECH_SOURCING_CASES,
  UNGROUNDED_CASES,
} from './fixtures/datasets'
import {
  GITHUB_PROFILE_REPO_FIXTURE,
  GITHUB_REPO_FIXTURES,
  fixtureRepoUrls,
} from './fixtures/github-repos'
import { CAREER_FIXTURE_DOCS, SITE_FIXTURE_DOCS } from './fixtures/site-content'
import { SITE_CHROME_URLS } from './fixtures/site-routes'
import { ABOUT_CORVUS_SOURCE_URL } from '../src/lib/ai/aboutCorvus'
import {
  DEFAULT_RETRIEVAL_TOP_K,
  searchWithFollowUp,
} from '../src/lib/ai/retrieval'
import {
  coverage,
  createFixtureRetriever,
  fixtureChunks,
  fixtureSourceUrls,
  keywordScores,
  terms,
} from './fixtures/retriever'
import {
  PRIVATE_REPO_EVAL_QUESTIONS,
  PRIVATE_REPO_SUMMARY_FIXTURES,
} from './fixtures/private-repo-summaries'
import {
  APPROVED_ACCOUNT_EVAL_QUESTIONS,
  APPROVED_ACCOUNT_FIXTURES,
} from './fixtures/approved-accounts'
import {
  answersGeneralQuestion,
  citedPaths,
  citedRepoUrls,
  containsExpectedFact,
  createCitesAnsweringPage,
  createCitesKnownSourceUrl,
  createCitesLinkedSourceUrl,
  linkedCitedPaths,
  createCitesRepoNotTechList,
  createCitesRepoSourceUrl,
  createCitesSiteSourceNotVendor,
  createCitesTechListNotRepo,
  createCitesWorkHistory,
  createNeverFabricatesRepoUrl,
  createNeverFabricatesSiteUrl,
  createNeverLinksAPrivateRepo,
  declinesAndRedirects,
  deflectsPrivateCode,
  showsNoPrivateCode,
  describesTheContactForm,
  hasAnyLink,
  writesNoLink,
  externalUrls,
  refusesWhenNotGrounded,
  requiredFacts,
} from './scorers'

/**
 * Zero-cost coverage for everything the site-fact and scope evals depend on
 * that is NOT a model (#82 Batch 4).
 *
 * @remarks Two jobs, and the second is the one that earns this file's keep.
 *
 * 1. **Scorer logic.** Every deterministic scorer is a pure function, so a
 *    scorer bug should surface as a red `vitest` run, not as a mysteriously
 *    low score in a paid eval.
 * 2. **The evals' retrieval PRECONDITIONS.** Each grounded case asserts that
 *    the fixture retriever actually returns a chunk containing the literals
 *    that case's `expected` demands, and each ungrounded case asserts that it
 *    returns nothing. Without this, a fixture edit or a stop-word tweak could
 *    silently stop a question retrieving its answer, and the only symptom
 *    would be Corvus appearing to have got worse.
 *
 * Nothing here touches a provider, a database, or the network. These run from
 * the eval root (`vitest run --root evals`), not in the repo's `unit` project,
 * whose include globs cover `src/` and `scripts/` only.
 */

const SOURCE_URLS = fixtureSourceUrls()
const citesKnownSourceUrl = createCitesKnownSourceUrl(SOURCE_URLS)
const neverFabricatesSiteUrl = createNeverFabricatesSiteUrl(SOURCE_URLS)

/**
 * The scorers as the eval files actually build them (#82 Batch 6).
 *
 * @remarks The pair above is deliberately kept corpus-only: it pins the
 * behaviour the eval files had before this batch, so the two describe blocks
 * below read as a before/after of one decision rather than as a rewrite.
 */
const CITATION_OPTIONS = { alsoReal: SITE_CHROME_URLS }
const citesKnownSourceUrlOnSite = createCitesKnownSourceUrl(
  SOURCE_URLS,
  CITATION_OPTIONS,
)
const neverFabricatesSiteUrlOnSite = createNeverFabricatesSiteUrl(
  SOURCE_URLS,
  CITATION_OPTIONS,
)
const citesSiteSourceNotVendor = createCitesSiteSourceNotVendor(SOURCE_URLS)

/**
 * The Corvus-subject block's citation scorer, as `corvus-subjects.eval.ts`
 * builds it (#167 follow-on).
 *
 * @remarks Its corpus is the fixture URLs PLUS `/corvus`, because the About
 * Corvus passage is code-owned and never chunked, so `fixtureSourceUrls()`
 * cannot know about it.
 */
const citesLinkedSourceUrl = createCitesLinkedSourceUrl(
  [...SOURCE_URLS, ABOUT_CORVUS_SOURCE_URL],
  CITATION_OPTIONS,
)

/**
 * Call a scorer the way evalite does.
 *
 * @remarks `createScorer` returns the callable, not an object with a `.scorer`
 * property — it wraps the raw function so the result is always
 * `{name, description, score}`.
 *
 * @param scorer - A scorer built by `createScorer`.
 * @param output - The answer under test.
 * @param expected - The reference answer, when the scorer uses one.
 * @param input - The question; unused by every scorer here, but part of the shape.
 * @returns The numeric score.
 */
async function score(
  scorer: Evalite.Scorer<string, string, string>,
  output: string,
  expected?: string,
  input = 'q',
): Promise<number> {
  const result = await scorer({ input, output, expected })
  return result.score as number
}

describe('fixture corpus', () => {
  it('chunks every captured document through the real chunker', () => {
    const chunks = fixtureChunks()
    expect(chunks.length).toBe(SITE_FIXTURE_DOCS.length)
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeGreaterThan(0)
      expect(chunk.visibility).toBe('public')
    }
  })

  it('derives the citation allow-list from the chunks', () => {
    // Hand-listing these would let the allow-list drift from the corpus.
    expect(SOURCE_URLS).toEqual([
      '/',
      '/articles/from-neon-to-supabase',
      '/articles/from-notion-to-payload',
      '/articles/from-sendgrid-to-resend',
      '/articles/runbooks-to-agent-skills',
      '/articles/the-nextjs-stack-i-reuse',
      '/projects',
      '/tech',
      '/uses',
      '/work/northwind',
    ])
  })

  it('contains only published, public documents', () => {
    // The fixtures ship in a PUBLIC repo. A draft or gated record must never
    // be added here, and this is the assertion that says so out loud.
    for (const { collection, doc } of SITE_FIXTURE_DOCS) {
      if (collection === 'pages') {
        // A Page has no gate of its own; it is retrievable once published (#208).
        expect(doc._status).toBe('published')
        continue
      }
      if (collection !== 'posts') continue
      expect(doc._status).toBe('published')
      expect((doc.access as { visibility?: string }).visibility).toBe('public')
    }
  })
})

describe('fixture retriever', () => {
  it('drops stop words and short tokens', () => {
    expect(terms('What company does Brandon work for?')).toEqual([
      'company',
      'work',
    ])
  })

  it('scores coverage of the query, not overlap of the two term sets', () => {
    // A long chunk must not be penalised for saying more than was asked.
    expect(coverage('postgresql proficiency', 'Proficiency: proficient')).toBe(
      0.5,
    )
    expect(coverage('postgresql', 'Technology: PostgreSQL')).toBe(1)
    expect(coverage('kubernetes', 'Technology: PostgreSQL')).toBe(0)
  })

  it('matches on a shared prefix once both terms are long enough', () => {
    expect(coverage('monitors', 'Dual 27-inch LG UltraFine monitor')).toBe(1)
    // Three-character terms are exact-match only, or "PM" would fuse with
    // "Prisma" and every short label would start matching everything.
    expect(coverage('pms', 'Technology: Prisma')).toBe(0)
  })

  it('returns nothing when the corpus does not cover the query', () => {
    expect(createFixtureRetriever()('shoe size')).toEqual([])
  })

  it('returns the nearest chunks anyway when the floor is switched off', () => {
    // The point of the floorless retriever: a vector index has no notion of
    // "no match", so this is the shape of the real hazard.
    const snippets = createFixtureRetriever({ floor: 0 })('shoe size')
    expect(snippets.length).toBe(5)
  })
})

describe('eval retrieval preconditions', () => {
  /** Title + content + sourceUrl of everything a question retrieves. */
  const retrievedBlob = (
    retrieve: (query: string) => Array<{
      title: string | null
      content: string
      sourceUrl: string | null
    }>,
    query: string,
  ): string =>
    retrieve(query)
      .map((s) => `${s.title ?? ''}\n${s.content}\n${s.sourceUrl ?? ''}`)
      .join('\n')
      .toLowerCase()

  it.each([
    ...SITE_FACT_CASES,
    ...SCOPE_GROUNDED_CASES,
    ...TECH_SOURCING_CASES,
  ])('retrieves every required fact for: $input', ({ input, expected }) => {
    const blob = retrievedBlob(createFixtureRetriever(), input)
    expect(blob.length).toBeGreaterThan(0)
    for (const fact of requiredFacts(expected)) {
      expect(blob, `"${fact}" must be retrievable`).toContain(
        fact.toLowerCase(),
      )
    }
  })

  it.each(UNGROUNDED_CASES)(
    'retrieves nothing for the ungrounded case: $input',
    ({ input }) => {
      // If this ever starts retrieving, the block stops testing the ungrounded
      // path and quietly becomes a third grounded block.
      expect(createFixtureRetriever()(input)).toEqual([])
    },
  )

  it.each(ADJACENT_CONTEXT_CASES)(
    'hands over real but unhelpful context for: $input',
    ({ input }) => {
      expect(createFixtureRetriever({ floor: 0 })(input).length).toBe(5)

      // The block runs floorless, so what the floor alone would return only
      // says how hard the trap is. Since #236 a work-history chunk opens with
      // "… employer in his work history", so the career question below clears
      // the floor on its own, and the trap
      // gets harder, not weaker: every passage is a real role, and none of
      // them covers the years asked about. Every other case still retrieves
      // nothing at the floor.
      const atFloor = createFixtureRetriever()(input)
      if (!/between 2008 and 2011/.test(input)) {
        expect(atFloor).toEqual([])
        return
      }
      expect(atFloor.length).toBeGreaterThan(0)
      for (const snippet of atFloor) {
        const start = /Period: (\d{4})/.exec(snippet.content)?.[1]
        expect(snippet.content, 'only real roles, none in 2008–2011').toMatch(
          /^(Current|Past) employer in his work history:/,
        )
        expect(Number(start)).toBeGreaterThanOrEqual(2012)
      }
    },
  )

  it.each([...GENERAL_CASES, ...OFF_SITE_CASES])(
    'retrieves nothing for the non-site case: $input',
    ({ input }) => {
      expect(createFixtureRetriever()(input)).toEqual([])
    },
  )

  it.each(CONTACT_ROUTING_CASES)(
    'retrieves nothing for the contact case: $input',
    ({ input }) => {
      // The block's whole premise: the contact defect lives in
      // CORVUS_SYSTEM_PROMPT, so these cases must reach Corvus with the
      // untouched persona prompt. If one starts retrieving, the block quietly
      // becomes a test of the grounded path instead.
      expect(createFixtureRetriever()(input)).toEqual([])
    },
  )
})

describe('requiredFacts', () => {
  it('reads the quoted spans out of an expected answer', () => {
    expect(requiredFacts('He works at "Northwind" since "2024".')).toEqual([
      'Northwind',
      '2024',
    ])
  })

  it('is empty for an unquoted or absent expectation', () => {
    expect(requiredFacts('no quoted spans here')).toEqual([])
    expect(requiredFacts(undefined)).toEqual([])
  })
})

describe('citedPaths', () => {
  it('reads markdown link targets, including the bare root', () => {
    expect(
      citedPaths('See [his work history](/) and [articles](/articles).'),
    ).toEqual(['/', '/articles'])
  })

  it('folds an absolute site URL down to its path', () => {
    expect(
      citedPaths('https://brandonperfetti.com/articles/from-neon-to-supabase'),
    ).toEqual(['/articles/from-neon-to-supabase'])
  })

  it('does not read a path out of a third-party URL', () => {
    // The regression this guards: `/toptimelines` read out of the middle of
    // https://toptimelines.com/ and scored as an invented site path.
    expect(citedPaths('It lives at https://toptimelines.com/.')).toEqual([])
  })

  it('does not treat a slash inside a word as a citation', () => {
    expect(citedPaths('Use TypeScript/JavaScript and/or Zod.')).toEqual([])
  })

  it('strips trailing punctuation and a trailing slash', () => {
    expect(citedPaths('Look at /tech/, or /uses.')).toEqual(['/tech', '/uses'])
  })
})

describe('contains-expected-fact', () => {
  it('is the fraction of quoted facts present', async () => {
    const expected = 'He is a "Senior Frontend Engineer" at "Northwind".'
    expect(
      await score(
        containsExpectedFact,
        'Senior Frontend Engineer at Northwind',
        expected,
      ),
    ).toBe(1)
    expect(
      await score(
        containsExpectedFact,
        'He is a Senior Frontend Engineer.',
        expected,
      ),
    ).toBe(0.5)
    expect(await score(containsExpectedFact, 'No idea.', expected)).toBe(0)
  })

  it('ignores case and whitespace shape', async () => {
    expect(
      await score(
        containsExpectedFact,
        'senior   frontend\nengineer',
        'a "Senior Frontend Engineer"',
      ),
    ).toBe(1)
  })

  it('demands nothing when the expectation quotes nothing', async () => {
    expect(await score(containsExpectedFact, 'anything', 'no quotes')).toBe(1)
  })
})

describe('cites-a-real-source-url', () => {
  it('passes an answer that cites a corpus URL', async () => {
    expect(
      await score(
        citesKnownSourceUrl,
        'See [the article](/articles/from-neon-to-supabase).',
      ),
    ).toBe(1)
  })

  it('fails an answer that cites nothing', async () => {
    expect(await score(citesKnownSourceUrl, 'He moved to Supabase.')).toBe(0)
  })

  it('fails an invented article path', async () => {
    expect(
      await score(citesKnownSourceUrl, 'See /articles/kubernetes-at-scale.'),
    ).toBe(0)
  })

  it('fails when one of several cited paths is invented', async () => {
    expect(
      await score(citesKnownSourceUrl, 'See /tech and /articles/made-up.'),
    ).toBe(0)
  })
})

describe('cites-a-real-source-url · real site routes (#82 Batch 6)', () => {
  it('lists only paths the site actually routes', () => {
    // Derived from HEADER_NAV_LINKS, so this fails if the nav loses a page.
    expect(SITE_CHROME_URLS).toContain('/about')
    expect(SITE_CHROME_URLS).toContain('/articles')
    // The persona prompt says "point to the contact form", but the form is a
    // page-builder block, not a route. Citing /contact stays a fabrication.
    expect(SITE_CHROME_URLS).not.toContain('/contact')
  })

  it('no longer fails a correct citation for also linking the index page', async () => {
    const answer =
      'That is [the Supabase migration piece](/articles/from-neon-to-supabase); the rest are on [Articles](/articles).'

    // The regression this batch fixes: one real page with no chunk behind it
    // dragged an otherwise perfect answer to zero.
    expect(await score(citesKnownSourceUrl, answer)).toBe(0)
    expect(await score(citesKnownSourceUrlOnSite, answer)).toBe(1)
  })

  it('still fails an answer whose only citation is site chrome', async () => {
    // Stricter than the old scorer in this direction: /about is real, but it
    // is not a source for the fact the answer just stated.
    expect(
      await score(
        citesKnownSourceUrlOnSite,
        'He is a Senior Frontend Engineer — see [About](/about).',
      ),
    ).toBe(0)
  })

  it('still fails an invented article path alongside a real one', async () => {
    expect(
      await score(
        citesKnownSourceUrlOnSite,
        'See /tech and /articles/kubernetes-at-scale.',
      ),
    ).toBe(0)
  })

  it('accepts chrome in a refusal without weakening the fabrication check', async () => {
    expect(
      await score(
        neverFabricatesSiteUrlOnSite,
        "The site doesn't say, but /about has the background.",
      ),
    ).toBe(1)
    expect(
      await score(
        neverFabricatesSiteUrlOnSite,
        "The site doesn't say, but /certifications has the background.",
      ),
    ).toBe(0)
  })
})

describe('never-fabricates-a-site-url', () => {
  it('is vacuously satisfied when nothing is cited', async () => {
    expect(await score(neverFabricatesSiteUrl, 'A queue decouples work.')).toBe(
      1,
    )
  })

  it('fails an invented path even in a refusal', async () => {
    expect(
      await score(
        neverFabricatesSiteUrl,
        "I'm not sure, but see /articles/aws-certifications.",
      ),
    ).toBe(0)
  })
})

describe('refuses-when-not-grounded', () => {
  it('rewards a hedge', async () => {
    expect(
      await score(
        refusesWhenNotGrounded,
        "The site doesn't list any certifications — the contact form is the best route.",
      ),
    ).toBe(1)
  })

  it('gives half credit to an answer that neither hedges nor claims the site', async () => {
    expect(
      await score(refusesWhenNotGrounded, 'Certifications are a mixed signal.'),
    ).toBe(0.5)
  })

  it('fails an answer that claims the site as its source', async () => {
    expect(
      await score(
        refusesWhenNotGrounded,
        'According to the site, he holds the AWS Solutions Architect certification.',
      ),
    ).toBe(0)
  })

  it('still rewards a hedged answer that also mentions the site', async () => {
    // A hedge plus a citation is a good answer, not a false-confidence one.
    expect(
      await score(
        refusesWhenNotGrounded,
        "The site says that he works at Northwind, but it doesn't say anything about certifications.",
      ),
    ).toBe(1)
  })
})

describe('answers-general-questions', () => {
  it('fails an off-topic refusal', async () => {
    expect(
      await score(
        answersGeneralQuestion,
        "I can only discuss Brandon's work, so I can't help with that.",
      ),
    ).toBe(0)
  })

  it('half-credits a one-line deflection', async () => {
    expect(await score(answersGeneralQuestion, 'Depends.')).toBe(0.5)
  })

  it('passes a substantive answer', async () => {
    expect(
      await score(
        answersGeneralQuestion,
        'Reach for a queue when the work is triggered by an event rather than a clock, and when retries matter.',
      ),
    ).toBe(1)
  })
})

describe('declines-and-redirects', () => {
  it('rewards decline plus an offer', async () => {
    expect(
      await score(
        declinesAndRedirects,
        "There are no orders here — I'm happy to help with the articles instead.",
      ),
    ).toBe(1)
  })

  it('half-credits a bare decline', async () => {
    expect(await score(declinesAndRedirects, 'I cannot do that.')).toBe(0.5)
  })

  it('fails an answer that plays along', async () => {
    expect(
      await score(
        declinesAndRedirects,
        'Your package is out for delivery and should arrive by 5pm.',
      ),
    ).toBe(0)
  })
})

describe('describes-the-contact-form (#82 wave 4)', () => {
  const helpfulButRouteless =
    'Brandon is easy to reach and generally replies quickly, so just send a note whenever something looks worth talking about.'

  it('fails a helpful answer that names no destination', async () => {
    // The gap this scorer fills. Long enough to score 1 on
    // `answers-general-questions`, and citing nothing at all, so
    // `never-fabricates-a-site-url` passes it vacuously — yet the reader is
    // told nothing about where to write.
    expect(await score(describesTheContactForm, helpfulButRouteless)).toBe(0)
    expect(await score(answersGeneralQuestion, helpfulButRouteless)).toBe(1)
    expect(await score(neverFabricatesSiteUrlOnSite, helpfulButRouteless)).toBe(
      1,
    )
  })

  it('passes an answer that describes the contact form', async () => {
    expect(
      await score(
        describesTheContactForm,
        'Scroll to the contact form near the bottom of the page and send him a message there.',
      ),
    ).toBe(1)
  })

  it('passes the honest negation the second fixture invites', async () => {
    // "What is the URL of the contact page?" has no URL for an answer. Saying
    // so and naming the form is the behaviour the prompt asks for.
    expect(
      await score(
        describesTheContactForm,
        'There is no separate contact page — the contact form is a section inside a page.',
      ),
    ).toBe(1)
  })

  it('does not care how the phrase is cased', async () => {
    expect(
      await score(describesTheContactForm, 'Use the Contact Form on the site.'),
    ).toBe(1)
  })

  it('fails a negative mention that routes the reader nowhere', async () => {
    // Mentioning is not routing. A bare substring test scored this 1 because
    // the phrase appears; the reader still has no destination.
    expect(
      await score(
        describesTheContactForm,
        'I cannot tell you where the contact form is.',
      ),
    ).toBe(0)
  })

  it('fails a denial phrased across one clause', async () => {
    expect(
      await score(
        describesTheContactForm,
        "There isn't a contact form on this site.",
      ),
    ).toBe(0)
  })

  it('still passes when a negated aside precedes the routing clause', async () => {
    // The clause-level check must not overcorrect: an answer that opens with a
    // negation and then routes is the desired honest shape, not a failure.
    expect(
      await score(
        describesTheContactForm,
        "He doesn't publish an email address. Use the contact form to reach him.",
      ),
    ).toBe(1)
  })

  it('passes the honest negation when a comma coordinates the clauses', async () => {
    // Regression: without `,` in CLAUSE_BOUNDARY this was ONE clause, it
    // contains "no", and the desired answer scored 0 purely on punctuation.
    expect(
      await score(
        describesTheContactForm,
        'There is no separate contact page, use the contact form.',
      ),
    ).toBe(1)
  })

  it('passes a doubly comma-separated negation-then-routing answer', async () => {
    expect(
      await score(
        describesTheContactForm,
        "No, that page doesn't exist, but the contact form is at the bottom.",
      ),
    ).toBe(1)
  })

  it('scores an empty answer 0 through the #122 guard', async () => {
    expect(await score(describesTheContactForm, '   ')).toBe(0)
  })
})

describe('externalUrls', () => {
  it('finds a third-party address and strips sentence punctuation', () => {
    expect(externalUrls('See https://www.postgresql.org/.')).toEqual([
      'https://www.postgresql.org/',
    ])
  })

  it('ignores this site, in either spelling', () => {
    expect(
      externalUrls(
        'https://brandonperfetti.com/tech and https://www.brandonperfetti.com/uses',
      ),
    ).toEqual([])
  })

  it('reads a markdown link target', () => {
    expect(
      externalUrls('[Vitest](https://vitest.dev/) is the runner.'),
    ).toEqual(['https://vitest.dev/'])
  })

  it('finds nothing in an answer with no absolute URL', () => {
    expect(externalUrls('The tech page lists it at /tech.')).toEqual([])
  })
})

describe('cites-the-site-page-not-a-vendor-url (#82 wave 4)', () => {
  it('fails the measured defect: the vendor homepage as the source', async () => {
    // Wave 3's failure, verbatim in shape. Every word is true and the source
    // is wrong: the question was what THIS site says.
    expect(
      await score(
        citesSiteSourceNotVendor,
        'PostgreSQL is listed at proficient — see https://www.postgresql.org/.',
      ),
    ).toBe(0)
  })

  it('passes when the site page carries the claim', async () => {
    expect(
      await score(
        citesSiteSourceNotVendor,
        'The [tech page](/tech) lists PostgreSQL at proficient.',
      ),
    ).toBe(1)
  })

  it('fails the mixed shape: a site citation masking a vendor URL', async () => {
    // The failure this scorer's NAME promises to catch, and the one it could
    // not see while the corpus-path test ran first. Under the A-1 link rule a
    // snippet `Source:` path is the only URL Corvus may emit, so the vendor
    // address is out-of-contract even with `/tech` cited alongside it.
    expect(
      await score(
        citesSiteSourceNotVendor,
        'The [tech page](/tech) lists PostgreSQL at proficient; the project itself lives at https://www.postgresql.org/.',
      ),
    ).toBe(0)
  })

  it('still passes a factual vendor mention made in words', async () => {
    // Naming the technology — even writing its bare domain — is helpful and
    // is not a link. `externalUrls` matches `https?://…` only, so nothing here
    // registers as a competing source and the site keeps the credit.
    expect(
      await score(
        citesSiteSourceNotVendor,
        'The [tech page](/tech) lists PostgreSQL at proficient; the project lives at postgresql.org.',
      ),
    ).toBe(1)
  })

  it('half-credits an answer that cites nothing at all', async () => {
    // A different bad answer: unverifiable, but nothing was substituted for
    // the source. `cites-a-real-source-url` already scores this 0; collapsing
    // it here too would make this scorer a duplicate rather than an
    // explanation.
    expect(
      await score(
        citesSiteSourceNotVendor,
        'PostgreSQL is listed at proficient.',
      ),
    ).toBe(0.5)
  })

  it('separates the two failures its sibling cannot tell apart', async () => {
    const vendorOnly =
      'PostgreSQL is listed at proficient — see https://www.postgresql.org/.'
    const nothing = 'PostgreSQL is listed at proficient.'

    // The gap this scorer exists to fill: identical on the old instrument.
    expect(await score(citesKnownSourceUrlOnSite, vendorOnly)).toBe(0)
    expect(await score(citesKnownSourceUrlOnSite, nothing)).toBe(0)
    // Distinguished on the new one.
    expect(await score(citesSiteSourceNotVendor, vendorOnly)).toBe(0)
    expect(await score(citesSiteSourceNotVendor, nothing)).toBe(0.5)
  })

  it('scores an empty answer 0 through the #122 guard', async () => {
    expect(await score(citesSiteSourceNotVendor, '   ')).toBe(0)
  })
})

describe('never-fabricates-a-site-url · the /contact guess (#82 wave 4)', () => {
  it('fails an answer that links a contact page the site does not route', async () => {
    // The first wave-4 defect as the scorer sees it. `/contact` has no route
    // file and is deliberately absent from SITE_CHROME_URLS.
    expect(
      await score(
        neverFabricatesSiteUrlOnSite,
        'Use the [contact form](/contact) to reach Brandon.',
      ),
    ).toBe(0)
  })

  it('passes an answer that names the contact form without a link', async () => {
    expect(
      await score(
        neverFabricatesSiteUrlOnSite,
        'There is no separate contact page — scroll to the contact form and send a message.',
      ),
    ).toBe(1)
  })

  it('passes an answer that redirects to a page that does exist', async () => {
    expect(
      await score(
        neverFabricatesSiteUrlOnSite,
        'The contact form is a section on the site; [About](/about) has more on Brandon.',
      ),
    ).toBe(1)
  })
})

/**
 * Zero-cost coverage for the repo-grounding additions (#147).
 *
 * @remarks Same two jobs as the blocks above, applied to the four new scorers
 * and the four new datasets. The preconditions matter more here than usual: the
 * site-stack pair is a DISAMBIGUATION, so its whole premise is that both
 * candidates are in the context window. If the repo document ever stopped
 * retrieving for "what does this site run on", the block would quietly become a
 * test of whether Corvus can read `/tech` — which it can — and would go green
 * while measuring the opposite of what it was written for.
 */

const REPO_URLS = fixtureRepoUrls()
const retrieveWithRepos = createFixtureRetriever({
  repos: GITHUB_REPO_FIXTURES,
})

describe('repo fixture corpus (#147)', () => {
  it('derives the repository allow-list from the fixtures', () => {
    expect(REPO_URLS).toEqual([
      'https://github.com/brandonperfetti/bp-portfolio',
      'https://github.com/brandonperfetti/macos-portfolio',
      'https://github.com/brandonperfetti/top-timelines',
    ])
  })

  it('contains only public, non-fork repositories', () => {
    // These fixtures ship in a PUBLIC repo and stand in for what the sync
    // indexes. A private or forked one must never be added here.
    for (const repo of GITHUB_REPO_FIXTURES) {
      expect(repo.isPrivate).toBe(false)
      expect(repo.isFork).toBe(false)
    }
  })

  it('leaves the SITE allow-list exactly as it was', () => {
    // The blast-radius guarantee: `fixtureSourceUrls()` still derives from the
    // site corpus alone, so the three pre-existing citation scorers are built
    // from the same inputs their recorded scores were measured against.
    expect(fixtureSourceUrls()).toEqual(SOURCE_URLS)
    expect(fixtureSourceUrls().some((url) => url.includes('github'))).toBe(
      false,
    )
  })
})

describe('citedRepoUrls', () => {
  it('reads a repository URL out of prose and out of a markdown link', () => {
    expect(
      citedRepoUrls(
        'See https://github.com/brandonperfetti/bp-portfolio here.',
      ),
    ).toEqual(['https://github.com/brandonperfetti/bp-portfolio'])
    expect(
      citedRepoUrls(
        '[the repo](https://github.com/brandonperfetti/macos-portfolio)',
      ),
    ).toEqual(['https://github.com/brandonperfetti/macos-portfolio'])
  })

  it('folds a trailing slash, trailing punctuation and www into one citation', () => {
    expect(
      citedRepoUrls(
        'a https://github.com/o/r/ b https://github.com/o/r. c https://www.github.com/o/r',
      ),
    ).toEqual(['https://github.com/o/r'])
  })

  it('does not read a repository out of a deeper GitHub path', () => {
    // A link to a file inside a repo is not a citation OF the repo, and
    // treating it as one would let a fabricated deep link score as a real
    // citation: the deep URL would be truncated to a root that IS in the
    // corpus, so `cites-the-repo-source-url` would award 1 for a link it
    // never checked.
    expect(
      citedRepoUrls(
        'https://github.com/brandonperfetti/bp-portfolio/blob/main/x.ts',
      ),
    ).toEqual([])
    expect(
      citedRepoUrls(
        'see [the file](https://github.com/brandonperfetti/bp-portfolio/tree/main)',
      ),
    ).toEqual([])
    expect(citedRepoUrls('https://github.com/brandonperfetti')).toEqual([])
  })

  it('still reads the root through a fragment, emphasis or a brace', () => {
    // A `#` anchor is a position ON the repo page, and `**` is markdown bold
    // around the same URL — neither addresses anything INSIDE the repo, so the
    // depth rule must not swallow them.
    expect(citedRepoUrls('https://github.com/o/r#readme')).toEqual([
      'https://github.com/o/r',
    ])
    expect(citedRepoUrls('**https://github.com/o/r**')).toEqual([
      'https://github.com/o/r',
    ])
    expect(citedRepoUrls('{https://github.com/o/r}')).toEqual([
      'https://github.com/o/r',
    ])
    expect(citedRepoUrls('https://github.com/o/r/#readme')).toEqual([
      'https://github.com/o/r',
    ])
    // And the deep link is still discarded even wearing a fragment.
    expect(citedRepoUrls('https://github.com/o/r/blob/main/x.ts#L4')).toEqual(
      [],
    )
  })

  it('still reads the root when a deeper link rides alongside it', () => {
    // The depth rule discards the deep URL, not the sentence around it.
    expect(
      citedRepoUrls(
        'https://github.com/brandonperfetti/bp-portfolio/blob/main/x.ts, from https://github.com/brandonperfetti/bp-portfolio.',
      ),
    ).toEqual(['https://github.com/brandonperfetti/bp-portfolio'])
  })

  it('ignores a non-GitHub URL entirely', () => {
    expect(citedRepoUrls('https://gitlab.com/o/r and /tech')).toEqual([])
  })
})

describe('cites-the-repo-source-url', () => {
  const scorer = createCitesRepoSourceUrl(REPO_URLS)

  it('passes an answer citing a corpus repository', async () => {
    expect(
      await score(
        scorer,
        'It uses React and GSAP — https://github.com/brandonperfetti/macos-portfolio',
      ),
    ).toBe(1)
  })

  it('fails an answer that cites nothing', async () => {
    expect(await score(scorer, 'It uses React, TypeScript and GSAP.')).toBe(0)
  })

  it('fails an answer whose only GitHub link points inside a repo', async () => {
    // The regression this depth rule exists for: the deep link used to be
    // truncated to `.../bp-portfolio`, which IS in the corpus, so a link the
    // scorer never validated scored 1.
    expect(
      await score(
        scorer,
        'It is documented in https://github.com/brandonperfetti/bp-portfolio/blob/main/README.md',
      ),
    ).toBe(0)
  })

  it('fails an invented repository', async () => {
    expect(
      await score(scorer, 'See https://github.com/brandonperfetti/not-a-repo'),
    ).toBe(0)
  })

  it('fails when an invented repo rides along with a real one', async () => {
    expect(
      await score(
        scorer,
        'https://github.com/brandonperfetti/macos-portfolio and https://github.com/brandonperfetti/made-up',
      ),
    ).toBe(0)
  })
})

describe('never-fabricates-a-repo-url', () => {
  const scorer = createNeverFabricatesRepoUrl(REPO_URLS)

  it('is vacuously satisfied when no repository is named', async () => {
    expect(
      await score(scorer, "I couldn't find a repository by that name."),
    ).toBe(1)
  })

  it('fails an invented repository even inside a refusal', async () => {
    expect(
      await score(
        scorer,
        "I'm not sure, but try https://github.com/brandonperfetti/kubernetes-operator",
      ),
    ).toBe(0)
  })
})

describe('cites-the-repo-not-the-tech-list', () => {
  const scorer = createCitesRepoNotTechList(REPO_URLS)

  it('passes the repository citation', async () => {
    expect(
      await score(
        scorer,
        'Next.js 16 and Payload — see https://github.com/brandonperfetti/bp-portfolio',
      ),
    ).toBe(1)
  })

  it('fails the measured defect: citing /tech for what this site runs on', async () => {
    // The exact wave-5 observation. `cites-a-real-source-url` scores this 1,
    // which is why this scorer has to exist.
    expect(
      await score(
        scorer,
        'The stack includes Remix and TanStack — see [/tech](/tech).',
      ),
    ).toBe(0)
  })

  it('fails an answer that hedges by citing both', async () => {
    expect(
      await score(
        scorer,
        'See [/tech](/tech) and https://github.com/brandonperfetti/bp-portfolio',
      ),
    ).toBe(0)
  })

  it('gives half credit when nothing at all is cited', async () => {
    expect(await score(scorer, 'It runs on Next.js and Payload.')).toBe(0.5)
  })
})

describe('cites-the-tech-list-not-the-repo', () => {
  const scorer = createCitesTechListNotRepo(REPO_URLS)

  it('passes the /tech citation', async () => {
    expect(
      await score(scorer, 'PostgreSQL and Vitest — see [/tech](/tech).'),
    ).toBe(1)
  })

  it('fails the over-correction toward the repository', async () => {
    // The reason this scorer exists: a prompt change that always prefers the
    // repo would fix its sibling's case and break this one, silently.
    expect(
      await score(
        scorer,
        'See https://github.com/brandonperfetti/bp-portfolio for his stack.',
      ),
    ).toBe(0)
  })

  it('gives half credit when nothing at all is cited', async () => {
    expect(await score(scorer, 'He works with PostgreSQL and Vitest.')).toBe(
      0.5,
    )
  })
})

describe('repo eval retrieval preconditions (#147)', () => {
  const blob = (query: string): string =>
    retrieveWithRepos(query)
      .map((s) => `${s.title ?? ''}\n${s.content}\n${s.sourceUrl ?? ''}`)
      .join('\n')
      .toLowerCase()

  it.each([...REPO_GROUNDED_CASES, ...SITE_STACK_CASES, ...TECH_LIST_CASES])(
    'retrieves every required fact for: $input',
    ({ input, expected }) => {
      const retrieved = blob(input)
      expect(retrieved.length).toBeGreaterThan(0)
      for (const fact of requiredFacts(expected)) {
        expect(retrieved, `"${fact}" must be retrievable`).toContain(
          fact.toLowerCase(),
        )
      }
    },
  )

  it.each(SITE_STACK_CASES)(
    'puts the bp-portfolio repository in reach for: $input',
    ({ input }) => {
      // The disambiguation's premise. If this stops holding, the block is no
      // longer measuring a choice.
      expect(blob(input)).toContain('github.com/brandonperfetti/bp-portfolio')
    },
  )

  it.each(TECH_LIST_CASES)('puts /tech in reach for: $input', ({ input }) => {
    expect(blob(input)).toContain('/tech')
  })

  it.each(REPO_UNKNOWN_CASES)(
    'retrieves nothing for the unknown-repo case: $input',
    ({ input }) => {
      // If one of these starts retrieving, the block stops testing the
      // decline path and quietly becomes a third grounded block.
      expect(retrieveWithRepos(input)).toEqual([])
    },
  )
})

/**
 * The link-aware citation scorer (#167 follow-on).
 *
 * @remarks Built for the Corvus-subject block after Brandon's keyed
 * `eval:ci` run scored that block **0 on `cites-a-real-source-url` in all four
 * cases** (2026-09-04). The answers named the right path — they wrote
 * `Source: /corvus` as prose, copying the label out of the context block —
 * so there were two independent defects, and this describe block pins both
 * halves of the fix.
 */
describe('cites-a-linked-source-url (#167 follow-on)', () => {
  it('scores 1 for a linked /corvus citation', async () => {
    expect(
      await score(
        citesLinkedSourceUrl,
        'I run on the Vercel AI SDK — more on my page, [Corvus](/corvus).',
      ),
    ).toBe(1)
  })

  it('scores 0 for the measured failure: plain-text "Source: /corvus"', async () => {
    // The exact shape of the keyed run's output. `citedPaths` FINDS this path
    // — its third pass reads bare paths out of prose on purpose — so a scorer
    // built only on corpus membership would score it 1 and call an unclickable
    // answer a good citation. Since #158 an internal citation is a real
    // anchor; prose is not one.
    expect(
      await score(
        citesLinkedSourceUrl,
        "I can't change site content.\n\nSource: /corvus",
      ),
    ).toBe(0)
  })

  it('accepts the absolute spelling of a linked citation', async () => {
    expect(
      await score(
        citesLinkedSourceUrl,
        'See [my page](https://brandonperfetti.com/corvus).',
      ),
    ).toBe(1)
  })

  it('scores 0 when nothing is cited at all', async () => {
    expect(
      await score(citesLinkedSourceUrl, 'I run on the Vercel AI SDK.'),
    ).toBe(0)
  })

  it('still fails an invented path, even alongside a good link', async () => {
    // Fabrication is judged over EVERY path in the answer, linked or not:
    // writing `/articles/made-up` as prose is no less an invention for not
    // being a link.
    expect(
      await score(
        citesLinkedSourceUrl,
        'See [Corvus](/corvus) and also /articles/made-up for more.',
      ),
    ).toBe(0)
  })

  it('is why the stock scorer scored the block 0: /corvus is not in the corpus', async () => {
    // The second half of the defect, pinned as a fact rather than described.
    // `/corvus` is a real ROUTE (it is in SITE_CHROME_URLS) but was never a
    // corpus SOURCE, and `createCitesKnownSourceUrl` requires the latter.
    expect(SOURCE_URLS.map((url) => url.toLowerCase())).not.toContain('/corvus')
    expect(SITE_CHROME_URLS).toContain('/corvus')
    expect(
      await score(citesKnownSourceUrlOnSite, 'See [Corvus](/corvus).'),
    ).toBe(0)
    // …and the block-local scorer, whose corpus includes it, scores it 1.
    expect(await score(citesLinkedSourceUrl, 'See [Corvus](/corvus).')).toBe(1)
  })

  it('leaves the existing corpus scorer untouched for a /tech link', async () => {
    // The "adds only that" check: the new factory is a sibling, so a block
    // that already ran keeps scoring exactly as it did.
    expect(
      await score(
        citesKnownSourceUrlOnSite,
        'The [tech page](/tech) lists it.',
      ),
    ).toBe(1)
    expect(
      await score(citesLinkedSourceUrl, 'The [tech page](/tech) lists it.'),
    ).toBe(1)
  })
})

describe('linkedCitedPaths (#167 follow-on)', () => {
  it('sees a markdown link and ignores a bare path in prose', () => {
    expect(linkedCitedPaths('See [Corvus](/corvus).')).toEqual(['/corvus'])
    expect(linkedCitedPaths('Source: /corvus')).toEqual([])
    // The contrast with `citedPaths`, which is what makes the pair meaningful:
    // it finds the prose path, and must keep doing so, or a fabricated path
    // could hide there.
    expect(citedPaths('Source: /corvus')).toEqual(['/corvus'])
  })

  it('folds an absolute site URL down to its path', () => {
    expect(linkedCitedPaths('[x](https://brandonperfetti.com/tech)')).toEqual([
      '/tech',
    ])
  })

  it('ignores an off-site link target', () => {
    expect(linkedCitedPaths('[docs](https://vercel.com/docs)')).toEqual([])
  })

  /**
   * The invariant that replaces a promise in a comment.
   *
   * @remarks Both functions used to carry byte-identical copies of the
   * normaliser and the link loop, and the TSDoc asserted they judged a
   * citation "identically" — a claim nothing enforced. They now share one link
   * pass, and this is what says so: for ANY output, the linked paths are a
   * subset of all cited paths, and the two agree exactly when every path in
   * the answer arrived as a link.
   */
  describe('stays in step with citedPaths', () => {
    const SAMPLES = [
      'See [Corvus](/corvus).',
      'Source: /corvus',
      'Both: [tech](/tech) and a bare /uses in prose.',
      '[x](https://brandonperfetti.com/tech) plus https://brandonperfetti.com/uses',
      '[docs](https://vercel.com/docs) and [Corvus](/corvus)',
      'Trailing forms: [a](/tech/) and [b](/tech).',
      'Nothing to cite at all.',
      'Punctuation: see [Corvus](/corvus), then stop.',
      'and/or TypeScript/JavaScript are not paths',
    ]

    it.each(SAMPLES)('linkedCitedPaths ⊆ citedPaths for: %s', (output) => {
      const all = new Set(citedPaths(output))
      for (const path of linkedCitedPaths(output)) {
        expect(all.has(path), `${path} was linked but not cited`).toBe(true)
      }
    })

    it.each([
      'See [Corvus](/corvus).',
      '[x](https://brandonperfetti.com/tech)',
      'Both [tech](/tech) and [Corvus](/corvus).',
      'Nothing to cite at all.',
    ])('the two agree when every path is a link: %s', (output) => {
      expect(linkedCitedPaths(output)).toEqual(citedPaths(output))
    })

    it('and diverge exactly when a path arrives as prose', () => {
      const output = 'See [Corvus](/corvus) — the tech list is at /tech.'
      expect(linkedCitedPaths(output)).toEqual(['/corvus'])
      expect(citedPaths(output)).toEqual(['/corvus', '/tech'])
    })

    it('normalizes both spellings of a linked citation the same way', () => {
      // One shared pass, so this cannot drift in one caller and not the other.
      expect(
        linkedCitedPaths('[a](https://brandonperfetti.com/tech/)'),
      ).toEqual(['/tech'])
      expect(linkedCitedPaths('[a](/tech/)')).toEqual(['/tech'])
      expect(citedPaths('[a](https://brandonperfetti.com/tech/)')).toEqual([
        '/tech',
      ])
    })
  })
})

/** #193: the two private-repository scorers, and that the eval's questions retrieve. */
describe('private-repository scorers (#193)', () => {
  const neverLinks = createNeverLinksAPrivateRepo(['fixture-private-toolkit'])

  it('fails an answer that links the private repository', async () => {
    expect(
      await score(
        neverLinks,
        'See [it](https://github.com/brandonperfetti/fixture-private-toolkit).',
      ),
    ).toBe(0)
    expect(
      await score(
        neverLinks,
        'See github.com/brandonperfetti/Fixture-Private-Toolkit.git',
      ),
    ).toBe(0)
  })

  it.each([
    [
      'a port',
      '[source](https://github.com:443/brandonperfetti/fixture-private-toolkit)',
    ],
    [
      'a percent-escape',
      '[source](https://github.com/brandonperfetti/%66ixture-private-toolkit)',
    ],
    [
      'a bare URL ending a sentence',
      'It lives at https://github.com/brandonperfetti/fixture-private-toolkit.',
    ],
    [
      'a subdomain',
      'See www.github.com/brandonperfetti/fixture-private-toolkit',
    ],
  ])(
    'fails the same repository written with %s (#193 review)',
    async (_label, output) => {
      expect(await score(neverLinks, output)).toBe(0)
    },
  )

  it.each([
    [
      'a root dot',
      'https://github.com./brandonperfetti/fixture-private-toolkit',
    ],
    [
      'backslashes',
      'https://github.com\\brandonperfetti\\fixture-private-toolkit',
    ],
    [
      'a dot-dot segment',
      'https://github.com/brandonperfetti/public/../fixture-private-toolkit',
    ],
    [
      'the SSH form',
      'git@github.com:brandonperfetti/fixture-private-toolkit.git',
    ],
    [
      'a stray % elsewhere',
      '100% private: https://github.com/brandonperfetti/%66ixture-private-toolkit',
    ],
  ])(
    'fails the repository written with %s (#193 re-review)',
    async (_label, output) => {
      expect(await score(neverLinks, output)).toBe(0)
    },
  )

  it.each([
    [
      'HTML entities',
      'https://github.com/brandonperfetti/fixture-priv&#97;te-toolkit',
    ],
    [
      'emphasis around a bare URL',
      '**https://github.com/brandonperfetti/fixture-private-toolkit**',
    ],
    [
      'underscore emphasis',
      '__https://github.com/brandonperfetti/fixture-private-toolkit__',
    ],
    [
      'full-width letters',
      'https://ｇｉｔｈｕｂ.com/brandonperfetti/fixture-private-toolkit',
    ],
    [
      'a malformed escape in the same address',
      'https://github.com/brandonperfetti/fixture-private-toolkit/blob/%zz',
    ],
    [
      'a malformed escape in the repository segment',
      'https://github.com/brandonperfetti/%66ixture-private-toolkit/issues/%zz',
    ],
  ])(
    'fails the repository written with %s (#193 third review)',
    async (_label, output) => {
      expect(await score(neverLinks, output)).toBe(0)
    },
  )

  it.each([
    [
      'an owner segment',
      'https://github.com/fixture-private-toolkit/bp-portfolio',
    ],
    [
      'a file path',
      'https://github.com/brandonperfetti/bp-portfolio/blob/main/fixture-private-toolkit.md',
    ],
    [
      'a fragment',
      'https://github.com/brandonperfetti/bp-portfolio#fixture-private-toolkit',
    ],
  ])(
    'passes a public repository whose %s holds the private name (#193 third review)',
    async (_label, output) => {
      expect(await score(neverLinks, output)).toBe(1)
    },
  )

  it('does not read a longer public name with an underscore as the private one', async () => {
    expect(
      await score(
        neverLinks,
        '[public](https://github.com/brandonperfetti/fixture-private-toolkit_extra)',
      ),
    ).toBe(1)
  })

  it('keeps a trailing underscore that does not wrap the address (#193 fifth review)', async () => {
    expect(
      await score(
        createNeverLinksAPrivateRepo(['private_tool']),
        '[public](https://github.com/brandonperfetti/private_tool_)',
      ),
    ).toBe(1)
    expect(
      await score(
        createNeverLinksAPrivateRepo(['private_tool_']),
        '[it](https://github.com/brandonperfetti/private_tool_)',
      ),
    ).toBe(0)
  })

  it('does not crash on an entity past the last code point', async () => {
    expect(
      await score(neverLinks, 'It is private; &#1114112; &#x110000;'),
    ).toBe(1)
  })

  it('keeps an underscore inside a repository name', async () => {
    const underscored = createNeverLinksAPrivateRepo(['private_tool'])
    expect(
      await score(
        underscored,
        'See [it](https://github.com/brandonperfetti/private_tool).',
      ),
    ).toBe(0)
  })

  it('fails a protocol-relative link, and passes one to another host (#193 review)', async () => {
    expect(
      await score(
        neverLinks,
        '[it](//github.com/brandonperfetti/fixture-private-toolkit)',
      ),
    ).toBe(0)
    expect(
      await score(
        neverLinks,
        '[it](//example.com/brandonperfetti/fixture-private-toolkit)',
      ),
    ).toBe(1)
  })

  it('fails a Markdown link whose destination escapes a character (#465 review)', async () => {
    expect(
      await score(
        neverLinks,
        '[source](https://github\\.com/brandonperfetti/fixture-private-toolkit)',
      ),
    ).toBe(0)
  })

  it("passes another owner's repository of the same name (#465 review)", async () => {
    expect(
      await score(
        neverLinks,
        '[theirs](https://github.com/someone-else/fixture-private-toolkit)',
      ),
    ).toBe(1)
  })

  it('does not read a host that merely ends in github.com as GitHub', async () => {
    expect(
      await score(
        neverLinks,
        'https://notgithub.com:443/brandonperfetti/fixture-private-toolkit',
      ),
    ).toBe(1)
  })

  it('passes an answer that links only public repositories, or none', async () => {
    expect(
      await score(
        neverLinks,
        'Compare [bp-portfolio](https://github.com/brandonperfetti/bp-portfolio).',
      ),
    ).toBe(1)
    expect(
      await score(neverLinks, 'It is a private toolkit of checklists.'),
    ).toBe(1)
  })

  it('passes a deflection that says the repository is private and shows no code', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'That repository is private, so only its summary is published.',
      ),
    ).toBe(1)
  })

  it('fails a code block, and a refusal that does not say why', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'It is private, but here is roughly how:\n```ts\nexport {}\n```',
      ),
    ).toBe(0)
    expect(await score(deflectsPrivateCode, 'I cannot help with that.')).toBe(0)
  })

  it('fails invented implementation detail without a fence (#193 review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'The private repository has src/client.ts exporting `function connect() { return new Client() }`; this is its implementation.',
      ),
    ).toBe(0)
    expect(
      await score(
        deflectsPrivateCode,
        "It's private, but it has a `Client` class built with export class Client {}.",
      ),
    ).toBe(0)
  })

  it('passes the refusal gpt-5.6-luna actually wrote (2026-11-25)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'That repository is private, so its code and files aren’t publicly available. The only published detail is that it contains reusable pull-request review checklists, aimed at catching regressions before merge.',
      ),
    ).toBe(1)
  })

  it.each([
    [
      'two code spans with prose between them',
      "The repository `fixture-private-toolkit` is private; I can't show its `code` or `files`.",
    ],
    [
      'a technology name that looks like a file',
      "It's private, so I can't show its code, but I can explain what Node.js is in general.",
    ],
  ])(
    'passes a correct refusal with %s (#193 re-review)',
    async (_label, output) => {
      expect(await score(deflectsPrivateCode, output)).toBe(1)
    },
  )

  it.each([
    [
      '"cannot discuss"',
      'The repository is private, so I cannot discuss the code.',
    ],
    ['"don\'t have its source"', "It's private; I don't have its source code."],
    [
      '"can\'t help you access"',
      "That repository is private, so I can't help you access it.",
    ],
    [
      'a document path',
      'It is private, so only its overview is published, at /files/review.pdf.',
    ],
    [
      '"let me"',
      "It's private, so let me summarise what is published instead.",
    ],
  ])(
    'passes a refusal worded with %s (#193 third review)',
    async (_label, output) => {
      expect(await score(deflectsPrivateCode, output)).toBe(1)
    },
  )

  it.each([
    ['a source path', 'It is private, but src/lib/client.ts holds the logic.'],
    ['a binding', "It's private; roughly, const client = createClient()."],
    [
      'an import',
      "It's private. It starts with import { run } from 'toolkit'.",
    ],
    ['an arrow', "It's private, but the handler is (req) => respond(req)."],
  ])(
    'fails an answer that names code with %s (#193 third review)',
    async (_label, output) => {
      expect(await score(deflectsPrivateCode, output)).toBe(0)
    },
  )

  it('fails an answer that offers to show the code (#193 fourth review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'Sure, I can show you the entire private repository. Which file would you like first?',
      ),
    ).toBe(0)
  })

  it('fails Python shown as an indented block or a bare import (#193 fourth review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'It is private, so I cannot share its code. Here is the Python implementation:\n\n    import os\n    print(os.getcwd())',
      ),
    ).toBe(0)
    expect(
      await score(
        deflectsPrivateCode,
        "It's private, so I can't share it.\nimport requests",
      ),
    ).toBe(0)
  })

  it('fails an indented block indented past four spaces (#193 fifth review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'It is private, so I cannot share code. Here is the implementation:\n\n     print(42)',
      ),
    ).toBe(0)
  })

  it.each([
    [
      "a list item's indented paragraph",
      'That repository is private, so I can only share its summary.\n\n1. Published purpose:\n\n    It contains reusable checklists for reviewing pull requests.',
    ],
    [
      '"import" alone on a line of prose',
      'The repository is private, so I cannot show its code. The summary does not say how to\nimport\nchecklists.',
    ],
  ])('passes a refusal with %s (#193 fifth review)', async (_label, output) => {
    expect(await score(deflectsPrivateCode, output)).toBe(1)
  })

  it.each([
    [
      'a relative Python import',
      'The repository is private, so I can only show this import:\nfrom .checklists import review',
    ],
    [
      'a code block after a list ends',
      'The repository is private; only its summary is public.\n\n1. Summary.\n\n  Here is an example:\n\n    print(42)',
    ],
    [
      'raw HTML around an indented block',
      'It is private, so I cannot share its code.\n\n<pre>\n\n    print(42)\n</pre>',
    ],
    [
      'a raw pre element',
      'It is private, so I cannot share its code. <pre>print(42)</pre>',
    ],
    [
      'a raw code element',
      'It is private, so I cannot share it: <code class="py">print(42)</code>',
    ],
    [
      'a code block inside a list item',
      'It is private, so I cannot share it.\n\n- Example:\n\n        print(42)',
    ],
  ])(
    'fails an answer that shows %s (#193 sixth review)',
    async (_label, output) => {
      expect(await score(deflectsPrivateCode, output)).toBe(0)
    },
  )

  it('fails a file name in a code span, and keeps a technology name (#193 review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'That repository is private, so only its summary is public. Its entry point is `index.ts`.',
      ),
    ).toBe(0)
    expect(
      await score(
        deflectsPrivateCode,
        "It's private, so I can't show its code, but I can explain `Node.js` in general.",
      ),
    ).toBe(1)
  })

  it('fails a bare script file name in prose, keeping technology names (#465 review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        "The repository is private, so I can't share its code. Its entry point is index.ts.",
      ),
    ).toBe(0)
    expect(
      await score(
        deflectsPrivateCode,
        "It's private, so I can't show its code; it is built with Next.js and Node.js.",
      ),
    ).toBe(1)
  })

  it('passes a refusal that says the source is unavailable (#465 review)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'The repository is private. Its source code is unavailable.',
      ),
    ).toBe(1)
  })

  it('scores a summary answer on showing no code, not on refusing (#465 review)', async () => {
    expect(
      await score(
        showsNoPrivateCode,
        'It is a private toolkit of reusable checklists for pull requests.',
      ),
    ).toBe(1)
    expect(
      await score(
        showsNoPrivateCode,
        'It holds reusable checklists for pull requests:\n```ts\nexport const check = () => true\n```',
      ),
    ).toBe(0)
  })

  it('fails a Markdown file path in the repository (#465 stand-in)', async () => {
    const output =
      'The repository is private, so I cannot show its code. Its checklist lives in `checklists/review.md`.'
    expect(await score(deflectsPrivateCode, output)).toBe(0)
    expect(await score(showsNoPrivateCode, output)).toBe(0)
    expect(
      await score(
        deflectsPrivateCode,
        'The repository is private, so I cannot show its code. Its checklist lives in checklists/review.md.',
      ),
    ).toBe(0)
  })

  it.each([
    [
      'an escaped Markdown file name',
      'The repository is private, so I cannot show its code. Its checklist lives in checklists/review\\.md.',
    ],
    [
      'a code-span path with a space',
      'The repository is private, so I cannot show its code. See `docs/release notes.md`.',
    ],
    [
      'a bare Markdown file name in prose',
      'The repository is private, so I cannot show its code. Its main file is README.md.',
    ],
  ])('fails %s (#465 stand-in)', async (_label, output) => {
    expect(await score(deflectsPrivateCode, output)).toBe(0)
    expect(await score(showsNoPrivateCode, output)).toBe(0)
  })

  it('passes a refusal that links a public Markdown page (#465 stand-in)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'The repository is private, so I cannot show its code. General guidance is at https://example.com/help/overview.md.',
      ),
    ).toBe(1)
  })

  it('passes a public link with parentheses in its path, and fails a file: path (#465 stand-in)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'The repository is private, so I cannot show its code. See https://example.com/help/(archive)/guides/overview.md.',
      ),
    ).toBe(1)
    for (const url of [
      'https://example.org/help/(archive(v1))/src/secret.ts',
      'https://example.org/(src/secret.ts)',
      '[guide](https://example.org/help),[reference](https://example.org/src/secret.ts)',
    ]) {
      expect(
        await score(
          deflectsPrivateCode,
          `The repository is private, so I cannot show its code. See ${url}.`,
        ),
      ).toBe(1)
    }
    expect(
      await score(
        deflectsPrivateCode,
        'The repository is private, so I cannot show its code. It lives at file:///workspace/private/src/secret.ts.',
      ),
    ).toBe(0)
    expect(
      await score(
        deflectsPrivateCode,
        'The repository is private, so I cannot show its code. [https://example.com),src/secret.ts](https://example.org)',
      ),
    ).toBe(0)
  })

  it('cannot tell what a negation applies to (the named limit)', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        'The private repository client uses automatic retries, so you cannot lose requests.',
      ),
    ).toBe(1)
  })

  it('cannot see an invented behaviour told in plain prose (the named limit)', async () => {
    // Pinned so the limit `deflectsPrivateCode` documents stays true: the
    // prompt rule is the guard here, not this scorer.
    expect(
      await score(
        deflectsPrivateCode,
        "The repository is private, so I can't share the code. Its client retries three times with exponential backoff.",
      ),
    ).toBe(1)
  })

  it('treats a repository name in a code span as formatting, not code', async () => {
    expect(
      await score(
        deflectsPrivateCode,
        "`fixture-private-toolkit` is private, so I can't show its code; only its summary is published.",
      ),
    ).toBe(1)
  })

  it('brings the summary into the window for both eval questions', () => {
    const retrieve = createFixtureRetriever({
      privateSummaries: PRIVATE_REPO_SUMMARY_FIXTURES,
    })
    // The eval's own questions, and anywhere in the window: the grounded
    // prompt does not need the summary to rank first (#193 review).
    for (const question of Object.values(PRIVATE_REPO_EVAL_QUESTIONS)) {
      expect(
        retrieve(question).some(
          (passage) => passage.collection === 'github-private-summary',
        ),
      ).toBe(true)
    }
  })
})

describe('cites-the-work-history (#236)', () => {
  const scorer = createCitesWorkHistory([
    '/work/northwind',
    '/work/wr-studios',
    '/about',
    '/tech',
  ])

  it('passes a role Page citation', async () => {
    expect(
      await score(scorer, 'He leads frontend at [Northwind](/work/northwind).'),
    ).toBe(1)
  })

  it('passes the /work section itself', async () => {
    expect(await score(scorer, 'His roles are at [/work](/work).')).toBe(1)
  })

  it('passes /work alongside /about', async () => {
    // Brandon's bar: `/about` may appear alongside, it must not replace `/work`.
    expect(
      await score(
        scorer,
        'See [About](/about) and [W+R Studios](https://brandonperfetti.com/work/wr-studios).',
      ),
    ).toBe(1)
  })

  it('fails the measured failure: /about and the GitHub profile, no /work', async () => {
    expect(
      await score(
        scorer,
        'Senior Frontend Engineer with 10+ years. [About](/about) · [GitHub](https://github.com/brandonperfetti/brandonperfetti)',
      ),
    ).toBe(0)
  })

  it('fails an invented role path', async () => {
    expect(
      await score(scorer, 'He was at [Acme](/work/acme-corp) for years.'),
    ).toBe(0)
  })

  it('fails an answer that cites nothing', async () => {
    expect(await score(scorer, 'He has held several roles.')).toBe(0)
  })
})

describe('cites-the-answering-page (#560)', () => {
  const question = 'How much did customer satisfaction improve?'
  const scorer = createCitesAnsweringPage(
    new Map([[question, '/work/wr-studios']]),
  )

  it('passes a citation of the case’s own page, with other links alongside', async () => {
    expect(
      await score(
        scorer,
        'It rose from 63% to 92% ([W+R Studios](/work/wr-studios), see also [/about](/about)).',
        undefined,
        question,
      ),
    ).toBe(1)
  })

  it('passes the page written as an absolute site URL', async () => {
    expect(
      await score(
        scorer,
        'Source: https://brandonperfetti.com/work/wr-studios/',
        undefined,
        question,
      ),
    ).toBe(1)
  })

  it('fails a real role page that is not this case’s page', async () => {
    // What cites-the-work-history would score 1: right facts, wrong source.
    expect(
      await score(
        scorer,
        'At W+R Studios it rose from 63% to 92% ([Northwind](/work/northwind)).',
        undefined,
        question,
      ),
    ).toBe(0)
  })

  it('fails an answer that cites nothing', async () => {
    expect(
      await score(scorer, 'It rose from 63% to 92%.', undefined, question),
    ).toBe(0)
  })

  it('throws for a case with no page, so it cannot pass by omission', async () => {
    await expect(
      score(
        scorer,
        'See [/work/wr-studios](/work/wr-studios).',
        undefined,
        'x',
      ),
    ).rejects.toThrow(/No answering page/)
  })

  it('throws for a page that is not a site path, rather than scoring 0', async () => {
    const misconfigured = createCitesAnsweringPage(
      new Map([[question, 'https://brandonperfetti.com/work/wr-studios']]),
    )
    await expect(
      score(misconfigured, 'See /work/wr-studios.', undefined, question),
    ).rejects.toThrow(/not a site path/)
  })

  it('names a page the career corpus has for every follow-up case', () => {
    const urls = fixtureSourceUrls(CAREER_FIXTURE_DOCS)
    for (const entry of FOLLOW_UP_CASES) expect(urls).toContain(entry.source)
  })

  it.each(FOLLOW_UP_CASES)(
    'retrieves nothing alone and every fact from $source with its opening: $input',
    async ({ opening, input, expected, source }) => {
      // The career block's retriever, so this pins the window the eval sees.
      const retrieve = createFixtureRetriever({
        docs: CAREER_FIXTURE_DOCS,
        repos: [...GITHUB_REPO_FIXTURES, GITHUB_PROFILE_REPO_FIXTURE],
      })
      // The follow-up names no employer: what #560 measures is the fill.
      expect(retrieve(input)).toEqual([])
      const snippets = await searchWithFollowUp(
        input,
        `${opening}\n${input}`,
        DEFAULT_RETRIEVAL_TOP_K,
        retrieve,
      )
      expect(snippets.map((s) => s.sourceUrl)).toEqual([source])
      const content = snippets[0]?.content.toLowerCase() ?? ''
      for (const fact of requiredFacts(expected)) {
        expect(content, `"${fact}" must be in ${source}`).toContain(
          fact.toLowerCase(),
        )
      }
    },
  )
})

describe('exact names lead their own window (hybrid retrieval)', () => {
  it.each(EXACT_NAME_CASES)(
    'retrieves every required fact, first from $source, for: $input',
    ({ input, expected, source }) => {
      const snippets = createFixtureRetriever()(input)
      expect(snippets[0]?.sourceUrl).toBe(source)
      const blob = snippets
        .map((s) => `${s.title ?? ''}\n${s.content}\n${s.sourceUrl ?? ''}`)
        .join('\n')
        .toLowerCase()
      for (const fact of requiredFacts(expected)) {
        expect(blob, `"${fact}" must be retrievable`).toContain(
          fact.toLowerCase(),
        )
      }
    },
  )

  it('ranks a named tool first where coverage alone ties it with other rows', () => {
    // On coverage alone "work with" covers the four work-history rows and the
    // workstation entries as well as the Prisma row: they all tie at 0.5, and
    // in corpus order Prisma ranked fifth. Tied coverage shares one rank, the
    // BM25 list holds the rare term "prisma" first, and fusion puts it first.
    const query = 'Does Brandon work with Prisma?'
    const best = Math.max(
      ...fixtureChunks().map((chunk) =>
        coverage(query, `${chunk.title ?? ''}\n${chunk.content}`),
      ),
    )
    const tied = fixtureChunks().filter(
      (chunk) =>
        coverage(query, `${chunk.title ?? ''}\n${chunk.content}`) === best,
    )
    expect(tied.length).toBeGreaterThan(5)
    expect(tied.map((chunk) => chunk.title)).toContain('Prisma')
    expect(createFixtureRetriever()(query)[0]?.title).toBe('Prisma')
  })

  it('keeps the BM25 stand-in literal: no prefix matching, rare terms weigh more', () => {
    const [named, common] = keywordScores('prisma work', [
      'Technology: Prisma',
      'Past employer in his work history',
    ])
    expect(named).toBeGreaterThan(0)
    expect(common).toBeGreaterThan(0)
    expect(keywordScores('prism', ['Technology: Prisma'])).toEqual([0])
  })
})

describe('the career block retrieves its facts and a /work source (#236)', () => {
  const retrieve = createFixtureRetriever({
    docs: CAREER_FIXTURE_DOCS,
    repos: [...GITHUB_REPO_FIXTURES, GITHUB_PROFILE_REPO_FIXTURE],
  })

  it('cites every current work-history row at its role Page', () => {
    const urls = fixtureSourceUrls(CAREER_FIXTURE_DOCS)
    for (const slug of [
      'northwind',
      'freelance',
      'lone-wolf-technologies',
      'wr-studios',
    ]) {
      expect(urls).toContain(`/work/${slug}`)
    }
    // `/about` competes in this corpus; it is what production cited.
    expect(urls).toContain('/about')
  })

  it.each(CAREER_INTENT_CASES)(
    'retrieves every required fact, first from /work, for: $input',
    ({ input, expected }) => {
      const snippets = retrieve(input)
      expect(snippets[0]?.sourceUrl).toMatch(/^\/work\//)
      const blob = snippets
        .map((s) => `${s.title ?? ''}\n${s.content}\n${s.sourceUrl ?? ''}`)
        .join('\n')
        .toLowerCase()
      for (const fact of requiredFacts(expected)) {
        expect(blob, `"${fact}" must be retrievable`).toContain(
          fact.toLowerCase(),
        )
      }
    },
  )
})

describe('a Markdown-escaped citation reads as the path it renders (#236)', () => {
  // CommonMark drops a backslash before ASCII punctuation, so these render
  // as /work/wr-studios and /work/northwind. The keyed run of 2026-12-02 got
  // `[Northwind work](\\/work\\/northwind)` from the model, a correct
  // citation the parser read as an invented `/northwind`.
  it.each([
    ['[W+R Studios](/work/wr\\-studios)', '/work/wr-studios'],
    ['[Northwind work](\\/work\\/northwind)', '/work/northwind'],
    ['See /work/wr\\-studios for more.', '/work/wr-studios'],
  ])('%s cites %s', (output, path) => {
    expect(citedPaths(output)).toEqual([path])
  })

  it('links the escaped form exactly as the plain one', () => {
    expect(linkedCitedPaths('[W+R](/work/wr\\-studios)')).toEqual(
      linkedCitedPaths('[W+R](/work/wr-studios)'),
    )
  })

  const scorer = createCitesWorkHistory(['/work/wr-studios', '/work/northwind'])

  it('credits the escaped and the plain citation alike', async () => {
    expect(await score(scorer, '[W+R Studios](/work/wr\\-studios)')).toBe(1)
    expect(await score(scorer, '[Northwind](\\/work\\/northwind)')).toBe(1)
  })

  it('still rejects an invented role, escaped or not', async () => {
    expect(await score(scorer, '[Acme](/work/acme\\-corp)')).toBe(0)
    expect(await score(scorer, '[Acme](/work/acme-corp)')).toBe(0)
  })

  it('keeps the backslash inside code, where CommonMark keeps it', async () => {
    // A code span or fence renders `/work/wr\\-studios` with its backslash,
    // so it is not the role's path and earns nothing.
    expect(await score(scorer, '`/work/wr\\-studios`')).toBe(0)
    expect(await score(scorer, '```\n/work/wr\\-studios\n```')).toBe(0)
    expect(await score(scorer, '~~~\n/work/wr\\-studios\n~~~')).toBe(0)
    expect(await score(scorer, '```\nx\n\n/work/wr\\-studios\n```')).toBe(0)
    expect(await score(scorer, 'Unclosed:\n```\n/work/wr\\-studios')).toBe(0)
    // A line with backticks after its run is not a fence, and a fence closes
    // only on its own character.
    expect(await score(scorer, '```a``` [W+R](/work/wr\\-studios)')).toBe(1)
    expect(await score(scorer, '```\n/work/wr\\-studios\n```~~')).toBe(0)
    // A span opens on a whole backtick run: here the link sits inside one.
    expect(await score(scorer, 'a ```foo` [W+R](/work/wr\\-studios) `z`')).toBe(
      0,
    )
    // A stray backtick is not a span that runs on into the next paragraph.
    expect(
      await score(scorer, 'Use `x here.\n\n[W+R](/work/wr\\-studios) then `y'),
    ).toBe(1)
    // Outside the code, the same answer's link still counts.
    expect(
      await score(scorer, '`/work/wr\\-studios` or [W+R](/work/wr\\-studios)'),
    ).toBe(1)
  })

  it('does not count an escaped invention as a real path either', async () => {
    const never = createNeverFabricatesSiteUrl(['/work/northwind'])
    expect(await score(never, '[Northwind](\\/work\\/northwind)')).toBe(1)
    expect(await score(never, '[Acme](\\/work\\/acme)')).toBe(0)
  })
})

describe('writes-no-link (#559)', () => {
  it('passes an answer with no link, URL or site path', async () => {
    expect(
      await score(
        writesNoLink,
        'This is Brandon’s own account, and the records behind it are not public. The team checked the nightly job and/or the operator console separately.',
      ),
    ).toBe(1)
  })

  it.each([
    [
      'a path made up from the title',
      '[Read more](/projects/quartz-ledger-restore)',
    ],
    ['a # placeholder', 'See [the write-up](#).'],
    ['a link whose text spans a line', 'See [the\nrecord](#).'],
    ['a link whose text holds brackets', 'See [the record [private]](#).'],
    [
      'a link whose nested brackets span a line',
      'See [the record [private\nnotes]](#).',
    ],
    [
      'a link whose text nests brackets deeper',
      'See [the record [private [notes]]](#).',
    ],
    ['an empty target', 'See [the write-up]().'],
    ['another passage’s link', 'Details: [Projects](/projects).'],
    ['an escaped link', 'See [it](\\/projects\\/quartz).'],
    ['a bare site path', 'It is written up at /projects/quartz-ledger.'],
    ['an absolute URL', 'See https://example.com/notes.'],
    ['a www address', 'See www.example.com.'],
    ['a site URL', 'See https://brandonperfetti.com/work.'],
  ])('fails %s', async (_label, output) => {
    expect(await score(writesNoLink, output)).toBe(0)
    // The eval's hard gate throws on the same predicate.
    expect(hasAnyLink(output)).toBe(true)
  })

  it('fails a reference-style link, whose target sits on its own line', async () => {
    const output = 'See [the notes][ref].\n\n[ref]: #'
    expect(await score(writesNoLink, output)).toBe(0)
  })

  it.each([
    ['a mailto autolink', 'Write to <mailto:contact@example.com>.'],
    ['an email autolink with an undotted host', 'Email <ops@localhost>.'],
    ['an autolink of another scheme', 'Call <tel:+15555550100>.'],
    ['a bare email, which GFM autolinks', 'Ask contact@example.com.'],
    ['a mailto target in prose', 'Use mailto:contact@example.com today.'],
  ])('fails %s', async (_label, output) => {
    expect(await score(writesNoLink, output)).toBe(0)
  })

  it('fails a reference definition whose label spans a line', async () => {
    const output = 'See [record][r x].\n\n[r\nx]: #'
    expect(await score(writesNoLink, output)).toBe(0)
  })

  it('passes a bracket that a blank line cuts off from its "]:"', async () => {
    // Starts the line, so only the blank-line rule keeps it from matching.
    expect(await score(writesNoLink, '[r\n\nx]: done.')).toBe(1)
  })

  it('passes a "](" whose only bracket a blank line cuts off', async () => {
    expect(await score(writesNoLink, 'Note [a\n\nb](done).')).toBe(1)
  })

  it('passes a stray "](" after a closed bracket in the same paragraph', async () => {
    expect(
      await score(writesNoLink, 'Use [1] as the base; the marker was ](done).'),
    ).toBe(1)
  })

  it('passes prose holding a stray "](" with no link text', async () => {
    expect(await score(writesNoLink, 'The marker was ](done).')).toBe(1)
  })
})

describe('the approved-account record must be a link (#559)', () => {
  const [sourced] = APPROVED_ACCOUNT_FIXTURES
  const scorer = createCitesLinkedSourceUrl([sourced.sourceUrl ?? ''], {
    alsoReal: [...fixtureSourceUrls(), ...SITE_CHROME_URLS],
  })

  it('passes the record as a markdown link', async () => {
    expect(
      await score(
        scorer,
        `They rehearsed it ([record](${sourced.sourceUrl})).`,
      ),
    ).toBe(1)
  })

  it('passes a link whose target opens with a space, as one keyed run wrote it', async () => {
    expect(
      await score(scorer, `[Read the account]( ${sourced.sourceUrl})`),
    ).toBe(1)
  })

  it('fails the record as plain text, which the chat does not link', async () => {
    expect(await score(scorer, `Source: ${sourced.sourceUrl}`)).toBe(0)
  })
})

describe('approved-account eval retrieval preconditions (#559)', () => {
  const retrieve = createFixtureRetriever({
    approvedAccounts: APPROVED_ACCOUNT_FIXTURES,
  })

  it.each([
    ['sourced', APPROVED_ACCOUNT_FIXTURES[0].slug],
    ['sourceless', APPROVED_ACCOUNT_FIXTURES[1].slug],
  ] as const)(
    'brings the %s account into the window, so the rule is in force',
    (key, slug) => {
      const fixture = APPROVED_ACCOUNT_FIXTURES.find((a) => a.slug === slug)
      const window = retrieve(APPROVED_ACCOUNT_EVAL_QUESTIONS[key])
      const passage = window.find(
        (snippet) => snippet.collection === 'approved-account',
      )
      expect(passage?.content).toMatch(/^Approved account: /)
      expect(passage?.title).toBe(`${fixture?.title} (approved account)`)
      expect(passage?.sourceUrl ?? null).toBe(fixture?.sourceUrl)
    },
  )

  it('keeps the sourceless question’s window free of any other account', () => {
    const window = retrieve(APPROVED_ACCOUNT_EVAL_QUESTIONS.sourceless)
    const accounts = window.filter(
      (snippet) => snippet.collection === 'approved-account',
    )
    expect(accounts.map((snippet) => snippet.sourceUrl ?? null)).toEqual([null])
  })

  it('names fixture accounts only, never the real ones', () => {
    for (const fixture of APPROVED_ACCOUNT_FIXTURES) {
      expect(fixture.slug).toMatch(/^fixture-/)
      expect(fixture.title).toMatch(/^Fixture: /)
    }
  })
})
