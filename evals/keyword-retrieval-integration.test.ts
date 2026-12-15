// @vitest-environment node
import { createRequire } from 'node:module'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * Corvus's keyword search against REAL Postgres (hybrid retrieval, eval tier 2).
 *
 * @remarks The unit tests render `buildKeywordQuery` to text and check its
 * shape; only a database can say the SQL runs, that the generated
 * `search_tsv` column fills itself, and that BM25 ranks what it should. This
 * file runs in the `e2e` job beside `pgvector-integration.test.ts`, with the
 * migrated schema and no provider key: `embedQuery` is mocked to throw, and
 * every vector is built by hand so each cosine is an exact number.
 *
 * The rows are raw `corvus_embeddings` inserts, not Payload documents: the
 * question here is what the retrieval SQL does with stored chunks, and the
 * hooks that write chunks have their own tier. Every row carries invented
 * words (`zqvorbatt`, `plixandrel`…) that no site content or sibling fixture
 * contains, so a keyword match can only be one of these rows, whatever else
 * shares the table.
 *
 * Ownership is exact: collection `posts`, doc_id 2000000–2000099. Cleanup
 * deletes that band and nothing else; no sibling file writes there.
 */

/** First doc_id this file owns; the band is DOC_ID_BASE … DOC_ID_BASE + 99. */
const DOC_ID_BASE = 2_000_000

vi.mock('../src/lib/ai/embeddings', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/lib/ai/embeddings')>()
  return {
    ...actual,
    embedQuery: vi.fn(async () => {
      throw new Error(
        'PG TIER: embedQuery was called. This tier must never reach a provider.',
      )
    }),
  }
})

import { toVectorLiteral } from '../src/lib/ai/embeddings'
import {
  applyHybridFloor,
  applySimilarityFloor,
  buildKeywordQuery,
  buildRetrievalQuery,
  CORVUS_SIMILARITY_FLOOR,
  RETRIEVAL_OVERFETCH_FACTOR,
  toRows,
} from '../src/lib/ai/retrieval'

/** `pg` and `drizzle-orm`, resolved through the adapter that ships them. */
const requireFromRoot = createRequire(import.meta.url)
const requireFromAdapter = createRequire(
  requireFromRoot.resolve('@payloadcms/db-postgres'),
)
const { Pool } = requireFromAdapter('pg')
const { drizzle } = requireFromAdapter('drizzle-orm/node-postgres')

const connectionString = process.env.DATABASE_URI

let pool: { end: () => Promise<void> }
let db: { execute: (query: unknown) => Promise<unknown> }

/** Width the migration pins the `embedding` column to. */
const DIMENSIONS = 1536

/**
 * Axes this file's vectors live on. High and unusual, so a one-hot stub
 * vector from a sibling file lands on one only by a hash collision, and even
 * then cannot change which of these rows the assertions below compare.
 */
const AXIS = { query: 1531, decoy: 1532, target: 1533, off: 1534 }

/** A vector with the given weights on the given axes, zero elsewhere. */
function vectorOf(weights: Record<number, number>): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0)
  for (const [axis, weight] of Object.entries(weights))
    vector[Number(axis)] = weight
  return vector
}

/** The query embedding every case uses: cosine against it is the AXIS.query weight. */
const QUERY_VECTOR = vectorOf({ [AXIS.query]: 1 })

/**
 * Decoy `index`: cosine just under 0.6 against the query, each a little
 * lower than the last. Distinct on purpose: equal scores share a rank in the
 * fusion, so a list of identical decoys would all tie for first.
 */
const decoyVector = (index: number) => {
  const cosine = 0.6 - index * 0.002
  return vectorOf({
    [AXIS.query]: cosine,
    [AXIS.decoy]: Math.sqrt(1 - cosine * cosine),
  })
}

/** Cosine 0.5 against the query: over the floor, under every decoy (≥ 0.55). */
const TARGET_VECTOR = vectorOf({
  [AXIS.query]: 0.5,
  [AXIS.target]: Math.sqrt(0.75),
})

/** Cosine 0 against the query: a keyword match the floor must hold out. */
const OFF_TOPIC_VECTOR = vectorOf({ [AXIS.off]: 1 })

interface Row {
  offset: number
  title: string
  content: string
  vector: number[]
  visibility?: 'public' | 'gated'
  publishedAt?: string | null
}

