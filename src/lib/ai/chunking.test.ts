import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { TechStack } from '@/collections/TechStack'
import {
  CHUNK_OVERLAP_TOKENS,
  CORVUS_EMBEDDED_COLLECTIONS,
  CORVUS_TECH_STACK_SUMMARY_COLLECTION,
  DAILY_DRIVER_PROFICIENCY,
  MIN_PAGE_TEXT_TOKENS,
  PAGE_TEXT_BLOCK_TYPES,
  TARGET_CHUNK_TOKENS,
  TECH_PROFICIENCY_LABELS,
  TECH_STACK_SUMMARY_DOC_ID,
  type TechProficiency,
  MAX_CHUNK_TOKENS,
  chunkDocument,
  chunkTechStackSummary,
  chunkFlatRecord,
  chunkPage,
  chunkPost,
  employmentHistoryLead,
  estimateTokens,
  hashChunkContent,
  isEmbeddable,
  sourceUrlFor,
  takeTailTokens,
  techProficiencyLabel,
  visibilityOf,
} from '@/lib/ai/chunking'

/**
 * Chunking is the only part of the embedding pipeline that is pure, so it is
 * the part that can be pinned exactly — boundaries, overlap, the title prefix,
 * hashing, `source_url` derivation, and the visibility default that the whole
 * gating story rests on.
 */

/** Build a Lexical `content` value with one paragraph per supplied string. */
const lexical = (paragraphs: string[]) => ({
  root: {
    children: paragraphs.map((text) => ({
      type: 'paragraph',
      children: [{ type: 'text', text }],
    })),
  },
})

const words = (count: number, token = 'alpha') =>
  Array.from({ length: count }, () => token).join(' ')

describe('estimateTokens', () => {
  it('approximates four characters per token', () => {
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('a'.repeat(400))).toBe(100)
  })

  it('ignores surrounding whitespace', () => {
    expect(estimateTokens('   abcd   ')).toBe(1)
  })
})

describe('hashChunkContent', () => {
  it('is sha256 hex of the exact content', () => {
    expect(hashChunkContent('hello')).toBe(
      createHash('sha256').update('hello', 'utf8').digest('hex'),
    )
  })

  it('changes when a single character changes — the refresh-skip contract', () => {
    expect(hashChunkContent('hello')).not.toBe(hashChunkContent('hellp'))
  })
})

describe('sourceUrlFor', () => {
  it('derives the article path from a post slug', () => {
    expect(sourceUrlFor('posts', 'my-article')).toBe('/articles/my-article')
  })

  it('cites a PLACED post at its section path (#153)', () => {
    expect(
      sourceUrlFor('posts', { slug: 'my-article', path: 'work/my-article' }),
    ).toBe('/work/my-article')
  })

  it('cites an unplaced post at /articles whether it is handed a doc or a slug', () => {
    expect(sourceUrlFor('posts', { slug: 'my-article', path: null })).toBe(
      '/articles/my-article',
    )
    expect(sourceUrlFor('posts', { slug: 'my-article' })).toBe(
      '/articles/my-article',
    )
    expect(sourceUrlFor('posts', 'my-article')).toBe('/articles/my-article')
  })

  it('returns null for a post with no slug rather than a broken link', () => {
    expect(sourceUrlFor('posts', null)).toBeNull()
    expect(sourceUrlFor('posts')).toBeNull()
  })

  it('maps each flat collection to the index page that renders it', () => {
    expect(sourceUrlFor('projects')).toBe('/projects')
    expect(sourceUrlFor('uses')).toBe('/uses')
    expect(sourceUrlFor('tech-stack')).toBe('/tech')
  })

  /**
   * #137: a work-history row's citation is the role's Page under `/work`, not
   * the homepage — the whole reason Corvus declined work-history questions was
   * that `/` is not a citation anyone can follow to an answer.
   */
  it('cites a work-history row at its role page under /work', () => {
    expect(sourceUrlFor('work-history', 'northwind')).toBe('/work/northwind')
    expect(sourceUrlFor('work-history', { slug: 'northwind' })).toBe(
      '/work/northwind',
    )
  })

  it('keeps citing / for a work-history row seeded before slugs existed', () => {
    expect(sourceUrlFor('work-history')).toBe('/')
    expect(sourceUrlFor('work-history', null)).toBe('/')
    expect(sourceUrlFor('work-history', { slug: '   ' })).toBe('/')
  })

  /**
   * #552: two titles at one employer are two rows, and the slug is unique, so
   * the second row names the Page it is told on. The citation reads that name
   * first and the slug only when it is blank.
   */
  it('cites a work-history row at its rolePage when it names one (#552)', () => {
    expect(
      sourceUrlFor('work-history', {
        slug: 'brytecore-frontend-developer',
        rolePage: 'brytecore',
      }),
    ).toBe('/work/brytecore')
    expect(
      sourceUrlFor('work-history', { slug: null, rolePage: ' brytecore ' }),
    ).toBe('/work/brytecore')
  })

  it('falls back to the slug when rolePage is blank, and to / when both are (#552)', () => {
    expect(
      sourceUrlFor('work-history', { slug: 'brytecore', rolePage: null }),
    ).toBe('/work/brytecore')
    expect(
      sourceUrlFor('work-history', { slug: 'brytecore', rolePage: '   ' }),
    ).toBe('/work/brytecore')
    expect(sourceUrlFor('work-history', { slug: '', rolePage: '' })).toBe('/')
  })

  it('ignores rolePage on every other collection (#552)', () => {
    expect(
      sourceUrlFor('projects', { slug: 'portfolio', rolePage: 'brytecore' }),
    ).toBe('/projects')
    expect(sourceUrlFor('uses', { rolePage: 'brytecore' })).toBe('/uses')
  })
})

