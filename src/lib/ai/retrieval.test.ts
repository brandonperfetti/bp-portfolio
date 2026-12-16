import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Retrieval: the SQL the visibility filter lives in, the similarity floor that
 * turns a miss into `[]`, and the never-rejects contract that makes the whole
 * feature dark-safe.
 *
 * The provider and the database are both stubbed; nothing here spends a token
 * or opens a connection.
 */
const embedQueryMock = vi.fn()

vi.mock('@/lib/ai/embeddings', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/embeddings')>(
    '@/lib/ai/embeddings',
  )
  return {
    ...actual,
    embedQuery: (...args: unknown[]) => embedQueryMock(...args),
  }
})

const executeMock = vi.fn()
/** Each transaction's first statement: the keyword query's `set_config`. */
const statementTimeoutMock = vi.fn()
vi.mock('payload', () => ({
  getPayload: vi.fn(async () => ({
    db: {
      drizzle: {
        execute: (...args: unknown[]) => executeMock(...args),
        // The keyword query runs in its own transaction after a statement
        // that sets its timeout (#618 review); the query itself still reaches
        // `executeMock`, as the vector query does.
        transaction: async <T>(
          work: (tx: {
            execute: (query: unknown) => Promise<unknown>
          }) => Promise<T>,
        ) => {
          let first = true
          return work({
            execute: async (query: unknown) => {
              if (!first) return executeMock(query)
              first = false
              statementTimeoutMock(query)
              return { rows: [] }
            },
          })
        },
      },
    },
  })),
}))

import { ABOUT_CORVUS_COLLECTION } from '@/lib/ai/aboutCorvus'
import {
  CORVUS_TECH_STACK_SUMMARY_COLLECTION,
  chunkTechStackSummary,
} from '@/lib/ai/chunking'
import {
  SUBJECT_DISAMBIGUATION_RULE,
  buildGroundedSystem,
} from '@/lib/ai/groundedSystem'
import type { CorvusSnippet } from '@/lib/ai/retrieval'
import { RECORDED_CAREER_WINDOWS } from '@/lib/ai/retrieval.careerWindows.test-data'
import {
  CAREER_INTENT_BOOST,
  CORVUS_SIMILARITY_FLOOR,
  isCareerIntentQuestion,
  isCareerSource,
  isSiteSubjectQuestion,
  markSiteSubject,
  DEFAULT_RETRIEVAL_TOP_K,
  RETRIEVAL_OVERFETCH_FACTOR,
  RETRIEVAL_QUERY_TIMEOUT_MS,
  BM25_B,
  BM25_K1,
  MAX_KEYWORD_TERMS,
  applyHybridFloor,
  applySimilarityFloor,
  buildKeywordQuery,
  buildRetrievalQuery,
  describeQueryError,
  isHybridDisabled,
  extractContextQuery,
  extractRetrievalQuery,
  fillFromContext,
  getRetrievalTopK,
  isRetrievalDisabled,
  retrieveCorvusContext,
  searchWithFollowUp,
  toRows,
  withTimeout,
} from '@/lib/ai/retrieval'

/**
 * Render a drizzle SQL fragment to `{ text, params }`.
 *
 * @remarks Drizzle stores literal segments as `StringChunk` (whose `value` is
 * a string array) and embedded values as the raw values themselves, converted
 * to bound parameters by the dialect at execution time. Walking the chunks is
 * how this test asserts the exact predicate text AND that every value is
 * BOUND rather than interpolated — the property that matters for a query whose
 * inputs include a user-controlled embedding.
 */
const renderSql = (fragment: unknown) => {
  const chunks = (fragment as { queryChunks: unknown[] }).queryChunks
  const params: unknown[] = []
  let text = ''
  for (const chunk of chunks) {
    const value = (chunk as { value?: unknown } | null)?.value
    if (Array.isArray(value)) {
      text += (value as string[]).join('')
    } else {
      params.push(chunk)
      text += `$${params.length}`
    }
  }
  return { text: text.replace(/\s+/g, ' ').trim(), params }
}

/** Is this fragment the keyword half of hybrid retrieval? */
const isKeywordQuery = (fragment: unknown) =>
  renderSql(fragment).text.includes('"keyword_score"')

/** The vector queries executed so far, in order. */
const vectorCalls = () =>
  executeMock.mock.calls.filter(([fragment]) => !isKeywordQuery(fragment))

/** The keyword queries executed so far, in order. */
const keywordCalls = () =>
  executeMock.mock.calls.filter(([fragment]) => isKeywordQuery(fragment))

/** Every value bound to a `::boolean` placeholder: the gating inputs. */
const boundAuthFlags = (fragment: unknown): unknown[] => {
  const { text, params } = renderSql(fragment)
  return [...text.matchAll(/\$(\d+)::boolean/g)].map(
    (match) => params[Number(match[1]) - 1],
  )
}

const row = (over: Record<string, unknown> = {}) => ({
  collection: 'posts',
  title: 'T',
  content: 'body',
  source_url: '/articles/t',
  score: 0.9,
  ...over,
})