/**
 * Decoys outnumber the vector over-fetch, so the target (cosine 0.5, under
 * every decoy's 0.6) is outside the vector window by construction.
 */
const DECOY_COUNT = 5 * RETRIEVAL_OVERFETCH_FACTOR + 4

const ROWS: Row[] = [
  {
    offset: 0,
    title: 'Zqvorbatt overview',
    content: 'Zqvorbatt is the build tool this fixture names exactly once.',
    vector: TARGET_VECTOR,
  },
  {
    offset: 1,
    title: 'Plixandrel notes',
    content:
      'Plixandrel appears in a keyword match whose meaning is unrelated.',
    vector: OFF_TOPIC_VECTOR,
  },
  {
    offset: 2,
    title: 'Gated Quarnelith',
    content: 'Quarnelith is described only to signed-in readers.',
    vector: TARGET_VECTOR,
    visibility: 'gated',
  },
  {
    offset: 3,
    title: 'Scheduled Vostrebine',
    content: 'Vostrebine is due to publish next month.',
    vector: TARGET_VECTOR,
    publishedAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  },
  {
    offset: 4,
    title: 'Rare term',
    content: 'Ulmathrix shows up here and in no other public row.',
    vector: TARGET_VECTOR,
  },
  {
    // Only a signed-in reader's term statistics may count this row.
    offset: 5,
    title: 'Gated rare term',
    content: 'Ulmathrix appears again, for signed-in readers.',
    vector: TARGET_VECTOR,
    visibility: 'gated',
  },
  ...[0, 1, 2, 3, 4].map((index) => ({
    offset: 10 + index,
    title: `Common term ${index}`,
    content: `Brindlemoth shows up here, in row ${index} of five.`,
    vector: TARGET_VECTOR,
  })),
  ...Array.from({ length: DECOY_COUNT }, (_, index) => ({
    offset: 50 + index,
    title: `Decoy ${index}`,
    content: `Decoy passage ${index}, near the question vector and sharing no word with it.`,
    vector: decoyVector(index),
  })),
]

/** Source URL for a row, so a snippet can be traced back to it. */
const sourceOf = (offset: number) => `/articles/zz-keyword-${offset}`

async function clean() {
  const { sql } = await import('@payloadcms/db-postgres')
  await db.execute(
    sql`DELETE FROM "corvus_embeddings" WHERE "collection" = 'posts' AND "doc_id" BETWEEN ${DOC_ID_BASE} AND ${DOC_ID_BASE + 99}`,
  )
}

async function insert(row: Row) {
  const { sql } = await import('@payloadcms/db-postgres')
  await db.execute(sql`
    INSERT INTO "corvus_embeddings"
      ("collection", "doc_id", "chunk_index", "title", "content",
       "content_hash", "source_url", "visibility", "published_at",
       "embedding", "model")
    VALUES
      ('posts', ${DOC_ID_BASE + row.offset}, 0, ${row.title}, ${row.content},
       ${`zz-keyword-${row.offset}`}, ${sourceOf(row.offset)},
       ${row.visibility ?? 'public'},
       ${row.publishedAt === undefined ? '2026-01-01T00:00:00.000Z' : row.publishedAt}::timestamptz,
       ${toVectorLiteral(row.vector)}::vector, 'keyword-fixture')
  `)
}

/** The keyword half of one lookup, over-fetched as production does. */
async function keywordRows(question: string, isAuthenticated = false) {
  const result = await db.execute(
    buildKeywordQuery(
      question,
      toVectorLiteral(QUERY_VECTOR),
      isAuthenticated,
      5 * RETRIEVAL_OVERFETCH_FACTOR,
    ),
  )
  return toRows(result)
}

/** The vector half of one lookup, over-fetched as production does. */
async function vectorRows(isAuthenticated = false) {
  const result = await db.execute(
    buildRetrievalQuery(
      toVectorLiteral(QUERY_VECTOR),
      isAuthenticated,
      5 * RETRIEVAL_OVERFETCH_FACTOR,
    ),
  )
  return toRows(result)
}

const sources = (rows: Record<string, unknown>[]) =>
  rows.map((row) => row.source_url)

it('refuses to be skipped in CI', () => {
  if (!process.env.CI) return
  expect(
    connectionString,
    'the e2e job must set DATABASE_URI, or this whole tier silently skips',
  ).toBeTruthy()
})