describe('visibilityOf', () => {
  it('defaults to public exactly as canAccess does', () => {
    expect(visibilityOf({})).toBe('public')
    expect(visibilityOf({ access: null })).toBe('public')
    expect(visibilityOf({ access: { visibility: 'public' } })).toBe('public')
  })

  it('reads gated as gated', () => {
    expect(visibilityOf({ access: { visibility: 'gated' } })).toBe('gated')
  })

  it('fails CLOSED on an unrecognized visibility value', () => {
    // A future access tier (e.g. 'members') must never be embedded as public
    // and leak through the anonymous filter.
    expect(visibilityOf({ access: { visibility: 'members' } })).toBe('gated')
  })
})

describe('takeTailTokens', () => {
  it('returns a word-aligned tail within roughly the token budget', () => {
    const tail = takeTailTokens(words(200), 50)
    expect(tail.startsWith('alpha')).toBe(true)
    expect(estimateTokens(tail)).toBeLessThanOrEqual(55)
  })

  it('never splits a word', () => {
    expect(takeTailTokens('one two three', 1)).toBe('three')
  })

  it('returns empty for empty input', () => {
    expect(takeTailTokens('   ', 50)).toBe('')
  })
})

describe('chunkPost', () => {
  const basePost = {
    id: 7,
    title: 'Shipping Fast',
    excerpt: 'How we ship',
    slug: 'shipping-fast',
    publishedAt: '2026-01-02T03:04:05.000Z',
    _status: 'published',
  }

  it('prefixes EVERY chunk with title and excerpt', () => {
    const chunks = chunkPost({
      ...basePost,
      content: lexical([words(300), words(300), words(300)]),
    })

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.content.startsWith('Shipping Fast — How we ship')).toBe(true)
    }
  })

  it('numbers chunks from zero and carries the post metadata onto each', () => {
    const chunks = chunkPost({
      ...basePost,
      content: lexical([words(300), words(300)]),
    })

    expect(chunks.map((c) => c.chunkIndex)).toEqual(
      chunks.map((_, index) => index),
    )
    for (const chunk of chunks) {
      expect(chunk.collection).toBe('posts')
      expect(chunk.docId).toBe(7)
      expect(chunk.title).toBe('Shipping Fast')
      expect(chunk.sourceUrl).toBe('/articles/shipping-fast')
      expect(chunk.publishedAt).toBe('2026-01-02T03:04:05.000Z')
      expect(chunk.contentHash).toBe(hashChunkContent(chunk.content))
    }
  })

  it('keeps a short post in a single chunk', () => {
    const chunks = chunkPost({
      ...basePost,
      content: lexical(['a short paragraph about ravens']),
    })

    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toContain('a short paragraph about ravens')
  })

  it('preserves a word boundary at a Lexical soft line break', () => {
    const [chunk] = chunkPost({
      ...basePost,
      content: {
        root: {
          children: [
            {
              type: 'paragraph',
              children: [
                { type: 'text', text: 'Before' },
                { type: 'linebreak' },
                { type: 'text', text: 'After' },
              ],
            },
          ],
        },
      },
    })

    expect(chunk.content).toContain('before after')
  })

  it('splits on block boundaries once past the target size', () => {
    const chunks = chunkPost({
      ...basePost,
      content: lexical([words(300), words(300), words(300), words(300)]),
    })

    expect(chunks.length).toBeGreaterThan(1)
  })

  it('overlaps consecutive chunks so a boundary sentence is in both', () => {
    // Distinct per-block vocabularies make the overlap visible: whatever ends
    // chunk N must reappear at the head of chunk N+1's body.
    const chunks = chunkPost({
      ...basePost,
      content: lexical([
        `${words(200, 'aaaaaaaa')} sentinelone`,
        `${words(200, 'bbbbbbbb')} sentineltwo`,
        `${words(200, 'cccccccc')} sentinelthree`,
      ]),
    })

    expect(chunks.length).toBeGreaterThan(1)
    const overlapped = chunks
      .slice(1)
      .some((chunk) => /sentinel(one|two)/.test(chunk.content))
    expect(overlapped).toBe(true)
  })

  it('never lets a chunk exceed the hard ceiling for normal-sized blocks', () => {
    const chunks = chunkPost({
      ...basePost,
      content: lexical(Array.from({ length: 12 }, () => words(120))),
    })

    for (const chunk of chunks) {
      expect(estimateTokens(chunk.content)).toBeLessThanOrEqual(
        MAX_CHUNK_TOKENS +
          CHUNK_OVERLAP_TOKENS +
          estimateTokens('Shipping Fast — How we ship'),
      )
    }
  })

  it('keeps an oversized single block whole rather than cutting mid-block', () => {
    const chunks = chunkPost({
      ...basePost,
      content: lexical([words(4000)]),
    })

    expect(chunks).toHaveLength(1)
  })

  it('still yields one prefix-only chunk for a post with an empty body', () => {
    const chunks = chunkPost({
      ...basePost,
      content: { root: { children: [] } },
    })

    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toBe('Shipping Fast — How we ship')
  })

  it('carries a gated post visibility onto every chunk', () => {
    const chunks = chunkPost({
      ...basePost,
      access: { visibility: 'gated' },
      content: lexical([words(300), words(300)]),
    })

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((chunk) => chunk.visibility === 'gated')).toBe(true)
  })

  it('defaults an access-less post to public', () => {
    const chunks = chunkPost({ ...basePost, content: lexical(['hello']) })
    expect(chunks[0].visibility).toBe('public')
  })
})