beforeEach(() => {
  // A filled `.env.local` (or a shell export) reaches the unit tier, so every
  // test starts with the two retrieval settings unset and stubs what it needs
  // (#298); `afterEach` restores them.
  vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', undefined)
  vi.stubEnv('CORVUS_RETRIEVAL_TOP_K', undefined)
  vi.stubEnv('CORVUS_DISABLE_HYBRID', undefined)
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

describe('buildRetrievalQuery — the gating filter', () => {
  it('binds every value as a parameter and never interpolates the vector', () => {
    const { text, params } = renderSql(
      buildRetrievalQuery('[0.1,0.2]', false, 20),
    )

    expect(text).not.toContain('0.1,0.2')
    expect(params).toEqual(['[0.1,0.2]', false, '[0.1,0.2]', 20])
  })

  it('carries the visibility disjunction verbatim', () => {
    const { text } = renderSql(buildRetrievalQuery('[1]', false, 20))
    expect(text).toContain(`::boolean OR "visibility" = 'public'`)
  })

  it('excludes scheduled-future rows but keeps NULL published_at', () => {
    const { text } = renderSql(buildRetrievalQuery('[1]', false, 20))
    expect(text).toContain(`"published_at" IS NULL OR "published_at" <= now()`)
  })

  it('uses the cosine operator the HNSW index was built with', () => {
    const { text } = renderSql(buildRetrievalQuery('[1]', false, 20))
    // `<=>` is vector_cosine_ops; `<->`/`<#>` would silently stop using the
    // index the migration created.
    expect(text).toContain('"embedding" <=>')
    expect(text).not.toContain('<->')
    expect(text).not.toContain('<#>')
    expect(text).toContain(`1 - ("embedding" <=> $1::vector) AS "score"`)
  })

  it('reads from corvus_embeddings and orders by distance ascending', () => {
    const { text } = renderSql(buildRetrievalQuery('[1]', false, 20))
    expect(text).toContain('FROM "corvus_embeddings"')
    expect(text).toContain('ORDER BY "embedding" <=> $3::vector')
    expect(text).toContain('LIMIT $4')
  })

  describe('boolean truth table for the visibility predicate', () => {
    // The disjunction is the whole gate. Anonymous MUST bind false (which
    // collapses it to `visibility = 'public'`); signed-in binds true (which
    // short-circuits it). A regression either way is a gated-content bypass.
    it.each([
      { isAuthenticated: false, bound: false },
      { isAuthenticated: true, bound: true },
    ])(
      'isAuthenticated=$isAuthenticated binds $bound',
      ({ isAuthenticated, bound }) => {
        const { params } = renderSql(
          buildRetrievalQuery('[1]', isAuthenticated, 20),
        )
        expect(params[1]).toBe(bound)
      },
    )

    it('never binds a truthy non-boolean for an anonymous turn', () => {
      const { params } = renderSql(buildRetrievalQuery('[1]', false, 20))
      expect(params[1]).not.toBeTruthy()
      expect(typeof params[1]).toBe('boolean')
    })
  })
})

describe('applySimilarityFloor', () => {
  it('drops everything below the floor — a total miss yields []', () => {
    const rows = [row({ score: 0.2 }), row({ score: 0.1 }), row({ score: 0 })]
    expect(applySimilarityFloor(rows, 5)).toEqual([])
  })

  it('keeps rows at or above the floor', () => {
    const rows = [
      row({ score: CORVUS_SIMILARITY_FLOOR }),
      row({ score: CORVUS_SIMILARITY_FLOOR - 0.0001 }),
    ]
    expect(applySimilarityFloor(rows, 5)).toHaveLength(1)
  })

  it('truncates the over-fetched set to topK, best first', () => {
    const rows = [
      row({ score: 0.5, content: 'c' }),
      row({ score: 0.9, content: 'a' }),
      row({ score: 0.7, content: 'b' }),
    ]
    const result = applySimilarityFloor(rows, 2)
    expect(result.map((s) => s.content)).toEqual(['a', 'b'])
  })

  it('maps snake_case source_url onto camelCase sourceUrl', () => {
    const [snippet] = applySimilarityFloor([row()], 5)
    expect(snippet.sourceUrl).toBe('/articles/t')
  })

  it('tolerates a null title and a null source_url', () => {
    const [snippet] = applySimilarityFloor(
      [row({ title: null, source_url: null })],
      5,
    )
    expect(snippet.title).toBeNull()
    expect(snippet.sourceUrl).toBeNull()
  })

  it('discards rows with empty content or a non-numeric score', () => {
    const rows = [row({ content: '' }), row({ score: 'NaN' })]
    expect(applySimilarityFloor(rows, 5)).toEqual([])
  })

  it('accepts an explicit floor override', () => {
    expect(applySimilarityFloor([row({ score: 0.2 })], 5, 0.1)).toHaveLength(1)
  })
})

describe('toRows', () => {
  it('unwraps a node-postgres QueryResult', () => {
    expect(toRows({ rows: [{ a: 1 }] })).toEqual([{ a: 1 }])
  })

  it('accepts a bare array', () => {
    expect(toRows([{ a: 1 }])).toEqual([{ a: 1 }])
  })

  it('returns [] for an unrecognized shape rather than throwing', () => {
    expect(toRows(null)).toEqual([])
    expect(toRows({ rowCount: 0 })).toEqual([])
  })
})

describe('configuration', () => {
  it('defaults topK to 5', () => {
    expect(getRetrievalTopK()).toBe(DEFAULT_RETRIEVAL_TOP_K)
  })

  it('reads CORVUS_RETRIEVAL_TOP_K', () => {
    vi.stubEnv('CORVUS_RETRIEVAL_TOP_K', '3')
    expect(getRetrievalTopK()).toBe(3)
  })

  it('ignores a nonsense or non-positive topK', () => {
    vi.stubEnv('CORVUS_RETRIEVAL_TOP_K', 'lots')
    expect(getRetrievalTopK()).toBe(5)
    vi.stubEnv('CORVUS_RETRIEVAL_TOP_K', '-2')
    expect(getRetrievalTopK()).toBe(5)
  })

  it('is off ONLY for the exact string "true"', () => {
    expect(isRetrievalDisabled()).toBe(false)
    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', '')
    expect(isRetrievalDisabled()).toBe(false)
    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', 'false')
    expect(isRetrievalDisabled()).toBe(false)
    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', '1')
    expect(isRetrievalDisabled()).toBe(false)
    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', 'true')
    expect(isRetrievalDisabled()).toBe(true)
  })
})

describe('withTimeout', () => {
  it('passes a value through when the work settles in time', async () => {
    await expect(
      withTimeout(Promise.resolve('ok'), 1_000, 'late'),
    ).resolves.toBe('ok')
  })

  it('passes the original rejection through, not the timeout message', async () => {
    await expect(
      withTimeout(Promise.reject(new Error('real failure')), 1_000, 'late'),
    ).rejects.toThrow('real failure')
  })

  it('rejects with the given message once the bound elapses', async () => {
    vi.useFakeTimers()
    try {
      // Attach the rejection handler BEFORE advancing the clock: the timer
      // fires inside `advanceTimersByTimeAsync`, and a promise that rejects
      // with nothing listening yet is reported as an unhandled rejection.
      const assertion = expect(
        withTimeout(new Promise(() => {}), 500, 'too slow'),
      ).rejects.toThrow('too slow')
      await vi.advanceTimersByTimeAsync(501)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears its timer on the success path so the event loop can drain', async () => {
    vi.useFakeTimers()
    try {
      const clear = vi.spyOn(globalThis, 'clearTimeout')
      await withTimeout(Promise.resolve('ok'), 1_000, 'late')
      expect(clear).toHaveBeenCalled()
      clear.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('extractRetrievalQuery', () => {
  const user = (text: string) => ({
    role: 'user',
    parts: [{ type: 'text', text }],
  })

  it('takes the LATEST user turn, not the whole conversation', () => {
    expect(
      extractRetrievalQuery([
        user('first question'),
        { role: 'assistant', parts: [{ type: 'text', text: 'an answer' }] },
        user('second question'),
      ]),
    ).toBe('second question')
  })

  it('joins multiple text parts of one turn', () => {
    expect(
      extractRetrievalQuery([
        {
          role: 'user',
          parts: [
            { type: 'text', text: 'where has' },
            { type: 'text', text: 'brandon worked' },
          ],
        },
      ]),
    ).toBe('where has brandon worked')
  })

  it('skips non-text parts', () => {
    expect(
      extractRetrievalQuery([
        {
          role: 'user',
          parts: [
            { type: 'file', url: 'x' },
            { type: 'text', text: 'hello' },
          ],
        },
      ]),
    ).toBe('hello')
  })

  it('falls back to an earlier user turn when the latest has no text', () => {
    expect(
      extractRetrievalQuery([user('earlier'), { role: 'user', parts: [] }]),
    ).toBe('earlier')
  })

  it('returns empty for no user turns at all', () => {
    expect(extractRetrievalQuery([])).toBe('')
    expect(extractRetrievalQuery([{ role: 'assistant', parts: [] }])).toBe('')
  })

  it('never throws on malformed input', () => {
    expect(extractRetrievalQuery([null, undefined, 42, { role: 'user' }])).toBe(
      '',
    )
  })
})

describe('retrieveCorvusContext — never rejects', () => {
  it('returns snippets on the happy path', async () => {
    embedQueryMock.mockResolvedValue([0.1, 0.2])
    executeMock.mockResolvedValue({ rows: [row({ score: 0.9 })] })

    const result = await retrieveCorvusContext({
      query: 'work history',
      isAuthenticated: false,
    })

    expect(result).toHaveLength(1)
    expect(result[0].content).toBe('body')
  })

  it('over-fetches topK × 4 so the similarity floor is meaningful', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    await retrieveCorvusContext({
      query: 'q',
      isAuthenticated: false,
      topK: 5,
    })

    const { params } = renderSql(executeMock.mock.calls[0][0])
    expect(params[3]).toBe(5 * RETRIEVAL_OVERFETCH_FACTOR)
  })

  it('short-circuits on the kill switch BEFORE embedding or querying', async () => {
    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', 'true')

    expect(
      await retrieveCorvusContext({ query: 'q', isAuthenticated: true }),
    ).toEqual([])
    expect(embedQueryMock).not.toHaveBeenCalled()
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('short-circuits on an empty query without calling the provider', async () => {
    expect(
      await retrieveCorvusContext({ query: '   ', isAuthenticated: false }),
    ).toEqual([])
    expect(embedQueryMock).not.toHaveBeenCalled()
  })

  it('returns [] when the provider throws', async () => {
    embedQueryMock.mockRejectedValue(new Error('provider down'))
    await expect(
      retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
    ).resolves.toEqual([])
  })

  it('returns [] when the database throws', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockRejectedValue(new Error('relation does not exist'))
    await expect(
      retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
    ).resolves.toEqual([])
  })

  /**
   * Retrieval is awaited BEFORE `streamText`, so an unbounded vector query
   * does not just make retrieval slow — it holds time-to-first-token for the
   * whole answer up to the route's `maxDuration = 60`. The embedding call was
   * already bounded; this pins the other half, and pins that hitting the
   * bound degrades to an ungrounded answer rather than failing the turn.
   */
  it('gives up on a HANGING query and degrades to ungrounded', async () => {
    vi.useFakeTimers()
    try {
      embedQueryMock.mockResolvedValue([0.1])
      // Never settles: exactly the case an abort signal cannot reach, because
      // drizzle's `execute` takes none.
      executeMock.mockReturnValue(new Promise(() => {}))

      const assertion = expect(
        retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
      ).resolves.toEqual([])
      await vi.advanceTimersByTimeAsync(RETRIEVAL_QUERY_TIMEOUT_MS + 1)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('does NOT time out a query that answers inside the bound', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [row({ score: 0.9 })] })

    await expect(
      retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
    ).resolves.toHaveLength(1)
  })

  it('returns [] for an EMPTY table', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })
    await expect(
      retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
    ).resolves.toEqual([])
  })

  it('returns [] when every row is below the floor — the query MISSED', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({
      rows: [row({ score: 0.05 }), row({ score: 0.02 })],
    })
    await expect(
      retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
    ).resolves.toEqual([])
  })

  it('bounds the embedding call with an abort signal', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    await retrieveCorvusContext({ query: 'q', isAuthenticated: false })

    const options = embedQueryMock.mock.calls[0][1] as {
      abortSignal: AbortSignal
    }
    expect(options.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('passes the viewer auth state straight into the bound parameter', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    await retrieveCorvusContext({ query: 'q', isAuthenticated: true })
    expect(renderSql(executeMock.mock.calls[0][0]).params[1]).toBe(true)

    executeMock.mockClear()
    await retrieveCorvusContext({ query: 'q', isAuthenticated: false })
    expect(renderSql(executeMock.mock.calls[0][0]).params[1]).toBe(false)
  })
})

/**
 * The about-Corvus passage, offered rather than retrieved (#167).
 *
 * @remarks It is a pure decision about the QUESTION, not about an embedding
 * neighbourhood — which is exactly why it is testable here, with no provider
 * key and no Postgres, and why the daily-driver retrieval boost #165 floated
 * is not.
 */
describe('retrieveCorvusContext — the about-Corvus passage (#167)', () => {
  it('leads the context on a question addressed to Corvus', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [row({ score: 0.9 })] })

    const result = await retrieveCorvusContext({
      query: 'What tech do you use?',
      isAuthenticated: false,
    })

    expect(result[0].collection).toBe(ABOUT_CORVUS_COLLECTION)
    expect(result).toHaveLength(2)
  })

  it('answers even when the provider is down', async () => {
    // The one subject where an ungrounded turn has no excuse: the answer was
    // never in the database, so a provider outage is no reason to lose it.
    embedQueryMock.mockRejectedValue(new Error('provider down'))

    const result = await retrieveCorvusContext({
      query: 'What are you built with?',
      isAuthenticated: false,
    })

    expect(result).toHaveLength(1)
    expect(result[0].collection).toBe(ABOUT_CORVUS_COLLECTION)
  })

  it('answers even when the database is down', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockRejectedValue(new Error('relation does not exist'))

    const result = await retrieveCorvusContext({
      query: 'What model do you run on?',
      isAuthenticated: false,
    })

    expect(result[0].collection).toBe(ABOUT_CORVUS_COLLECTION)
  })

  it('answers even when the vector query returns nothing at all', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    const result = await retrieveCorvusContext({
      query: 'What are you made with?',
      isAuthenticated: false,
    })

    expect(result).toHaveLength(1)
  })

  it('stays out of a question about Brandon or the site', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [row({ score: 0.9 })] })

    const brandon = await retrieveCorvusContext({
      query: 'What technologies does Brandon use?',
      isAuthenticated: false,
    })
    const site = await retrieveCorvusContext({
      query: 'What does this site run on?',
      isAuthenticated: false,
    })

    expect(brandon.map((s) => s.collection)).not.toContain(
      ABOUT_CORVUS_COLLECTION,
    )
    expect(site.map((s) => s.collection)).not.toContain(ABOUT_CORVUS_COLLECTION)
  })

  it('respects the kill switch — a one-flag revert stays one flag', async () => {
    // `CORVUS_DISABLE_RETRIEVAL` is documented as a true revert to the pre-#82
    // chat path. A flag that left one passage behind would not be that.
    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', 'true')

    expect(
      await retrieveCorvusContext({
        query: 'What tech do you use?',
        isAuthenticated: false,
      }),
    ).toEqual([])
  })

  it('still returns [] for an empty query', async () => {
    expect(
      await retrieveCorvusContext({ query: '   ', isAuthenticated: false }),
    ).toEqual([])
  })

  it('leaves the ungrounded contract intact for everything else', async () => {
    // The #82 invariant this sits directly upstream of: a turn that retrieves
    // nothing and is not about Corvus still hands `buildGroundedSystem` an
    // empty array.
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    expect(
      await retrieveCorvusContext({
        query: 'Where has Brandon worked?',
        isAuthenticated: false,
      }),
    ).toEqual([])
  })
})

