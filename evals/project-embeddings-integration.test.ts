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
 * - unpublishing deletes the rows inside the content transaction, and
 *   publishing again restores them;
 * - an unpublish with no transaction is refused, so its delete cannot be
 *   left behind;
 * - a refresh writes nothing once its snapshot of the source is stale;
 * - a project created as a draft is never embedded;
 * - a published project's slug is frozen (the slug lock), through a full
 *   unpublish too;
 * - `disableRevalidate` still withdraws a project's rows.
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

    /** A published project of its own, so no test depends on another's. */
    const publishedProject = async (suffix: string, description: string) => {
      const project = await payload.create({
        collection: 'projects',
        overrideAccess: true,
        data: {
          title: `${MARKER} ${suffix}`,
          slug: `${MARKER}-${suffix}`,
          description,
          _status: 'published',
        },
      })
      return Number(project.id)
    }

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

    it('deletes the rows inside the unpublish’s own transaction', async () => {
      const {
        commitTransaction,
        createLocalReq,
        initTransaction,
        killTransaction,
      } = await import('payload')
      const { sql } = await import('@payloadcms/db-postgres')
      const id = await publishedProject('intx', 'intxtext')
      const req = await createLocalReq({}, payload)
      await initTransaction(req)
      let open = true
      try {
        const key = await req.transactionID
        if (key == null) throw new Error('no transaction was started')

        await payload.update({
          collection: 'projects',
          id,
          overrideAccess: true,
          req,
          data: { _status: 'draft' },
        })

        // Before the commit, the transaction has already removed the rows
        // while other connections still see them: the delete belongs to the
        // content write, not to a refresh after it.
        const inside = await payload.db.sessions[key].db.execute(
          sql`SELECT 1 FROM corvus_embeddings
            WHERE collection = 'projects' AND doc_id = ${id}`,
        )
        expect(inside.rows).toEqual([])
        expect((await rows(id)).length).toBeGreaterThan(0)

        await commitTransaction(req)
        open = false
        expect(await rows(id)).toEqual([])
      } finally {
        // A failed assertion must not leave the row locked for teardown.
        if (open) await killTransaction(req)
      }
    })

    it('restores the rows when a project is published again', async () => {
      const id = await publishedProject('republish', 'firsttext')
      await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: { _status: 'draft' },
      })
      expect(await rows(id)).toEqual([])

      await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: { _status: 'published', description: 'republishedtext' },
      })

      const stored = await rows(id)
      expect(stored.length).toBeGreaterThan(0)
      expect(stored[0].content).toContain('republishedtext')
    })

    it('refuses an unpublish with no transaction, and keeps it published', async () => {
      const id = await publishedProject('notx', 'notxtext')

      await expect(
        payload.update({
          collection: 'projects',
          id,
          disableTransaction: true,
          overrideAccess: true,
          data: { _status: 'draft' },
        }),
      ).rejects.toThrow('needs a transaction')

      const served = await payload.findByID({
        collection: 'projects',
        id,
        overrideAccess: true,
      })
      expect(served._status).toBe('published')
      expect((await rows(id)).length).toBeGreaterThan(0)
    })

    it('writes nothing from a snapshot taken before an unpublish', async () => {
      const { guardEmbeddingSource } =
        await import('../src/lib/ai/embeddingSourceGuard')
      const { sql } = await import('@payloadcms/db-postgres')
      const id = await publishedProject('stale', 'staletext')
      const snapshot = await payload.findByID({
        collection: 'projects',
        id,
        draft: false,
        overrideAccess: true,
      })
      const guard = guardEmbeddingSource(
        payload.db.drizzle,
        'projects',
        snapshot as unknown as Record<string, unknown>,
      )
      // The current snapshot passes: Projects have no `published_at` column,
      // and the guard must not ask for one.
      await expect(guard.execute(sql`SELECT 1`)).resolves.toBeDefined()

      await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: { _status: 'draft' },
      })

      await expect(guard.execute(sql`SELECT 1`)).rejects.toThrow(
        'Embedding snapshot changed',
      )
    })

    it('never embeds a project created as a draft', async () => {
      await publishedProject('visible', 'visibletext')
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
      const slugs = visible.docs.map((doc) => doc.slug)
      expect(slugs).not.toContain(`${MARKER}-draft`)
      expect(slugs).toContain(`${MARKER}-visible`)
      expect(visible.docs.every((doc) => doc._status === 'published')).toBe(
        true,
      )
    })

    it('withdraws a project under disableRevalidate, on unpublish and delete', async () => {
      // The flag skips refresh work for trusted server code; it must not
      // leave a withdrawn project retrievable.
      const unpublished = await publishedProject('quiet-unpublish', 'quiettext')
      await payload.update({
        collection: 'projects',
        id: unpublished,
        overrideAccess: true,
        context: { disableRevalidate: true },
        data: { _status: 'draft' },
      })
      expect(await rows(unpublished)).toEqual([])

      const deleted = await publishedProject('quiet-delete', 'quiettext')
      expect((await rows(deleted)).length).toBeGreaterThan(0)
      await payload.delete({
        collection: 'projects',
        id: deleted,
        overrideAccess: true,
        context: { disableRevalidate: true },
      })
      expect(await rows(deleted)).toEqual([])
    })

    it('holds a locked slug through a full unpublish and republish (#581)', async () => {
      const id = await publishedProject('held', 'heldtext')
      await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: { _status: 'draft' },
      })

      // The admin re-derives from the title once nothing is published; the
      // server keeps the slug bpOS already linked.
      const republished = await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: {
          _status: 'published',
          title: `${MARKER} held renamed`,
          slug: `${MARKER}-held-renamed`,
        },
      })
      expect(republished.slug).toBe(`${MARKER}-held`)
    })

    it('keeps a published project’s slug through a rename (#581)', async () => {
      const id = await publishedProject('frozen', 'frozentext')

      const renamed = await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: { title: `${MARKER} renamed`, slug: `${MARKER}-renamed` },
      })
      expect(renamed.slug).toBe(`${MARKER}-frozen`)

      // An explicit unlock is the one way it moves.
      const unlocked = await payload.update({
        collection: 'projects',
        id,
        overrideAccess: true,
        data: { slug: `${MARKER}-renamed`, slugLock: false },
      })
      expect(unlocked.slug).toBe(`${MARKER}-renamed`)
    })
  },
)