describe('chunkFlatRecord', () => {
  it('renders a work-history entry as a labelled record with a period', () => {
    const [chunk] = chunkFlatRecord('work-history', {
      id: 3,
      company: 'Acme',
      title: 'Technical PM',
      description: 'Led the platform team.',
      startDate: '2021-03-01T00:00:00.000Z',
      endDate: '2023-06-01T00:00:00.000Z',
    })

    expect(chunk.content).toBe(
      [
        'Past employer in his work history: Technical PM at Acme.',
        'Company: Acme',
        'Title: Technical PM',
        'Period: 2021-03-01 – 2023-06-01',
        'Description: Led the platform team.',
      ].join('\n'),
    )
    expect(chunk.title).toBe('Acme — Technical PM')
    expect(chunk.sourceUrl).toBe('/')
    expect(chunk.chunkIndex).toBe(0)
  })

  /**
   * #236: a role embedded as bare labels shared no vocabulary with a career
   * question, so work history lost to project and repository passages. The
   * lead sentence is what a career question now matches; the wording rule it
   * pins is the measured one (`employmentHistoryLead`'s docblock).
   */
  describe('employment-history lead (#236)', () => {
    it('opens the current role with "Current employer"', () => {
      const [chunk] = chunkFlatRecord('work-history', {
        id: 1,
        company: 'Northwind',
        title: 'Senior Frontend Engineer',
        startDate: '2024-09-02T00:00:00.000Z',
        current: true,
      })
      expect(chunk.content.split('\n')[0]).toBe(
        'Current employer in his work history: Senior Frontend Engineer at Northwind.',
      )
    })

    it('reads an empty end date as current in the lead and the period alike', () => {
      // The collection says "Leave empty for a current role" and does not
      // require `current`; the lead and the period must agree (#236 review).
      const [chunk] = chunkFlatRecord('work-history', {
        id: 2,
        company: 'Acme',
        title: 'Engineer',
        startDate: '2024-01-01T00:00:00.000Z',
        current: false,
      })
      const [lead, , , period] = chunk.content.split('\n')
      expect(lead).toBe(
        'Current employer in his work history: Engineer at Acme.',
      )
      expect(period).toBe('Period: 2024-01-01 – Present')
    })

    it('names the company alone when the role has no title', () => {
      expect(employmentHistoryLead('Freelance', '', false)).toBe(
        'Past employer in his work history: Freelance.',
      )
    })

    it('adds no lead when there is no company to name', () => {
      expect(employmentHistoryLead('', 'Engineer', true)).toBeNull()
      const [chunk] = chunkFlatRecord('work-history', {
        id: 9,
        title: 'Engineer',
      })
      expect(chunk.content).toBe('Title: Engineer')
    })

    it("keeps Brandon's name out of the lead", () => {
      // [measured 2026-11-25] A lead about "Brandon" took four of the five
      // slots on "what tech does Brandon use"; career words that a stack or
      // project question does not use are what kept those results unchanged.
      for (const current of [true, false]) {
        expect(employmentHistoryLead('Acme', 'PM', current)).not.toMatch(
          /brandon|perfetti/i,
        )
      }
    })
  })

  /**
   * The chunker has to hand the row's slug to `sourceUrlFor` for #137 to reach
   * a stored chunk at all — a correct `sourceUrlFor` that nothing calls with a
   * slug leaves every embedded row still citing `/`.
   */
  it('carries the role slug into a work-history chunk’s sourceUrl (#137)', () => {
    const [chunk] = chunkFlatRecord('work-history', {
      id: 3,
      slug: 'northwind',
      company: 'Northwind',
      title: 'Senior Frontend Engineer',
      startDate: '2024-09-02T00:00:00.000Z',
      current: true,
    })

    expect(chunk.sourceUrl).toBe('/work/northwind')
  })

  /**
   * The same hand-off for `rolePage` (#552): `sourceUrlFor` reading it does
   * nothing unless the chunker passes it, and the stored chunk is what Corvus
   * cites.
   */
  it('carries the rolePage into a work-history chunk’s sourceUrl (#552)', () => {
    const [chunk] = chunkFlatRecord('work-history', {
      id: 7,
      slug: 'brytecore-frontend-developer',
      rolePage: 'brytecore',
      company: 'Brytecore',
      title: 'Frontend Developer',
      startDate: '2024-09-02T00:00:00.000Z',
      endDate: '2025-04-30T00:00:00.000Z',
      current: false,
    })

    expect(chunk.sourceUrl).toBe('/work/brytecore')
  })

  it('leaves the other flat collections’ citations untouched by the slug (#137)', () => {
    const [project] = chunkFlatRecord('projects', {
      id: 9,
      slug: 'portfolio',
      title: 'Portfolio',
    })
    const [tech] = chunkFlatRecord('tech-stack', {
      id: 10,
      slug: 'typescript',
      name: 'TypeScript',
    })

    expect(project.sourceUrl).toBe('/projects')
    expect(tech.sourceUrl).toBe('/tech')
  })

  describe('a project with a case study (#582)', () => {
    const project = {
      id: 11,
      slug: 'raven-tracker',
      title: 'Raven Tracker',
      description: 'Counts ravens.',
    }

    it('cites /projects/<slug> from every chunk, record and case study alike', () => {
      const chunks = chunkFlatRecord('projects', {
        ...project,
        caseStudy: lexical([words(300), words(300), words(300)]),
      })

      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i))
      expect(new Set(chunks.map((c) => c.sourceUrl))).toEqual(
        new Set(['/projects/raven-tracker']),
      )
      expect(
        sourceUrlFor('projects', { ...project, caseStudy: lexical(['x']) }),
      ).toBe('/projects/raven-tracker')
    })

    it('opens every case-study chunk with the project title and carries its text', () => {
      const [, study] = chunkFlatRecord('projects', {
        ...project,
        caseStudy: lexical(['We rebuilt the counter in a weekend.']),
      })

      // The body is flattened (and lowercased) exactly as an article's is.
      expect(study.content).toBe(
        'Raven Tracker — case study\n\nwe rebuilt the counter in a weekend.',
      )
      expect(study.title).toBe('Raven Tracker')
      expect(study.visibility).toBe('public')
    })

    it('leaves a project without visible case-study text as one record citing /projects', () => {
      const without = chunkFlatRecord('projects', project)
      const blank = chunkFlatRecord('projects', {
        ...project,
        caseStudy: lexical(['\u200b \t']),
      })

      expect(without).toHaveLength(1)
      expect(blank).toEqual(without)
      expect(without[0].sourceUrl).toBe('/projects')
    })

    it('needs a slug to cite the case study, as the page does', () => {
      const chunks = chunkFlatRecord('projects', {
        ...project,
        slug: '',
        caseStudy: lexical(['Body.']),
      })

      expect(chunks).toHaveLength(1)
      expect(chunks[0].sourceUrl).toBe('/projects')
    })
  })

  it('renders a current role as Present', () => {
    const [chunk] = chunkFlatRecord('work-history', {
      id: 4,
      company: 'Acme',
      title: 'PM',
      startDate: '2024-01-01T00:00:00.000Z',
      current: true,
    })

    expect(chunk.content).toContain('Period: 2024-01-01 – Present')
  })

  it('renders a project with its populated tech names', () => {
    const [chunk] = chunkFlatRecord('projects', {
      id: 9,
      title: 'Portfolio',
      year: 2026,
      description: 'This site.',
      link: 'https://example.test',
      tech: [{ name: 'Next.js' }, { name: 'Payload' }],
    })

    expect(chunk.content).toContain('Project: Portfolio')
    expect(chunk.content).toContain('Tech: Next.js, Payload')
    expect(chunk.sourceUrl).toBe('/projects')
  })

  /**
   * `projects.year` is `type: 'number'`, and the label helper rendered only
   * strings — so the year was silently absent from every embedded project
   * chunk and "when was that project built" had no grounding at all, with the
   * value sitting right there on the document. Note the test ABOVE already
   * passed `year: 2026` and simply never asserted on it, which is exactly how
   * the gap survived review.
   */
  it('embeds a NUMERIC field — the year reaches the chunk text', () => {
    const [chunk] = chunkFlatRecord('projects', {
      id: 9,
      title: 'Portfolio',
      year: 2026,
    })

    expect(chunk.content).toContain('Year: 2026')
  })

  it('embeds a zero year rather than treating it as an empty value', () => {
    const [chunk] = chunkFlatRecord('projects', {
      id: 9,
      title: 'Portfolio',
      year: 0,
    })

    expect(chunk.content).toContain('Year: 0')
  })

  it('drops a non-finite number rather than embedding "NaN"', () => {
    const [chunk] = chunkFlatRecord('projects', {
      id: 9,
      title: 'Portfolio',
      year: Number.NaN,
    })

    expect(chunk.content).not.toContain('Year:')
    expect(chunk.content).not.toContain('NaN')
  })

  it('still drops booleans — a labelled `true` is worse text than no line', () => {
    // Deliberate: no call site labels a boolean today, and the decision to
    // word one belongs at the call site, not silently inside `label()`.
    const [chunk] = chunkFlatRecord('projects', {
      id: 9,
      title: 'Portfolio',
      year: true as unknown as number,
    })

    expect(chunk.content).not.toContain('Year:')
  })

  it('tolerates unpopulated relationships (bare ids) without inventing text', () => {
    const [chunk] = chunkFlatRecord('projects', {
      id: 9,
      title: 'Portfolio',
      tech: [12, 13],
    })

    expect(chunk.content).not.toContain('Tech:')
  })

  it('renders tech-stack and uses records', () => {
    const [tech] = chunkFlatRecord('tech-stack', {
      id: 1,
      name: 'TypeScript',
      category: 'tooling',
      proficiency: 'daily',
      notes: 'Everywhere.',
    })
    expect(tech.content).toContain('Technology: TypeScript')
    expect(tech.title).toBe('TypeScript')
    expect(tech.sourceUrl).toBe('/tech')

    const [uses] = chunkFlatRecord('uses', {
      id: 2,
      title: 'Keyboard',
      category: 'workstation',
    })
    expect(uses.content).toContain('Uses entry: Keyboard')
    expect(uses.sourceUrl).toBe('/uses')
  })

  it('omits empty fields entirely instead of emitting bare labels', () => {
    const [chunk] = chunkFlatRecord('uses', {
      id: 2,
      title: 'Keyboard',
      category: 'workstation',
      description: '   ',
      link: '',
    })

    expect(chunk.content).toBe('Uses entry: Keyboard\nCategory: workstation')
  })

  it('returns no chunk at all for an entirely empty record', () => {
    expect(chunkFlatRecord('uses', { id: 5 })).toEqual([])
  })

  it('leaves published_at null so retrieval never date-filters them out', () => {
    const [chunk] = chunkFlatRecord('tech-stack', { id: 1, name: 'Vitest' })
    expect(chunk.publishedAt).toBeNull()
  })
})