/**
 * Classifying the "this site" subject from the QUESTION (#167 addendum).
 *
 * @remarks Gating the prompt rule on retrieved passages alone left the
 * ticket's own failing case uncovered — "what tech was this site built on?"
 * with no repository in the top-k. This classifier is the second trigger, and
 * it is pure, so the case that has no repository is testable without one.
 */
describe('isSiteSubjectQuestion (#167 addendum)', () => {
  it.each([
    'What tech was this site built on?',
    'What does this site run on?',
    'What is this site built with?',
    'What powers this site?',
    'What is under the hood on this site?',
    'What is this website made with?',
    'What stack is brandonperfetti.com built on?',
  ])('classifies %s as the site subject', (query) => {
    expect(isSiteSubjectQuestion(query)).toBe(true)
  })

  it.each([
    ['What technologies does Brandon use?', "#147's mirror case"],
    ['What tech do you use?', 'addressed to Corvus'],
    ['What was TopTimelines built with?', 'a project, not this site'],
    ['What is this site about?', 'a referent with no stack phrase'],
    ['Where has Brandon worked?', 'unrelated'],
    ['', 'empty'],
  ])('does not claim %s (%s)', (query) => {
    expect(isSiteSubjectQuestion(query)).toBe(false)
  })

  it('requires BOTH a site referent and a stack phrase', () => {
    // Either half alone is a different question, and marking it would put a
    // three-way subject rule in front of a turn that has no subject to pick.
    expect(isSiteSubjectQuestion('what is the stack')).toBe(false)
    expect(isSiteSubjectQuestion('tell me about this site')).toBe(false)
  })

  it('handles a missing query without throwing', () => {
    expect(isSiteSubjectQuestion(null)).toBe(false)
    expect(isSiteSubjectQuestion(undefined)).toBe(false)
  })
})

describe('markSiteSubject (#167 addendum)', () => {
  const s = (over: Partial<CorvusSnippet> = {}): CorvusSnippet => ({
    collection: 'projects',
    title: 'Portfolio',
    content: 'body',
    sourceUrl: '/projects',
    score: 0.5,
    ...over,
  })

  it('stamps the passages for a site-stack question', () => {
    const marked = markSiteSubject('What tech was this site built on?', [s()])
    expect(marked[0].questionSubject).toBe('site')
  })

  it('leaves other questions unmarked', () => {
    expect(
      markSiteSubject('What technologies does Brandon use?', [s()])[0]
        .questionSubject,
    ).toBeUndefined()
  })

  it('copies rather than mutating what it was handed', () => {
    const snippets = [s()]
    markSiteSubject('What powers this site?', snippets)
    expect(snippets[0].questionSubject).toBeUndefined()
  })

  it('keeps the empty contract', () => {
    expect(markSiteSubject('What powers this site?', [])).toEqual([])
  })
})

describe('retrieveCorvusContext — marking the site subject (#167 addendum)', () => {
  it('marks the passages a site-stack question came back with', async () => {
    // The measured gap: the passages here are a project entry and a tech-stack
    // row, exactly the wrong two sources, and no repository at all.
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({
      rows: [row({ score: 0.5, collection: 'projects' })],
    })

    const result = await retrieveCorvusContext({
      query: 'What tech was this site built on?',
      isAuthenticated: false,
    })

    expect(result[0].questionSubject).toBe('site')
  })

  it('does not mark an unrelated question with the same passages', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({
      rows: [row({ score: 0.5, collection: 'projects' })],
    })

    const result = await retrieveCorvusContext({
      query: 'What projects has Brandon shipped?',
      isAuthenticated: false,
    })

    expect(result[0].questionSubject).toBeUndefined()
  })
})