describe.skipIf(!connectionString)(
  'corvus keyword retrieval against real Postgres',
  () => {
    beforeAll(async () => {
      pool = new Pool({ connectionString })
      db = drizzle(pool)
      await clean()
      for (const row of ROWS) await insert(row)
    })

    afterAll(async () => {
      if (!pool) return
      try {
        await clean()
      } finally {
        await pool.end()
      }
    })

    it('fills the generated search_tsv column from title and content', async () => {
      const { sql } = await import('@payloadcms/db-postgres')
      const [row] = toRows(
        await db.execute(sql`
          SELECT "search_tsv"::text AS "lexemes"
          FROM "corvus_embeddings"
          WHERE "collection" = 'posts' AND "doc_id" = ${DOC_ID_BASE}
        `),
      )
      expect(row.lexemes).toContain("'zqvorbatt'")
      // One word only in the title, one only in the content.
      expect(row.lexemes).toContain("'overview'")
      expect(row.lexemes).toContain("'build'")
    })

    it('finds a passage by an exact name and reports its real cosine', async () => {
      const rows = await keywordRows('What is Zqvorbatt?')
      expect(sources(rows)).toEqual([sourceOf(0)])
      expect(rows[0].score).toBeCloseTo(0.5, 6)
      expect(rows[0].keyword_score).toBeGreaterThan(0)
    })

    it('ranks a rare term above a common one (BM25 inverse document frequency)', async () => {
      const rows = await keywordRows('Ulmathrix or brindlemoth?')
      expect(rows).toHaveLength(6)
      expect(rows[0].source_url).toBe(sourceOf(4))
      for (const row of rows.slice(1))
        expect(row.keyword_score as number).toBeLessThan(
          rows[0].keyword_score as number,
        )
    })

    it('counts a gated passage in the term statistics only for a signed-in reader', async () => {
      // One public and one gated row hold "ulmathrix". For an anonymous turn
      // the word is in one visible row, so it is rarer and scores higher.
      const anonymous = await keywordRows('What is ulmathrix?')
      const signedIn = await keywordRows('What is ulmathrix?', true)
      expect(sources(anonymous)).toEqual([sourceOf(4)])
      expect(sources(signedIn).sort()).toEqual([sourceOf(4), sourceOf(5)])
      const publicRow = signedIn.find((row) => row.source_url === sourceOf(4))
      expect(anonymous[0].keyword_score as number).toBeGreaterThan(
        publicRow?.keyword_score as number,
      )
    })

    it('keeps a gated passage from an anonymous visitor and gives it to a signed-in one', async () => {
      expect(await keywordRows('What is quarnelith?')).toEqual([])
      expect(sources(await keywordRows('What is quarnelith?', true))).toEqual([
        sourceOf(2),
      ])
    })

    it('keeps a passage scheduled for the future from everyone', async () => {
      expect(await keywordRows('What is vostrebine?')).toEqual([])
      expect(await keywordRows('What is vostrebine?', true)).toEqual([])
    })

    it('returns nothing, without error, for a question with no searchable words', async () => {
      expect(await keywordRows('?? !!')).toEqual([])
      expect(await keywordRows("it's the of and")).toEqual([])
    })

    it('reaches a named passage the vector over-fetch cannot see', async () => {
      const vector = await vectorRows()
      expect(sources(vector)).not.toContain(sourceOf(0))

      const vectorOnly = applySimilarityFloor(vector, 5)
      const hybrid = applyHybridFloor(
        vector,
        await keywordRows('What is Zqvorbatt?'),
        5,
        CORVUS_SIMILARITY_FLOOR,
        'What is Zqvorbatt?',
      )
      expect(vectorOnly.map((s) => s.sourceUrl)).not.toContain(sourceOf(0))
      expect(hybrid.map((s) => s.sourceUrl)).toContain(sourceOf(0))
      expect(hybrid).toHaveLength(5)
    })

    it('holds a keyword match under the similarity floor out of the answer', async () => {
      const keyword = await keywordRows('What is plixandrel?')
      expect(sources(keyword)).toEqual([sourceOf(1)])
      expect(keyword[0].score).toBeLessThan(CORVUS_SIMILARITY_FLOOR)

      const hybrid = applyHybridFloor(
        await vectorRows(),
        keyword,
        5,
        CORVUS_SIMILARITY_FLOOR,
        'What is plixandrel?',
      )
      expect(hybrid.map((s) => s.sourceUrl)).not.toContain(sourceOf(1))
    })
  },
)