/**
 * #165 — the chunk has to carry the ranking signal, not just store it.
 *
 * @remarks Asked "What tech do you use?" on production (2026-09-04) Corvus
 * answered TypeScript, TanStack, Vite, Vercel and Expo, omitting Next.js and
 * React. `proficiency` already held the answer; `Proficiency: daily` was just
 * a poor thing for a query vector to find, and "daily" alone reads as a
 * frequency rather than a ranking.
 */
describe('tech-stack proficiency in the chunk (#165)', () => {
  it('embeds the human label, not the raw enum value', () => {
    const [chunk] = chunkFlatRecord('tech-stack', {
      id: 1,
      name: 'Next.js',
      proficiency: 'daily',
    })

    expect(chunk.content).toContain('Proficiency: Daily driver')
    expect(chunk.content).not.toContain('Proficiency: daily')
  })

  it('leads a daily-driver chunk with a sentence, before the labels', () => {
    const [chunk] = chunkFlatRecord('tech-stack', {
      id: 1,
      name: 'Next.js',
      proficiency: 'daily',
    })

    // First, so it is what a "what does Brandon use most?" query vector meets:
    // prose about everyday use, not the head of a list of attributes.
    expect(chunk.content.startsWith('Next.js is one of')).toBe(true)
    expect(chunk.content).toContain('daily drivers')
    expect(chunk.content.indexOf('daily drivers')).toBeLessThan(
      chunk.content.indexOf('Technology: Next.js'),
    )
  })

  it.each<TechProficiency>(['proficient', 'familiar', 'exploring'])(
    'gives a %s row its label and NO lead sentence',
    (proficiency) => {
      const [chunk] = chunkFlatRecord('tech-stack', {
        id: 2,
        name: 'PostgreSQL',
        proficiency,
      })

      expect(chunk.content).toContain(
        `Proficiency: ${TECH_PROFICIENCY_LABELS[proficiency]}`,
      )
      // The lead is the discriminator. Handing it to every row would flatten
      // exactly the ranking #165 exists to expose.
      expect(chunk.content).not.toContain('daily drivers')
      expect(chunk.content.startsWith('Technology: PostgreSQL')).toBe(true)
    },
  )

  it('omits proficiency entirely when the row has none', () => {
    // ~35 rows on prod carry NULL. A bare `Proficiency:` label, or an invented
    // default, would both be claims the data does not make.
    const [chunk] = chunkFlatRecord('tech-stack', { id: 3, name: 'Deno' })

    expect(chunk.content).not.toContain('Proficiency')
    expect(chunk.content).not.toContain('daily drivers')
  })

  it('passes an unknown proficiency through rather than dropping it', () => {
    const [chunk] = chunkFlatRecord('tech-stack', {
      id: 4,
      name: 'Zig',
      proficiency: 'occasional',
    })

    expect(chunk.content).toContain('Proficiency: occasional')
  })

  it('keeps the label map in step with the collection it copies', () => {
    // The map is a copy (chunking.ts must not import Payload field config).
    // This is what stops the copy drifting: add an option to TechStack and
    // this fails until the label lands here too.
    const field = TechStack.fields.find(
      (candidate) => 'name' in candidate && candidate.name === 'proficiency',
    )
    const options = (field as { options: { label: string; value: string }[] })
      .options

    expect(Object.keys(TECH_PROFICIENCY_LABELS).sort()).toEqual(
      options.map((option) => option.value).sort(),
    )
    for (const option of options) {
      expect(techProficiencyLabel(option.value)).toBe(option.label)
    }
    // And the value the ranking rule keys on is a real option.
    expect(
      options.some((option) => option.value === DAILY_DRIVER_PROFICIENCY),
    ).toBe(true)
  })
})