/**
 * The #167 routing proof for #165's summary chunk.
 *
 * @remarks Pure functions, no key, no database — the cheap half of #165, and
 * it lands in the same commit as the chunk. What these CANNOT prove is that
 * the summary chunk actually retrieves for a stack-shaped question: that is
 * cosine similarity against real embeddings, and it is Brandon's keyed run.
 *
 * The risk they DO cover is the one the design calls larger than
 * double-counting: the summary will be the densest stack-shaped passage in the
 * corpus, so it competes for the five top-k slots on every stack-shaped
 * question — including "what does this site run on?", where #167 requires the
 * `bp-portfolio` REPOSITORY passage to win.
 */
describe('the daily-driver summary and #167 routing (#165)', () => {
  const summarySnippet = (
    over: Partial<CorvusSnippet> = {},
  ): CorvusSnippet => ({
    collection: CORVUS_TECH_STACK_SUMMARY_COLLECTION,
    title: 'Daily drivers',
    content: chunkTechStackSummary([
      { id: 1, name: 'Next.js', proficiency: 'daily' },
      { id: 2, name: 'React', proficiency: 'daily' },
      { id: 3, name: 'TypeScript', proficiency: 'daily' },
    ]).chunks[0].content,
    sourceUrl: '/tech',
    score: 0.9,
    ...over,
  })

  it('1. a site question STILL routes away, summary passage and all', () => {
    // The assertion is that a passage from the new pseudo-collection is not
    // accidentally exempt from the stamp. Nothing in `markSiteSubject` reads
    // `collection` today, and this test is what keeps it that way.
    const marked = markSiteSubject('What does this site run on?', [
      summarySnippet(),
    ])

    expect(marked[0].questionSubject).toBe('site')
  })

  it('2. the Brandon question still is NOT stamped', () => {
    // The #147 mirror case `isSiteSubjectQuestion`'s docblock names: a stack
    // phrase with no site referent must keep answering from `/tech`.
    expect(
      markSiteSubject('What tech does Brandon use?', [summarySnippet()])[0]
        .questionSubject,
    ).toBeUndefined()
    expect(isSiteSubjectQuestion('What tech does Brandon use?')).toBe(false)
  })

  it('3. the subject rule still fires with ONLY the summary in the window', () => {
    // The regression the design is most worried about: a stack-shaped SITE
    // question that retrieves the summary instead of the repository passage.
    // The rule's second trigger is the question-shape stamp, not a repository
    // passage, so a window holding only the summary must still carry it.
    const system = buildGroundedSystem([
      summarySnippet({ questionSubject: 'site' }),
    ])

    expect(system).toContain(SUBJECT_DISAMBIGUATION_RULE)
  })

  it('an unstamped summary alone does NOT drag the rule in', () => {
    // The other half of trigger 3: gating exists for blast radius, so a
    // Brandon-subject turn whose window holds the summary gets the prompt it
    // got before this ticket.
    expect(buildGroundedSystem([summarySnippet()])).not.toContain(
      SUBJECT_DISAMBIGUATION_RULE,
    )
  })
})

describe('the career-intent nudge (#236)', () => {
  /**
   * The five phrasings #236's production measurement asked on 2026-12-02,
   * plus the near neighbours a reader asks the same way. Three of the five
   * cited `/about` and the GitHub profile instead of `/work`.
   */
  const CAREER_QUESTIONS = [
    "Show me Brandon's résumé.",
    'Can I see his resume?',
    'Brandon résumé',
    "Tell me about Brandon's work history and the companies he's worked at.",
    'What kind of engineering work has Brandon done recently?',
    "Where does Brandon currently work and what's his role?",
    'What has Brandon done in his career?',
    'What roles has Brandon held?',
    'What companies has Brandon worked for?',
    "What is Brandon's professional background?",
    'What jobs has Brandon had?',
    'What does Brandon do for work?',
    'What experience does Brandon have?',
    'Where has Brandon worked?',
    'Where did he work before Northwind?',
  ]

  /**
   * Questions that say "work" or sit next to the career shape but are not
   * about his employment. Each one has its own right source: `/how-i-work`,
   * `/tech`, a repository, `/privacy`, `/projects`.
   */
  const NOT_CAREER_QUESTIONS = [
    'How does Brandon work?',
    'How does Brandon use AI in his engineering work?',
    'What work has Brandon done with Next.js?',
    "Tell me about Brandon's work on this site.",
    'What tech does Brandon use?',
    'What does this site run on?',
    'Has Brandon built anything with Next.js?',
    'What projects has Brandon built?',
    'Does it store my conversation?',
    'What did Brandon do at Northwind?',
    'What is his experience with Next.js?',
    'Where does Brandon work from?',
    'Where did Brandon work on Next.js?',
  ]

  it.each(CAREER_QUESTIONS)('reads %j as a career question', (q) => {
    expect(isCareerIntentQuestion(q)).toBe(true)
  })

  it.each(NOT_CAREER_QUESTIONS)('does not read %j as one', (q) => {
    expect(isCareerIntentQuestion(q)).toBe(false)
  })

  it('tolerates a non-string query', () => {
    expect(isCareerIntentQuestion(undefined)).toBe(false)
    expect(isCareerIntentQuestion(null)).toBe(false)
  })

  it('counts the work-history rows and the /work role Pages as career sources, nothing else', () => {
    const snippet = (collection: string, sourceUrl: string | null) =>
      ({ collection, sourceUrl }) as Pick<
        CorvusSnippet,
        'collection' | 'sourceUrl'
      >
    expect(isCareerSource(snippet('work-history', '/work/northwind'))).toBe(
      true,
    )
    // A row seeded before its role slug existed is cited at `/`.
    expect(isCareerSource(snippet('work-history', '/'))).toBe(true)
    expect(isCareerSource(snippet('pages', '/work/northwind'))).toBe(true)
    expect(isCareerSource(snippet('pages', '/work'))).toBe(true)
    expect(isCareerSource(snippet('pages', '/about'))).toBe(false)
    expect(isCareerSource(snippet('pages', '/workshop'))).toBe(false)
    expect(isCareerSource(snippet('pages', null))).toBe(false)
    expect(isCareerSource(snippet('posts', '/work/northwind'))).toBe(false)
    expect(
      isCareerSource(
        snippet(
          'github-repos',
          'https://github.com/brandonperfetti/brandonperfetti',
        ),
      ),
    ).toBe(false)
  })

  /**
   * The window production served "What roles has Brandon held?" on
   * 2026-12-02, reduced: GitHub profile README chunks and `/about` above the
   * work-history row and its role Page [measured, text-embedding-3-small over
   * production's public corpus, 2026-12-02].
   */
  const rolesWindow = () => [
    row({
      collection: 'github-repos',
      content: 'profile 1',
      source_url: 'https://github.com/brandonperfetti/brandonperfetti',
      score: 0.433,
    }),
    row({
      collection: 'github-repos',
      content: 'profile 2',
      source_url: 'https://github.com/brandonperfetti/brandonperfetti',
      score: 0.426,
    }),
    row({
      collection: 'github-repos',
      content: 'profile 3',
      source_url: 'https://github.com/brandonperfetti/brandonperfetti',
      score: 0.41,
    }),
    row({
      collection: 'pages',
      content: 'about',
      source_url: '/about',
      score: 0.406,
    }),
    row({
      collection: 'work-history',
      content: 'wr row',
      source_url: '/work/wr-studios',
      score: 0.402,
    }),
    row({
      collection: 'pages',
      content: 'wr page',
      source_url: '/work/wr-studios',
      score: 0.393,
    }),
    row({
      collection: 'work-history',
      content: 'northwind row',
      source_url: '/work/northwind',
      score: 0.368,
    }),
  ]

  it('lifts the work-history row and role Page over the profile and /about on a career question', () => {
    const top = applySimilarityFloor(
      rolesWindow(),
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What roles has Brandon held?',
    )
    expect(top.map((s) => s.content)).toEqual([
      'wr row',
      'wr page',
      'northwind row',
      'profile 1',
      'profile 2',
    ])
  })

  it('leaves /about in the window when there is room for it', () => {
    const top = applySimilarityFloor(
      rolesWindow().filter((r) => r.collection !== 'github-repos'),
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What roles has Brandon held?',
    )
    expect(top.map((s) => s.sourceUrl)).toContain('/about')
    expect(top[0].sourceUrl).toMatch(/^\/work\//)
  })

  it('changes nothing for a question that is not about his career', () => {
    const query = 'How does Brandon work?'
    expect(
      applySimilarityFloor(rolesWindow(), 5, CORVUS_SIMILARITY_FLOOR, query),
    ).toEqual(applySimilarityFloor(rolesWindow(), 5))
  })

  it('changes nothing when no query is given', () => {
    expect(
      applySimilarityFloor(rolesWindow(), 5).map((s) => s.content),
    ).toEqual(['profile 1', 'profile 2', 'profile 3', 'about', 'wr row'])
  })

  it('never lifts a career row that is under the floor', () => {
    // The floor is what makes "the corpus does not answer this" a real path.
    // The nudge orders passages that already count as grounding; it never
    // turns a miss into grounding.
    const below = row({
      collection: 'work-history',
      content: 'below',
      source_url: '/work/freelance',
      score: CORVUS_SIMILARITY_FLOOR - CAREER_INTENT_BOOST / 2,
    })
    const top = applySimilarityFloor(
      [below],
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What roles has Brandon held?',
    )
    expect(top).toEqual([])
  })

  it('reports the raw similarity, not the nudged one', () => {
    const [first] = applySimilarityFloor(
      rolesWindow(),
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What roles has Brandon held?',
    )
    expect(first.score).toBe(0.402)
  })

  it('is a nudge, not an override: a far stronger passage still wins', () => {
    const strong = row({
      collection: 'tech-stack',
      content: 'strong',
      source_url: '/tech',
      score: 0.402 + CAREER_INTENT_BOOST + 0.01,
    })
    const top = applySimilarityFloor(
      [strong, ...rolesWindow()],
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What roles has Brandon held?',
    )
    expect(top[0].content).toBe('strong')
  })

  it('retrieveCorvusContext applies it to the rows Postgres returns', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: rolesWindow() })

    const result = await retrieveCorvusContext({
      query: 'What roles has Brandon held?',
      isAuthenticated: true,
    })

    expect(result[0].sourceUrl).toBe('/work/wr-studios')
    expect(result.slice(0, 3).every((s) => isCareerSource(s))).toBe(true)
  })
})

