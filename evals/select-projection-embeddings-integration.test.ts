// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  createFixturePage,
  createFixturePost,
} from './fixtures/payload-fixtures'

/**
 * A `select` projection on an update keeps the document's Corvus rows (#468).
 *
 * @remarks Payload applies an update's `select` in `afterRead`, before the
 * collection `afterChange` hooks run, so the hook is handed a document with
 * only the selected fields. Chunked from that, a Page has no `layout` and a
 * Post no `content`, and the store deletes the rows of a document that is
 * still published. Each case saves a published document with only `title`
 * selected and checks its body is still in the index. Both collections take
 * the default transactional path; Pages also take `disableTransaction`, which
 * runs the hook with no transaction to defer to. Posts refuse a write with no
 * transaction (`src/access/postWrites.ts`), so that case cannot exist for
 * them. The embedder is stubbed; this tier never reaches a provider.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const { embedChunksStub } = vi.hoisted(() => ({
  embedChunksStub: vi.fn(async (contents: readonly string[]) =>
    contents.map(() => {
      const vector = new Array<number>(1536).fill(0)
      vector[0] = 1
      return vector
    }),
  ),
}))

vi.mock('../src/lib/ai/embeddings', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/lib/ai/embeddings')>()
  return { ...actual, embedChunks: embedChunksStub }
})

const connectionString = process.env.DATABASE_URI

/** Marks every document this file writes, for exact cleanup. */
const MARKER = 'zz-select-projection-embeddings'

/** Lexical rich text of `n` distinct words, well over the Page token floor. */
const richText = (word: string, n = 80) => ({
  root: {
    type: 'root',
    format: '' as const,
    indent: 0,
    version: 1,
    direction: 'ltr' as const,
    children: [
      {
        type: 'paragraph',
        format: '' as const,
        indent: 0,
        version: 1,
        direction: 'ltr' as const,
        children: [
          {
            type: 'text',
            text: Array.from({ length: n }, (_, i) => `${word}${i}`).join(' '),
            format: 0,
            style: '',
            mode: 'normal',
            detail: 0,
            version: 1,
          },
        ],
      },
    ],
  },
})

describe.skipIf(!connectionString)(
  'Corvus rows through a select-projected update (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>

    const rows = async (
      collection: 'pages' | 'posts',
      id: number,
    ): Promise<{ content: string }[]> => {
      const pool = (
        payload.db as unknown as {
          pool: {
            query: (
              text: string,
              values: unknown[],
            ) => Promise<{ rows: { content: string }[] }>
          }
        }
      ).pool
      const result = await pool.query(
        'SELECT content FROM corvus_embeddings WHERE collection = $1 AND doc_id = $2 ORDER BY chunk_index',
        [collection, id],
      )
      return result.rows
    }

    const cleanup = async () => {
      if (!payload) return
      for (const collection of ['pages', 'posts'] as const) {
        await payload.delete({
          collection,
          where: { slug: { like: `%${MARKER}%` } },
          overrideAccess: true,
        })
      }
    }

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      await cleanup()
    }, 120_000)

    afterAll(cleanup)

    const create = async (
      collection: 'pages' | 'posts',
      suffix: string,
      word: string,
    ): Promise<number> => {
      const slug = `${MARKER}-${collection}-${suffix}`
      const doc =
        collection === 'pages'
          ? await createFixturePage(payload, {
              data: {
                title: slug,
                slug,
                _status: 'published',
                layout: [{ blockType: 'prose', content: richText(word) }],
              },
            })
          : await createFixturePost(payload, {
              data: {
                title: slug,
                slug,
                _status: 'published',
                content: richText(word),
              },
            })
      return Number(doc.id)
    }

    const cases = [
      { collection: 'pages', disableTransaction: false },
      { collection: 'pages', disableTransaction: true },
      { collection: 'posts', disableTransaction: false },
    ] as const

    for (const { collection, disableTransaction } of cases) {
      const path = disableTransaction ? 'without' : 'with'
      it(`keeps a published ${collection} document's rows when the update selects only its title (${path} a transaction)`, async () => {
        const word = `${collection}${path}body`
        const id = await create(collection, path, word)
        const before = await rows(collection, id)
        expect(before.length).toBeGreaterThan(0)
        expect(before[0].content).toContain(`${word}0`)

        const updated = await payload.update({
          collection,
          id,
          overrideAccess: true,
          disableTransaction,
          select: { title: true },
          data: { title: `${MARKER} renamed ${collection} ${path}` },
        })
        // The precondition the bug needs: the hook's doc has no body.
        expect(updated).not.toHaveProperty(
          collection === 'pages' ? 'layout' : 'content',
        )

        const after = await rows(collection, id)
        expect(after.length).toBeGreaterThan(0)
        expect(after[0].content).toContain(`${word}0`)
        expect(after[0].content).toContain('renamed')
      })
    }
  },
)