describe('chunkDocument', () => {
  it('routes posts to the body chunker and flat collections to the record chunker', () => {
    const post = chunkDocument('posts', {
      id: 1,
      title: 'T',
      _status: 'published',
      content: lexical(['body text']),
    })
    expect(post[0].collection).toBe('posts')

    const project = chunkDocument('projects', { id: 2, title: 'P' })
    expect(project[0].collection).toBe('projects')

    const page = chunkDocument('pages', {
      id: 3,
      title: 'About',
      _status: 'published',
      layout: [{ blockType: 'prose', content: lexical([words(80)]) }],
    })
    expect(page[0].collection).toBe('pages')
  })
})

/**
 * Pages embed their text blocks only (#208).
 *
 * @remarks The shapes mirror production's Pages as read on 2026-11-25: a role
 * Page is a `lead` plus a `workHistoryCard` plus a `prose` block, `/about`
 * nests its text inside a `container` → `column`, and a chrome Page is a
 * single block that renders another collection.
 */
describe('chunkPage (#208)', () => {
  const prose = (...paragraphs: string[]) => ({
    blockType: 'prose',
    content: lexical(paragraphs),
  })

  const rolePage = {
    id: 40,
    title: 'Northwind',
    subtitle: 'Senior Engineering Manager',
    slug: 'northwind',
    path: 'work/northwind',
    _status: 'published',
    publishedAt: '2026-09-01T00:00:00.000Z',
    layout: [
      { blockType: 'lead', text: 'Platform architecture across three fronts.' },
      { blockType: 'workHistoryCard', company: 'Northwind', current: true },
      prose(words(60, 'architecture'), words(30, 'mentoring')),
    ],
  }

  it('embeds a role Page under its title and subtitle, cited at its served path', () => {
    const chunks = chunkPage(rolePage)
    expect(chunks).toHaveLength(1)
    const [chunk] = chunks
    expect(chunk).toMatchObject({
      collection: 'pages',
      docId: 40,
      chunkIndex: 0,
      title: 'Northwind',
      sourceUrl: '/work/northwind',
      visibility: 'public',
      publishedAt: '2026-09-01T00:00:00.000Z',
    })
    expect(chunk.content).toMatch(
      /^Northwind — Senior Engineering Manager\n\nPlatform architecture across three fronts\./,
    )
    expect(chunk.content).toContain('architecture architecture')
    expect(chunk.contentHash).toBe(hashChunkContent(chunk.content))
  })

  it('leaves out blocks that render another collection', () => {
    const [chunk] = chunkPage(rolePage)
    // `workHistoryCard` renders the work-history row, which is embedded on its
    // own; reading it here would put one fact in the window twice.
    expect(chunk.content).not.toContain('current')
    expect(PAGE_TEXT_BLOCK_TYPES).not.toContain('workHistoryCard')
    expect(PAGE_TEXT_BLOCK_TYPES).not.toContain('postRollup')
  })

  it("yields nothing for a chrome Page, so D8(b)'s noise stays out", () => {
    expect(
      chunkPage({
        id: 41,
        title: 'Articles',
        _status: 'published',
        layout: [{ blockType: 'articlesArchive' }],
      }),
    ).toEqual([])
    // `/work`: a one-line lead over a card grid of the roles.
    expect(
      chunkPage({
        id: 42,
        title: 'Work',
        _status: 'published',
        layout: [
          { blockType: 'lead', text: 'Where I have worked.' },
          { blockType: 'featureCardGrid', cards: [{ title: 'Northwind' }] },
        ],
      }),
    ).toEqual([])
  })

  it('embeds a Page at the token floor and not one just under it', () => {
    // `words(n)` of 'alpha' estimates to ceil((6n - 1) / 4) tokens.
    const atFloor = (count: number) =>
      chunkPage({
        id: 43,
        title: 'T',
        _status: 'published',
        layout: [{ blockType: 'lead', text: words(count) }],
      })
    expect(atFloor(40)).toHaveLength(1) // 60 tokens
    expect(atFloor(39)).toEqual([]) // 59 tokens
    expect(MIN_PAGE_TEXT_TOKENS).toBe(60)
  })

  it('reads text nested in a container → column, in reading order', () => {
    const [chunk] = chunkPage({
      id: 44,
      title: 'About',
      path: 'about',
      _status: 'published',
      layout: [
        {
          blockType: 'container',
          columns: [
            {
              blockType: 'column',
              content: [
                { blockType: 'heading', text: 'Who I am' },
                prose(words(70, 'first')),
              ],
            },
            {
              blockType: 'column',
              content: [{ blockType: 'image' }, prose(words(10, 'second'))],
            },
          ],
        },
      ],
    })
    expect(chunk.sourceUrl).toBe('/about')
    const body = chunk.content
    expect(body.indexOf('Who I am')).toBeLessThan(body.indexOf('first'))
    expect(body.indexOf('first')).toBeLessThan(body.indexOf('second'))
  })

  it("reads a content block's columns and an FAQ's questions with their answers", () => {
    const [chunk] = chunkPage({
      id: 45,
      title: 'Privacy',
      path: 'privacy',
      _status: 'published',
      layout: [
        {
          blockType: 'content',
          columns: [{ richText: lexical([words(40, 'policy')]) }],
        },
        {
          blockType: 'faqList',
          heading: 'Questions',
          items: [
            {
              question: 'Does Corvus store my conversation?',
              answer: lexical(['Only the current session.']),
            },
          ],
        },
      ],
    })
    expect(chunk.content).toContain('policy policy')
    expect(chunk.content).toContain(
      'Does Corvus store my conversation?\nonly the current session.',
    )
  })

  it('takes a paragraph placed twice for two breakpoints once', () => {
    const paragraph = words(70, 'twice')
    const chunks = chunkPage({
      id: 46,
      title: 'T',
      _status: 'published',
      layout: [
        { ...prose(paragraph), visibility: 'desktopOnly' },
        { ...prose(paragraph), visibility: 'mobileOnly' },
      ],
    })
    expect(chunks).toHaveLength(1)
    expect(chunks[0].content.split(words(70, 'twice')).length - 1).toBe(1)
  })

  it('splits a long Page into overlapping chunks the way a post is split', () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => words(120, `p${i}`))
    const page = chunkPage({
      id: 47,
      title: 'Long',
      _status: 'published',
      layout: [prose(...paragraphs)],
    })
    const post = chunkPost({
      id: 47,
      title: 'Long',
      _status: 'published',
      content: lexical(paragraphs),
    })
    expect(page.length).toBeGreaterThan(1)
    expect(page.map((c) => c.content)).toEqual(post.map((c) => c.content))
  })

  it('cites the root Page at /', () => {
    const [chunk] = chunkPage({
      id: 48,
      title: 'Home',
      slug: 'home',
      path: 'home',
      _status: 'published',
      layout: [prose(words(80))],
    })
    expect(chunk.sourceUrl).toBe('/')
  })
})