describe('the career-intent nudge on the windows production had (#236)', () => {
  /** A recorded window as the raw rows Postgres hands `applySimilarityFloor`. */
  const recorded = (query: string) =>
    RECORDED_CAREER_WINDOWS[query].map(([collection, sourceUrl, score], i) =>
      row({ collection, source_url: sourceUrl, score, content: `row ${i}` }),
    )

  /** #236's five production phrasings (2026-12-02). */
  const FIVE = [
    "Tell me about Brandon's work history and the companies he's worked at.",
    'What kind of engineering work has Brandon done recently?',
    "Where does Brandon currently work and what's his role?",
    'What has Brandon done in his career?',
    'What roles has Brandon held?',
  ]

  it('recorded every phrasing it tests', () => {
    for (const query of FIVE)
      expect(RECORDED_CAREER_WINDOWS[query]).toHaveLength(20)
  })

  it.each(FIVE)('puts a /work passage first for %j', (query) => {
    const top = applySimilarityFloor(
      recorded(query),
      DEFAULT_RETRIEVAL_TOP_K,
      CORVUS_SIMILARITY_FLOOR,
      query,
    )
    expect(isCareerSource(top[0])).toBe(true)
    expect(top[0].sourceUrl).toMatch(/^\/work\//)
  })

  it('reproduces the failure without the nudge: two windows had no /work passage, a third had one in last place', () => {
    // The production measurement: "recent engineering work", "done in his
    // career" and "roles has he held" cited `/about` and the GitHub profile.
    // Their recorded windows held no career source in the top five.
    const missing = FIVE.filter(
      (query) =>
        !applySimilarityFloor(recorded(query), DEFAULT_RETRIEVAL_TOP_K).some(
          isCareerSource,
        ),
    )
    expect(missing).toEqual([
      'What kind of engineering work has Brandon done recently?',
      'What has Brandon done in his career?',
    ])
    // "What roles" had one, in fifth place, under three profile chunks and
    // `/about`: the answer named role types and no employer.
    const roles = applySimilarityFloor(
      recorded('What roles has Brandon held?'),
      DEFAULT_RETRIEVAL_TOP_K,
    )
    expect(roles.findIndex(isCareerSource)).toBe(4)
  })

  it('names more than one employer in the "what roles" window', () => {
    const query = 'What roles has Brandon held?'
    const top = applySimilarityFloor(
      recorded(query),
      DEFAULT_RETRIEVAL_TOP_K,
      CORVUS_SIMILARITY_FLOOR,
      query,
    )
    const employers = new Set(
      top
        .filter((s) => s.collection === 'work-history')
        .map((s) => s.sourceUrl),
    )
    expect(employers.size).toBeGreaterThanOrEqual(2)
  })

  it('leaves the Northwind question (#208) exactly as it was', () => {
    // A named employer is not a career-intent phrasing, and its window was
    // already the role's row and Page. The nudge must not touch it.
    const query = 'What did Brandon do at Northwind?'
    expect(
      applySimilarityFloor(
        recorded(query),
        DEFAULT_RETRIEVAL_TOP_K,
        CORVUS_SIMILARITY_FLOOR,
        query,
      ),
    ).toEqual(applySimilarityFloor(recorded(query), DEFAULT_RETRIEVAL_TOP_K))
  })

  it.each(['How does Brandon work?', 'What tech does Brandon use?'])(
    'leaves the control %j exactly as it was',
    (query) => {
      expect(
        applySimilarityFloor(
          recorded(query),
          DEFAULT_RETRIEVAL_TOP_K,
          CORVUS_SIMILARITY_FLOOR,
          query,
        ),
      ).toEqual(applySimilarityFloor(recorded(query), DEFAULT_RETRIEVAL_TOP_K))
    },
  )
})

/**
 * A follow-up that refers back to an earlier turn (#560).
 *
 * @remarks "What did he do before he stepped into the lead role there?" names
 * no company, so embedding it alone left the passage that answers it under the
 * floor (#560 A02, measured on real embeddings). The previous user turn names
 * the subject. These pin the shape of the fix: the latest turn's own window
 * keeps every slot it fills, and the previous turn plus the latest one only
 * fills what is left empty. So a topic switch keeps its own window, and a turn
 * whose window is full makes exactly the calls it made before.
 */
describe('extractContextQuery (#560)', () => {
  const user = (text: string) => ({
    role: 'user',
    parts: [{ type: 'text', text }],
  })
  const assistant = (text: string) => ({
    role: 'assistant',
    parts: [{ type: 'text', text }],
  })

  it('joins the previous user turn and the latest one', () => {
    expect(
      extractContextQuery([
        user('What did Brandon do at W+R Studios?'),
        assistant('He spent eight years there.'),
        user('What did he do when he first started there?'),
      ]),
    ).toBe(
      'What did Brandon do at W+R Studios?\nWhat did he do when he first started there?',
    )
  })

  it('takes only the last two user turns, never the assistant’s words', () => {
    const query = extractContextQuery([
      user('first'),
      assistant('ASSISTANT_TEXT'),
      user('second'),
      assistant('ASSISTANT_TEXT'),
      user('third'),
    ])
    expect(query).toBe('second\nthird')
  })

  it('is empty for a conversation with one user turn', () => {
    expect(
      extractContextQuery([assistant('Hi, I am Corvus.'), user('only one')]),
    ).toBe('')
  })

  it('skips user turns with no text, as extractRetrievalQuery does', () => {
    expect(
      extractContextQuery([
        user('earlier'),
        { role: 'user', parts: [{ type: 'file', url: 'x' }] },
        user('latest'),
      ]),
    ).toBe('earlier\nlatest')
  })

  it('never throws on malformed input', () => {
    expect(extractContextQuery([null, undefined, 42, { role: 'user' }])).toBe(
      '',
    )
  })
})

describe('retrieveCorvusContext — a follow-up fills empty slots from the previous turn (#560)', () => {
  /** Rows per embedded text: the stub embeds each text as a one-number vector. */
  const vectors: Record<string, number> = { latest: 0.1, context: 0.2 }
  const LATEST = 'What did he do before that?'
  const CONTEXT = `What did Brandon do at Northwind?\n${LATEST}`

  const stubTable = (byVector: Record<number, Record<string, unknown>[]>) => {
    embedQueryMock.mockImplementation(async (text: string) => [
      text === CONTEXT ? vectors.context : vectors.latest,
    ])
    executeMock.mockImplementation(async (fragment: unknown) => {
      const literal = String(renderSql(fragment).params[0])
      return { rows: byVector[Number(literal.slice(1, -1))] ?? [] }
    })
  }

  it('fills the slots the latest turn left empty, after its own passages', async () => {
    stubTable({
      [vectors.latest]: [row({ content: 'LATEST_HIT', score: 0.4 })],
      [vectors.context]: [
        row({ content: 'CONTEXT_HIT', score: 0.6 }),
        row({ content: 'LATEST_HIT', score: 0.5 }),
      ],
    })

    const result = await retrieveCorvusContext({
      query: LATEST,
      contextQuery: CONTEXT,
      isAuthenticated: false,
    })

    expect(result.map((s) => s.content)).toEqual(['LATEST_HIT', 'CONTEXT_HIT'])
  })

  it('grounds a follow-up whose own window came back empty', async () => {
    stubTable({
      [vectors.latest]: [],
      [vectors.context]: [row({ content: 'CONTEXT_HIT', score: 0.6 })],
    })

    const result = await retrieveCorvusContext({
      query: LATEST,
      contextQuery: CONTEXT,
      isAuthenticated: false,
    })

    expect(result.map((s) => s.content)).toEqual(['CONTEXT_HIT'])
  })

  it('never lets the previous turn displace a passage the latest turn found', async () => {
    const own = [1, 2, 3, 4, 5].map((n) =>
      row({ content: `LATEST_${n}`, score: 0.4 }),
    )
    stubTable({
      [vectors.latest]: own,
      [vectors.context]: [row({ content: 'CONTEXT_HIT', score: 0.9 })],
    })

    const result = await retrieveCorvusContext({
      query: LATEST,
      contextQuery: CONTEXT,
      isAuthenticated: false,
      topK: 5,
    })

    expect(result.map((s) => s.content)).toEqual(own.map((r) => r.content))
    // A full window makes one lookup: one embedding, one vector query and
    // the keyword query that runs beside it.
    expect(embedQueryMock).toHaveBeenCalledTimes(1)
    expect(vectorCalls()).toHaveLength(1)
    expect(keywordCalls()).toHaveLength(1)
  })

  it('applies the floor to the previous-turn window too', async () => {
    stubTable({
      [vectors.latest]: [],
      [vectors.context]: [row({ content: 'WEAK', score: 0.05 })],
    })

    expect(
      await retrieveCorvusContext({
        query: LATEST,
        contextQuery: CONTEXT,
        isAuthenticated: false,
      }),
    ).toEqual([])
  })

  it('binds the same viewer auth state on both queries', async () => {
    for (const isAuthenticated of [false, true]) {
      executeMock.mockClear()
      stubTable({ [vectors.latest]: [], [vectors.context]: [] })

      await retrieveCorvusContext({
        query: LATEST,
        contextQuery: CONTEXT,
        isAuthenticated,
      })

      expect(vectorCalls()).toHaveLength(2)
      expect(keywordCalls()).toHaveLength(2)
      for (const [fragment] of executeMock.mock.calls) {
        const flags = boundAuthFlags(fragment)
        expect(flags.length).toBeGreaterThan(0)
        for (const flag of flags) expect(flag).toBe(isAuthenticated)
      }
    }
  })

  it('keeps the latest turn’s passages when the previous-turn lookup fails', async () => {
    embedQueryMock.mockImplementation(async (text: string) => {
      if (text === CONTEXT) throw new Error('provider down')
      return [vectors.latest]
    })
    executeMock.mockResolvedValue({
      rows: [row({ content: 'LATEST_HIT', score: 0.4 })],
    })

    const result = await retrieveCorvusContext({
      query: LATEST,
      contextQuery: CONTEXT,
      isAuthenticated: false,
    })

    expect(result.map((s) => s.content)).toEqual(['LATEST_HIT'])
  })

  it('makes no second lookup without a previous turn', async () => {
    stubTable({ [vectors.latest]: [] })

    await retrieveCorvusContext({ query: LATEST, isAuthenticated: false })
    await retrieveCorvusContext({
      query: LATEST,
      contextQuery: '  ',
      isAuthenticated: false,
    })

    expect(embedQueryMock).toHaveBeenCalledTimes(2)
    expect(vectorCalls()).toHaveLength(2)
  })

  it('still returns [] on an empty latest turn and under the kill switch', async () => {
    stubTable({ [vectors.context]: [row({ content: 'CONTEXT_HIT' })] })

    expect(
      await retrieveCorvusContext({
        query: ' ',
        contextQuery: CONTEXT,
        isAuthenticated: false,
      }),
    ).toEqual([])

    vi.stubEnv('CORVUS_DISABLE_RETRIEVAL', 'true')
    expect(
      await retrieveCorvusContext({
        query: LATEST,
        contextQuery: CONTEXT,
        isAuthenticated: false,
      }),
    ).toEqual([])
    expect(embedQueryMock).not.toHaveBeenCalled()
  })

  it('routes the subject from the latest turn, not the previous one', async () => {
    // The previous turn asked what the site runs on; the latest asks about
    // Brandon. The site rule must not follow the conversation into his career.
    const SITE = 'What does this site run on?'
    const BRANDON = 'Where does Brandon work?'
    embedQueryMock.mockResolvedValue([vectors.latest])
    // Each lookup starts its vector query, then its keyword query.
    executeMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row({ score: 0.6 })] })
      .mockResolvedValueOnce({ rows: [] })

    const result = await retrieveCorvusContext({
      query: BRANDON,
      contextQuery: `${SITE}\n${BRANDON}`,
      isAuthenticated: false,
    })

    expect(result).toHaveLength(1)
    expect(result[0].questionSubject).toBeUndefined()
  })
})

