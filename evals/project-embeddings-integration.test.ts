// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * A project's Corvus rows follow its publish state (#581).
 *
 * @remarks Projects gained drafts in #581. Real Payload saves on a real
 * database prove that:
 * - a published project is embedded;
 * - a draft save over it leaves the collection row published, so the
 *   published text keeps its rows;
 * - unpublishing deletes the rows, and publishing again restores them;
 * - a project created as a draft is never embedded.
 *
 * The embedder is stubbed, so this tier never reaches a provider.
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
const MARKER = 'zz-project-embeddings-integration'

describe.skipIf(!connectionString)(
  'Project embeddings follow publish state (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let projectId: number

    const rows = async (id: number): Promise<{ content: string }[]> => {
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
        ['projects', id],
      )
      return result.rows
    }

    const cleanup = async () => {
      if (!payload) return
      await payload.delete({
        collection: 'projects',
        where: { slug: { like: `%${MARKER}%` } },
        overrideAccess: true,
      })
    }

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      await cleanup()

      const project = await payload.create({
        collection: 'projects',
        overrideAccess: true,
        data: {
          title: MARKER,
          slug: MARKER,
          description: 'publishedtext about the portfolio',
          _status: 'published',
        },
      })
      projectId = Number(project.id)
    }, 120_000)

    afterAll(cleanup)

    it('embeds the published project', async () => {
      const stored = await rows(projectId)
      expect(stored.length).toBeGreaterThan(0)
      expect(stored[0].content).toContain('publishedtext')
    })

    it('keeps the published text’s rows through a draft save', async () => {
      await payload.update({
        collection: 'projects',
        id: projectId,
        draft: true,
        overrideAccess: true,
        data: { _status: 'draft', description: 'drafttext not yet live' },
      })

      const stored = await rows(projectId)
      expect(stored.length).toBeGreaterThan(0)
      expect(stored[0].content).toContain('publishedtext')
      expect(stored[0].content).not.toContain('drafttext')
    })

    it('deletes the rows when the project is unpublished', async () => {
      await payload.update({
        collection: 'projects',
        id: projectId,
        overrideAccess: true,
        data: { _status: 'draft' },
      })

      expect(await rows(projectId)).toEqual([])
    })

    it('restores the rows when it is published again', async () => {
      await payload.update({
        collection: 'projects',
        id: projectId,
        overrideAccess: true,
        data: { _status: 'published', description: 'republishedtext' },
      })

      const stored = await rows(projectId)
      expect(stored.length).toBeGreaterThan(0)
      expect(stored[0].content).toContain('republishedtext')
    })

    it('never embeds a project created as a draft', async () => {
      const draft = await payload.create({
        collection: 'projects',
        overrideAccess: true,
        draft: true,
        data: {
          title: `${MARKER} draft`,
          slug: `${MARKER}-draft`,
          description: 'secrettext',
        },
      })

      expect(await rows(Number(draft.id))).toEqual([])
      // The access rule hides it from an anonymous read too (#581), which is
      // the read `GET /api/projects` makes for a visitor.
      const visible = await payload.find({
        collection: 'projects',
        overrideAccess: false,
        limit: 0,
        where: { slug: { like: MARKER } },
      })
      expect(visible.docs.map((doc) => doc.slug)).toEqual([MARKER])
    })
  },
)