describe('isEmbeddable', () => {
  it('embeds only published posts', () => {
    expect(isEmbeddable('posts', { _status: 'published' })).toBe(true)
    expect(isEmbeddable('posts', { _status: 'draft' })).toBe(false)
    expect(isEmbeddable('posts', {})).toBe(false)
  })

  it('embeds only published Pages: a draft Page is never retrievable (#208)', () => {
    expect(isEmbeddable('pages', { _status: 'published' })).toBe(true)
    expect(isEmbeddable('pages', { _status: 'draft' })).toBe(false)
    expect(isEmbeddable('pages', {})).toBe(false)
  })

  it('always embeds the draft-free flat collections', () => {
    expect(isEmbeddable('work-history', {})).toBe(true)
    expect(isEmbeddable('uses', {})).toBe(true)
    expect(isEmbeddable('tech-stack', {})).toBe(true)
  })

  it('embeds only published projects: an unpublished one is never retrievable (#581)', () => {
    expect(isEmbeddable('projects', { _status: 'published' })).toBe(true)
    expect(isEmbeddable('projects', { _status: 'draft' })).toBe(false)
    expect(isEmbeddable('projects', {})).toBe(false)
  })

  it('embeds a future-dated published post — retrieval date-filters it in SQL', () => {
    // Deliberate: no hook fires when a clock passes a timestamp, so a
    // write-time skip would leave a scheduled post permanently missing after
    // its date arrived. `published_at <= now()` in the query is the fix.
    const future = new Date(Date.now() + 86_400_000).toISOString()
    expect(
      isEmbeddable('posts', { _status: 'published', publishedAt: future }),
    ).toBe(true)
  })
})