describe('fillFromContext (#560)', () => {
  const snippet = (content: string, score = 0.5): CorvusSnippet => ({
    collection: 'posts',
    title: 'T',
    content,
    sourceUrl: '/articles/t',
    score,
  })

  it('returns the latest window untouched when it is full', () => {
    const own = ['a', 'b'].map((c) => snippet(c))
    expect(fillFromContext(own, [snippet('c')], 2)).toEqual(own)
  })

  it('appends unseen context passages, in their order, up to topK', () => {
    expect(
      fillFromContext(
        [snippet('a')],
        [snippet('b'), snippet('a'), snippet('c'), snippet('d')],
        3,
      ).map((s) => s.content),
    ).toEqual(['a', 'b', 'c'])
  })

  it('treats the same text under another citation as a different passage', () => {
    const elsewhere = { ...snippet('a'), sourceUrl: '/work/northwind' }
    expect(
      fillFromContext([snippet('a')], [elsewhere], 5).map((s) => s.sourceUrl),
    ).toEqual(['/articles/t', '/work/northwind'])
  })
})

describe('searchWithFollowUp (#560)', () => {
  const hit = (content: string): CorvusSnippet => ({
    collection: 'posts',
    title: 'T',
    content,
    sourceUrl: '/articles/t',
    score: 0.5,
  })

  it('makes no second search when the context text is the latest turn', async () => {
    const search = vi.fn(async () => [] as CorvusSnippet[])
    await searchWithFollowUp('same', ' same ', 5, search)
    expect(search).toHaveBeenCalledTimes(1)
  })

  it('keeps the latest window when the second search fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const search = vi.fn(async (text: string) => {
      if (text.includes('\n')) throw new Error('down')
      return [hit('LATEST')]
    })

    const result = await searchWithFollowUp('b', 'a\nb', 5, search)

    expect(result.map((s) => s.content)).toEqual(['LATEST'])
    error.mockRestore()
  })

  it('lets a failure of the first search reach the caller', async () => {
    const search = vi.fn(async () => {
      throw new Error('down')
    })
    await expect(searchWithFollowUp('b', 'a\nb', 5, search)).rejects.toThrow(
      'down',
    )
  })
})

describe('buildKeywordQuery — the keyword half of hybrid retrieval', () => {
  const build = (isAuthenticated = false) =>
    renderSql(
      buildKeywordQuery('What is Corvus?', '[0.1,0.2]', isAuthenticated, 20),
    )

  it('binds the question, the vector and the limit as parameters', () => {
    const { text, params } = build()
    expect(params).toContain('What is Corvus?')
    expect(params).toContain('[0.1,0.2]')
    expect(params).toContain(20)
    expect(text).not.toContain('What is Corvus?')
    expect(text).not.toContain('[0.1,0.2]')
  })

  it('parses the question with the same configuration as the stored column', () => {
    expect(build().text).toMatch(/to_tsvector\('english', \$\d+\)/)
    expect(build().text).toContain('"search_tsv" @@ "tsq"."q"')
  })

  it('ORs the question’s terms rather than requiring all of them', () => {
    expect(build().text).toContain(`string_agg(quote_literal("lexeme"), ' | ')`)
  })

  it('drops a lexeme holding a quote or a backslash instead of escaping it', () => {
    expect(build().text).toContain('strpos("lexeme", chr(39)) = 0')
    expect(build().text).toContain('strpos("lexeme", chr(92)) = 0')
  })

  it('caps the terms it scores', () => {
    expect(build().params).toContain(MAX_KEYWORD_TERMS)
  })

  it('carries both safety predicates on the statistics AND the matches', () => {
    const { text } = build()
    expect(text.match(/"visibility" = 'public'/g)).toHaveLength(2)
    expect(text.match(/"published_at" <= now\(\)/g)).toHaveLength(2)
    expect(text.match(/"published_at" IS NULL/g)).toHaveLength(2)
  })

  it('binds the viewer’s auth state on every gating placeholder', () => {
    for (const isAuthenticated of [false, true]) {
      const flags = boundAuthFlags(
        buildKeywordQuery('q', '[0.1]', isAuthenticated, 20),
      )
      expect(flags).toEqual([isAuthenticated, isAuthenticated])
    }
  })

  it('scores with BM25’s IDF and length normalization, not ts_rank', () => {
    const { text, params } = build()
    expect(text).not.toMatch(/ts_rank/)
    expect(text).toContain('ln(1 + (k."n" - d."df" + 0.5) / (d."df" + 0.5))')
    expect(params).toContain(BM25_K1)
    expect(params).toContain(BM25_B)
  })

  it('returns each row’s cosine similarity for the floor, best BM25 first', () => {
    const { text } = build()
    expect(text).toMatch(/1 - \(c\."embedding" <=> \$\d+::vector\) AS "score"/)
    expect(text).toContain('ORDER BY s."keyword_score" DESC')
  })

  it('leaves the floor to the fusion step, not the query (measured)', () => {
    // Flooring before the LIMIT lowered rare-word hit@1 from 17 to 15 of 40:
    // see buildKeywordQuery's TSDoc. The floor is applyHybridFloor's.
    expect(build().text).not.toMatch(/WHERE 1 - \(c\."embedding"/)
  })
})

describe('describeQueryError — a keyword failure logged without the question', () => {
  it('names a Postgres code on the error or its cause', () => {
    expect(
      describeQueryError(Object.assign(new Error('x'), { code: '57014' })),
    ).toBe('postgres 57014')
    expect(
      describeQueryError(
        Object.assign(new Error('Failed query … params: secret'), {
          cause: { code: '42703' },
        }),
      ),
    ).toBe('postgres 42703')
  })

  it('repeats this module’s own timeout message', () => {
    expect(
      describeQueryError(new Error('[corvus] keyword query exceeded 3000ms')),
    ).toBe('[corvus] keyword query exceeded 3000ms')
  })

  it('withholds anything else, which may quote the question', () => {
    for (const error of [
      new Error('Failed query: … params: secret question'),
      { code: 'not-a-sqlstate', message: 'secret question' },
      'secret question',
      null,
    ]) {
      expect(describeQueryError(error)).not.toContain('secret')
    }
  })
})

describe('applyHybridFloor — fusion behind the same floor', () => {
  const vectorRow = (content: string, score: number, over = {}) =>
    row({ content, score, ...over })
  const keywordRow = (
    content: string,
    score: number,
    keyword_score: number,
    over = {},
  ) => row({ content, score, keyword_score, ...over })

  it('is exactly applySimilarityFloor when the keyword list is empty', () => {
    const rows = [vectorRow('a', 0.9), vectorRow('b', 0.7), vectorRow('c', 0.2)]
    expect(applyHybridFloor(rows, [], 5)).toEqual(applySimilarityFloor(rows, 5))
  })

  it('keeps repeated passages, as applySimilarityFloor does, with no keyword rows', () => {
    // Two chunks with the same collection, citation and text are one key to
    // fusion. Without a keyword list there is nothing to fuse, so the
    // degraded path must not merge them.
    const rows = [
      vectorRow('same', 0.7),
      vectorRow('same', 0.65),
      vectorRow('other', 0.6),
    ]
    const expected = applySimilarityFloor(rows, 5)
    expect(expected).toHaveLength(3)
    expect(applyHybridFloor(rows, [], 5)).toEqual(expected)
    expect(
      applyHybridFloor(
        rows,
        [keywordRow('noise', CORVUS_SIMILARITY_FLOOR - 0.1, 9)],
        5,
      ),
    ).toEqual(expected)
  })

  it('is exactly applySimilarityFloor on a career question with no keyword rows', () => {
    // The degraded path (keyword failure, timeout or CORVUS_DISABLE_HYBRID)
    // must be retrieval as it was, nudge included. A third career list here
    // would lift the second career row over the first non-career one.
    const query = 'What roles has Brandon held?'
    const career = (content: string, score: number) =>
      row({
        content,
        score,
        collection: 'work-history',
        source_url: `/work/${content}`,
      })
    const rows = [
      vectorRow('about', 0.6),
      career('acme', 0.55),
      career('initech', 0.5),
    ]
    const expected = applySimilarityFloor(
      rows,
      5,
      CORVUS_SIMILARITY_FLOOR,
      query,
    )
    expect(expected.map((s) => s.content)).toEqual(['acme', 'about', 'initech'])
    expect(
      applyHybridFloor(rows, [], 5, CORVUS_SIMILARITY_FLOOR, query),
    ).toEqual(expected)
    // A keyword row under the floor leaves the list empty too.
    expect(
      applyHybridFloor(
        rows,
        [keywordRow('noise', CORVUS_SIMILARITY_FLOOR - 0.1, 9)],
        5,
        CORVUS_SIMILARITY_FLOOR,
        query,
      ),
    ).toEqual(expected)
  })

  it('still yields [] when nothing clears the floor in either list', () => {
    expect(
      applyHybridFloor(
        [vectorRow('weak', 0.1)],
        [keywordRow('literal', 0.2, 30)],
        5,
      ),
    ).toEqual([])
  })

  it('never admits a keyword match the embedding scores under the floor', () => {
    const result = applyHybridFloor(
      [vectorRow('related', 0.6)],
      [keywordRow('shares a word', CORVUS_SIMILARITY_FLOOR - 0.01, 99)],
      5,
    )
    expect(result.map((s) => s.content)).toEqual(['related'])
  })

  it('adds a keyword match above the floor that the vector list missed', () => {
    const vector = [1, 2, 3, 4, 5].map((n) => vectorRow(`v${n}`, 0.9 - n / 100))
    const result = applyHybridFloor(
      vector,
      [keywordRow('NAMED', 0.5, 12), keywordRow('v1', 0.89, 3)],
      5,
    )
    expect(result.map((s) => s.content)).toContain('NAMED')
  })

  it('ranks a passage both lists hold above one only the vector list leads with', () => {
    const result = applyHybridFloor(
      [vectorRow('vector-only', 0.8), vectorRow('both', 0.7)],
      [keywordRow('both', 0.7, 9)],
      5,
    )
    expect(result.map((s) => s.content)).toEqual(['both', 'vector-only'])
  })

  it('counts the same chunk once, with its raw cosine as the score', () => {
    const result = applyHybridFloor(
      [vectorRow('same', 0.7)],
      [keywordRow('same', 0.7, 9)],
      5,
    )
    expect(result).toHaveLength(1)
    expect(result[0].score).toBe(0.7)
  })

  it('keeps two chunks with the same text under different citations apart', () => {
    const result = applyHybridFloor(
      [vectorRow('same', 0.7, { source_url: '/a' })],
      [keywordRow('same', 0.7, 9, { source_url: '/b' })],
      5,
    )
    expect(result.map((s) => s.sourceUrl).sort()).toEqual(['/a', '/b'])
  })

  it('orders the keyword list by BM25 score, whatever order it arrives in', () => {
    const result = applyHybridFloor(
      [],
      [keywordRow('low', 0.5, 1), keywordRow('high', 0.5, 9)],
      5,
    )
    expect(result.map((s) => s.content)).toEqual(['high', 'low'])
  })

  it('drops keyword rows with a non-numeric BM25 score', () => {
    expect(applyHybridFloor([], [keywordRow('x', 0.9, Number.NaN)], 5)).toEqual(
      [],
    )
  })

  it('truncates the fused list to topK', () => {
    const vector = [1, 2, 3, 4].map((n) => vectorRow(`v${n}`, 0.9 - n / 100))
    const keyword = [1, 2, 3, 4].map((n) => keywordRow(`k${n}`, 0.5, 10 - n))
    expect(applyHybridFloor(vector, keyword, 3)).toHaveLength(3)
  })

  /**
   * #236's nudge survives fusion. Measured on production's public corpus
   * (docs/AI.md § Hybrid retrieval): fusing two lists alone pushed the
   * work-history passage for "What is Brandon's professional background?"
   * out of the window, because /about and the GitHub profile led BOTH lists.
   * Career sources count as a third ranked list on a career question.
   */
  it('keeps a career source in the window when other passages lead both lists', () => {
    const query = "What is Brandon's professional background?"
    const others = ['about', 'profile', 'how-i-work', 'uses', 'tech'].map(
      (name, i) => ({ content: name, score: 0.6 - i / 100 }),
    )
    const career = { content: 'WORK_HISTORY', score: 0.55 }
    const workRow = (score: number, keyword_score?: number) =>
      row({
        ...career,
        collection: 'work-history',
        source_url: '/work/acme',
        score,
        ...(keyword_score === undefined ? {} : { keyword_score }),
      })
    const vector = [
      ...others.map((o) => vectorRow(o.content, o.score)),
      workRow(career.score),
    ]
    const keyword = others.map((o, i) => keywordRow(o.content, o.score, 10 - i))

    const result = applyHybridFloor(
      vector,
      keyword,
      5,
      CORVUS_SIMILARITY_FLOOR,
      query,
    )

    expect(result.map((s) => s.content)).toContain('WORK_HISTORY')
    // The same rows for a question that is not about his career: no third
    // list, and the work-history row stays outside a full window.
    const neutral = applyHybridFloor(
      vector,
      keyword,
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What does Brandon use?',
    )
    expect(neutral.map((s) => s.content)).not.toContain('WORK_HISTORY')
  })

  it('never lifts a career source under the floor', () => {
    const result = applyHybridFloor(
      [
        row({
          content: 'WEAK_ROLE',
          collection: 'work-history',
          source_url: '/work/acme',
          score: CORVUS_SIMILARITY_FLOOR - 0.01,
        }),
      ],
      [],
      5,
      CORVUS_SIMILARITY_FLOOR,
      'What roles has Brandon held?',
    )
    expect(result).toEqual([])
  })
})

describe('retrieveCorvusContext — hybrid retrieval', () => {
  it('runs the keyword query beside the vector query, under the same gate', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    await retrieveCorvusContext({
      query: 'What is Corvus?',
      isAuthenticated: false,
    })

    expect(vectorCalls()).toHaveLength(1)
    expect(keywordCalls()).toHaveLength(1)
    const [[keyword]] = keywordCalls()
    const { params } = renderSql(keyword)
    expect(params).toContain('What is Corvus?')
    expect(params).toContain('[0.1]')
    expect(params).toContain(
      DEFAULT_RETRIEVAL_TOP_K * RETRIEVAL_OVERFETCH_FACTOR,
    )
    expect(boundAuthFlags(keyword)).toEqual([false, false])
  })

  it('grounds on a passage only the keyword query found', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockImplementation(async (fragment: unknown) => ({
      rows: isKeywordQuery(fragment)
        ? [row({ content: 'NAMED_PROJECT', score: 0.5, keyword_score: 8 })]
        : [],
    }))

    const result = await retrieveCorvusContext({
      query: 'q',
      isAuthenticated: false,
    })

    expect(result.map((s) => s.content)).toEqual(['NAMED_PROJECT'])
  })

  it('keeps the vector results when the keyword query fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockImplementation(async (fragment: unknown) => {
      if (isKeywordQuery(fragment)) {
        // Drizzle's shape: the message quotes the query and its params, the
        // Postgres error with its code is the cause.
        throw Object.assign(
          new Error('Failed query: … params: my private question'),
          {
            cause: Object.assign(
              new Error('column "search_tsv" does not exist'),
              { code: '42703' },
            ),
          },
        )
      }
      return { rows: [row({ content: 'VECTOR_HIT', score: 0.8 })] }
    })

    const result = await retrieveCorvusContext({
      query: 'my private question',
      isAuthenticated: false,
    })

    expect(result.map((s) => s.content)).toEqual(['VECTOR_HIT'])
    expect(consoleError).toHaveBeenCalledWith(
      '[corvus] keyword retrieval failed; using vector results alone:',
      'postgres 42703',
    )
    // The visitor's words never reach the log.
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      'my private question',
    )
  })

  it('bounds the keyword query in Postgres too, and only that query', async () => {
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({ rows: [] })

    await retrieveCorvusContext({ query: 'q', isAuthenticated: false })

    // One transaction, the keyword query's: its first statement sets a
    // transaction-local statement timeout equal to the client bound.
    expect(statementTimeoutMock).toHaveBeenCalledTimes(1)
    const { text, params } = renderSql(statementTimeoutMock.mock.calls[0][0])
    expect(text).toBe("SELECT set_config('statement_timeout', $1, true)")
    expect(params).toEqual([String(RETRIEVAL_QUERY_TIMEOUT_MS)])
    const queries = executeMock.mock.calls.map(([fragment]) => fragment)
    expect(queries.filter(isKeywordQuery)).toHaveLength(1)
    expect(queries).toHaveLength(2)
  })

  it('keeps the vector results when the keyword query hangs past the bound', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      embedQueryMock.mockResolvedValue([0.1])
      executeMock.mockImplementation((fragment: unknown) =>
        isKeywordQuery(fragment)
          ? new Promise(() => {})
          : Promise.resolve({
              rows: [row({ content: 'VECTOR_HIT', score: 0.8 })],
            }),
      )

      const pending = retrieveCorvusContext({
        query: 'q',
        isAuthenticated: false,
      })
      await vi.advanceTimersByTimeAsync(RETRIEVAL_QUERY_TIMEOUT_MS + 1)

      expect((await pending).map((s) => s.content)).toEqual(['VECTOR_HIT'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('still degrades to [] when the vector query fails, keyword rows or not', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockImplementation(async (fragment: unknown) => {
      if (!isKeywordQuery(fragment)) throw new Error('relation does not exist')
      return {
        rows: [row({ content: 'KEYWORD_HIT', score: 0.8, keyword_score: 5 })],
      }
    })

    expect(
      await retrieveCorvusContext({ query: 'q', isAuthenticated: false }),
    ).toEqual([])
  })

  it('runs the vector query alone under CORVUS_DISABLE_HYBRID', async () => {
    vi.stubEnv('CORVUS_DISABLE_HYBRID', 'true')
    embedQueryMock.mockResolvedValue([0.1])
    executeMock.mockResolvedValue({
      rows: [row({ content: 'VECTOR_HIT', score: 0.8 })],
    })

    const result = await retrieveCorvusContext({
      query: 'q',
      isAuthenticated: false,
    })

    expect(result.map((s) => s.content)).toEqual(['VECTOR_HIT'])
    expect(vectorCalls()).toHaveLength(1)
    expect(keywordCalls()).toHaveLength(0)
  })

  it('switches hybrid off ONLY for the exact string "true"', () => {
    for (const value of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
      vi.stubEnv('CORVUS_DISABLE_HYBRID', value)
      expect(isHybridDisabled()).toBe(false)
    }
    vi.stubEnv('CORVUS_DISABLE_HYBRID', 'true')
    expect(isHybridDisabled()).toBe(true)
  })
})