describe('CORVUS_EMBEDDED_COLLECTIONS', () => {
  it("is exactly D8(b)'s five collections plus the Pages #208 added", () => {
    expect([...CORVUS_EMBEDDED_COLLECTIONS]).toEqual([
      'posts',
      'pages',
      'projects',
      'uses',
      'tech-stack',
      'work-history',
    ])
  })

  it('excludes the taxonomy collections, which D8(b) still keeps out', () => {
    const slugs = CORVUS_EMBEDDED_COLLECTIONS as readonly string[]
    expect(slugs).not.toContain('categories')
    expect(slugs).not.toContain('tags')
  })
})

/**
 * The daily-driver summary chunk (#165).
 *
 * @remarks Everything here is pure, so it is the half of #165 that can be
 * pinned exactly. What it deliberately does NOT prove is that the summary
 * chunk retrieves for a stack-shaped question — that is cosine similarity
 * against real embeddings and needs a provider key, so it is Brandon's keyed
 * run and is written up in `docs/AI.md` §Corvus.
 */
describe('chunkTechStackSummary (#165)', () => {
  /** Fourteen daily drivers, the count the production tier carried on 2026-09-09. */
  const FOURTEEN = [
    'TypeScript',
    'Node.js',
    'React',
    'Next.js',
    'GraphQL',
    'Tailwind CSS',
    'Clerk',
    'Supabase',
    'Vercel',
    'AI SDK',
    'Payload',
    'Vitest',
    'Playwright',
    'Storybook',
  ]

  const rows = (
    names: string[],
    proficiency: string = DAILY_DRIVER_PROFICIENCY,
  ) => names.map((name, index) => ({ id: index + 1, name, proficiency }))

  it('emits exactly ONE chunk, comfortably under the chunker target', () => {
    // The arithmetic behind the whole design: five retrieval slots cannot
    // carry fourteen per-row chunks (~730 estimated tokens against a window
    // of ~255), and one passage can. Compact BY CONSTRUCTION — a single line
    // of names — so no splitting logic applies and none is written.
    const { chunks } = chunkTechStackSummary(rows(FOURTEEN))

    expect(chunks).toHaveLength(1)
    expect(estimateTokens(chunks[0].content)).toBe(82)
    expect(estimateTokens(chunks[0].content)).toBeLessThan(TARGET_CHUNK_TOKENS)
  })

  it('carries the whole daily tier as one line of names', () => {
    const { chunks, daily } = chunkTechStackSummary(rows(FOURTEEN))

    expect(daily).toEqual(FOURTEEN)
    const [firstLine] = chunks[0].content.split('\n')
    for (const name of FOURTEEN) expect(firstLine).toContain(name)
  })

  it('says it is the COMPLETE tier, which is the double-counting mitigation', () => {
    // With the summary and two or three per-row daily chunks in the same
    // window the model sees some names twice. Saying "these are all of them"
    // makes the duplicate read as detail rather than as a second, shorter list.
    const { chunks } = chunkTechStackSummary(rows(FOURTEEN))

    expect(chunks[0].content).toContain('the complete Daily driver tier')
    expect(chunks[0].content).toContain('all 14 of them, not a sample')
  })

  it('names the Proficient tier and NEVER Familiar or Exploring', () => {
    // `TECH_PROFICIENCY_RANKING_RULE` says "never headline a Familiar or
    // Exploring entry as something he uses". A summary carrying those two
    // would hand the model exactly that material, in the passage most likely
    // to be retrieved for a stack question — the one shape here that could
    // make Corvus worse.
    const { chunks } = chunkTechStackSummary([
      ...rows(FOURTEEN),
      ...rows(['Rust'], 'familiar'),
      ...rows(['Elixir'], 'exploring'),
      ...rows(['PostgreSQL'], 'proficient'),
    ])

    expect(chunks[0].content).toContain(TECH_PROFICIENCY_LABELS.proficient)
    expect(chunks[0].content).not.toContain(TECH_PROFICIENCY_LABELS.familiar)
    expect(chunks[0].content).not.toContain(TECH_PROFICIENCY_LABELS.exploring)
    // And no non-daily technology is NAMED, whatever its tier.
    for (const name of ['Rust', 'Elixir', 'PostgreSQL']) {
      expect(chunks[0].content).not.toContain(name)
    }
  })

  it('keeps the "other entries" sentence VERBATIM when nothing was skipped', () => {
    const { chunks, skipped } = chunkTechStackSummary(rows(FOURTEEN))

    expect(skipped).toEqual([])
    expect(chunks[0].content).toContain(
      `Other entries on that page are marked ${TECH_PROFICIENCY_LABELS.proficient} or lower, not ${TECH_PROFICIENCY_LABELS.daily}.`,
    )
  })

  it('DROPS that sentence and QUALIFIES the tier when a row was skipped', () => {
    // A skipped row is one whose tier the composer could not read, so "other
    // entries are marked Proficient or lower" is a confident claim about
    // exactly the rows nobody classified — and so is "the complete tier, all
    // N of them": the skipped row may be a daily driver with an unreadable
    // tier. The line of names is untouched; the passage stops vouching for
    // the page (CodeRabbit on #235, src/lib/ai/chunking.ts:730).
    const { chunks, skipped } = chunkTechStackSummary([
      ...rows(FOURTEEN),
      { id: 99, name: 'Deno', proficiency: 'occasionally' },
    ])

    expect(skipped).toHaveLength(1)
    expect(chunks[0].content).not.toContain('Other entries on that page')
    expect(chunks[0].content).not.toContain('the complete')
    expect(chunks[0].content).not.toContain('not a sample')
    expect(chunks[0].content).toContain(
      `Those are the ${FOURTEEN.length} entries Brandon Perfetti's /tech page currently marks ${TECH_PROFICIENCY_LABELS.daily}; the list may be incomplete.`,
    )
    const [firstLine] = chunks[0].content.split('\n')
    for (const name of FOURTEEN) expect(firstLine).toContain(name)
    expect(chunks[0].content.split('\n')).toHaveLength(2)
  })

  it('cites /tech, the same page the per-row chunks cite', () => {
    const { chunks } = chunkTechStackSummary(rows(['Next.js']))

    expect(chunks[0].sourceUrl).toBe('/tech')
    expect(chunks[0].collection).toBe(CORVUS_TECH_STACK_SUMMARY_COLLECTION)
    expect(chunks[0].docId).toBe(TECH_STACK_SUMMARY_DOC_ID)
    expect(chunks[0].chunkIndex).toBe(0)
    expect(chunks[0].visibility).toBe('public')
    expect(chunks[0].contentHash).toBe(hashChunkContent(chunks[0].content))
  })

  it('REPORTS a row with an empty or unknown proficiency instead of guessing', () => {
    // The wave-7 learning-10 trap: production data can be missing the field a
    // shipped feature depends on with no error anywhere. A technology Brandon
    // believes is daily whose stored value is `''` drops out of the line of
    // names, and without this report the short answer reads as a retrieval
    // problem rather than a data one.
    const { chunks, daily, skipped } = chunkTechStackSummary([
      { id: 1, name: 'Next.js', proficiency: 'daily' },
      { id: 2, name: 'React', proficiency: '' },
      { id: 3, name: 'Deno', proficiency: 'occasionally' },
      { id: 4, name: '', proficiency: 'daily' },
      { id: 5, proficiency: 'daily' },
      // A PROTOTYPE key. `proficiency in TECH_PROFICIENCY_LABELS` walks the
      // chain, so this row tested true against the label map and sailed past
      // the guard — neither named in the tier nor reported, which is the exact
      // silent swallow the `skipped` channel exists to prevent.
      // `Object.hasOwn` is the whole fix, and this row is what pins it.
      { id: 6, name: 'Bun', proficiency: 'toString' },
      { id: 7, name: 'Effect', proficiency: 'constructor' },
    ])

    expect(daily).toEqual(['Next.js'])
    expect(chunks[0].content).not.toContain('React')
    expect(chunks[0].content).not.toContain('Bun')
    expect(skipped).toEqual([
      { name: 'React', proficiency: '' },
      { name: 'Deno', proficiency: 'occasionally' },
      { name: '', proficiency: 'daily' },
      { name: '', proficiency: 'daily' },
      { name: 'Bun', proficiency: 'toString' },
      { name: 'Effect', proficiency: 'constructor' },
    ])
  })

  it('emits NO chunk when the daily tier is empty, so the row can be deleted', () => {
    // An empty tier is a data state the index must reflect, not a sentence to
    // embed. `syncTechStackSummaryEmbeddings` turns `[]` into a DELETE.
    expect(chunkTechStackSummary([]).chunks).toEqual([])
    expect(
      chunkTechStackSummary(rows(['PostgreSQL'], 'proficient')).chunks,
    ).toEqual([])
  })

  it('is stable: the same rows compose the same hash', () => {
    expect(chunkTechStackSummary(rows(FOURTEEN)).chunks[0].contentHash).toBe(
      chunkTechStackSummary(rows(FOURTEEN)).chunks[0].contentHash,
    )
  })

  /**
   * #167 routing proof, test 4 — "alongside", implemented rather than intended.
   *
   * @remarks The revised ACs require BOTH "names the daily-driver tier" and "a
   * narrow single-technology question still answers from that row". The
   * per-row chunk is the only passage carrying a technology's `Category`,
   * `URL` and `Notes`, and four retrieval preconditions in
   * `evals/scorers.test.ts` assert that a narrow proficiency question lands on
   * it. Deleting those would be a regression, not a trade-off — so composing
   * the summary must not move a single byte of them.
   */
  it('does not change any per-row chunk when the summary is composed', () => {
    const docs = [
      { id: 1, name: 'Next.js', category: 'framework', proficiency: 'daily' },
      {
        id: 2,
        name: 'PostgreSQL',
        category: 'data',
        proficiency: 'proficient',
        url: 'https://www.postgresql.org/',
        notes: 'Primary datastore.',
      },
    ]
    const before = docs.map((doc) => chunkFlatRecord('tech-stack', doc)[0])

    chunkTechStackSummary(docs)

    const after = docs.map((doc) => chunkFlatRecord('tech-stack', doc)[0])
    for (const [index, chunk] of after.entries()) {
      expect(chunk.content).toBe(before[index].content)
      expect(chunk.contentHash).toBe(before[index].contentHash)
      expect(chunk.collection).toBe('tech-stack')
    }
  })
})

describe('the summary pseudo-collection (#165)', () => {
  it('cites /tech from sourceUrlFor', () => {
    expect(sourceUrlFor(CORVUS_TECH_STACK_SUMMARY_COLLECTION)).toBe('/tech')
  })

  it('is NOT in the hook registry', () => {
    // `CORVUS_EMBEDDED_COLLECTIONS` is documented as the single source of
    // truth for which collections carry a refresh HOOK, and there is no
    // Payload document here to hang one on — the same reason `github-repos`
    // stays out of it. The `tech-stack` hook re-emits the summary; the
    // backfill repairs it.
    expect(CORVUS_EMBEDDED_COLLECTIONS).not.toContain(
      CORVUS_TECH_STACK_SUMMARY_COLLECTION,
    )
  })
})
