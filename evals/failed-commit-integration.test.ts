// @vitest-environment node
import type { PostgresAdapter } from '@payloadcms/db-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { FAILED_COMMIT_ERROR } from '../src/lib/db/failedCommit'

/**
 * A save whose connection is lost during `COMMIT` is an error, on REAL Postgres
 * (#504). The backend is ended for real, just before the statement is sent.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-failed-commit'

describe('failed commit integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'a commit that fails (real Payload, real Postgres)',
  { timeout: 60_000 },
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let db: PostgresAdapter
    let id: number

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config: await config })
      db = payload.db as unknown as PostgresAdapter
      const doc = await payload.create({
        collection: 'categories',
        data: { title: 'stored', slug: MARKER } as never,
        overrideAccess: true,
      })
      id = doc.id
    }, 60_000)

    afterAll(async () => {
      vi.restoreAllMocks()
      await payload?.delete({
        collection: 'categories',
        where: { slug: { equals: MARKER } },
      })
      await payload?.destroy()
    }, 60_000)

    const held = () => db.pool.totalCount - db.pool.idleCount

    /** Ends the next transaction's backend just before its `COMMIT` is sent. */
    const loseNextCommit = () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
      const begin = db.beginTransaction.bind(db)
      vi.spyOn(db, 'beginTransaction').mockImplementationOnce(
        async (...args) => {
          const key = (await begin(...args))!
          const { db: session, resolve } = db.sessions[key]
          db.sessions[key].resolve = async () => {
            const { rows } = await session.execute(
              'select pg_backend_pid() as pid',
            )
            await db.pool.query('select pg_terminate_backend($1)', [
              rows[0].pid,
            ])
            return resolve()
          }
          return key
        },
      )
    }

    const stored = async () =>
      (await payload.findByID({ collection: 'categories', id })).title

    it('fails a Local API save, keeps the old value and frees the connection', async () => {
      const before = held()
      loseNextCommit()
      await expect(
        payload.update({
          collection: 'categories',
          id,
          data: { title: 'lost' },
        }),
      ).rejects.toThrow(FAILED_COMMIT_ERROR)
      expect(payload.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          msg: expect.stringContaining('failed to commit'),
        }),
      )
      vi.restoreAllMocks()
      expect(await stored()).toBe('stored')
      await vi.waitFor(() => expect(held()).toBe(before))
    })

    it('answers a REST save with 503 and the reason', async () => {
      const email = `${MARKER}@example.test`
      const password = 'not-a-real-password'
      const user = await payload.create({
        collection: 'users',
        data: { email, password } as never,
      })
      try {
        const { token } = await payload.login({
          collection: 'users',
          data: { email, password },
        })
        const { handleEndpoints } = await import('payload')
        const save = () =>
          handleEndpoints({
            config: payload.config,
            path: `/api/categories/${id}`,
            request: new Request(`http://localhost:3000/api/categories/${id}`, {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `JWT ${token}`,
              },
              body: JSON.stringify({ title: 'lost' }),
            }),
          })
        loseNextCommit()
        const response = await save()
        vi.restoreAllMocks()
        expect(response.status).toBe(503)
        expect(await response.text()).toContain(FAILED_COMMIT_ERROR)
        expect(await stored()).toBe('stored')

        const again = await save()
        expect(again.status).toBe(200)
        expect(await stored()).toBe('lost')
      } finally {
        vi.restoreAllMocks()
        await payload.delete({ collection: 'users', id: user.id })
        await payload.update({
          collection: 'categories',
          id,
          data: { title: 'stored' },
        })
      }
    })

    it('still reports it after the adapter connects again', async () => {
      await db.connect!()
      await db.connect!()
      loseNextCommit()
      await expect(
        payload.update({
          collection: 'categories',
          id,
          data: { title: 'lost' },
        }),
      ).rejects.toThrow(FAILED_COMMIT_ERROR)
      vi.restoreAllMocks()
      expect(await stored()).toBe('stored')
    })

    it('returns the document of a commit that succeeds', async () => {
      const doc = await payload.update({
        collection: 'categories',
        id,
        data: { title: 'stored' },
      })
      expect(doc.title).toBe('stored')
      expect(await stored()).toBe('stored')
    })

    // A commit that was stored, and whose answer was not delivered, is an error
    // to the writer as well; the Corvus refresh asks PostgreSQL instead.
    it.each([
      ['runs for a commit that was stored', true],
      ['is skipped for one that was lost', false],
    ])('the queued Corvus refresh %s', async (_name, wasStored) => {
      const { createLocalReq } = await import('payload')
      const { queueCorvusAfterCommit } =
        await import('../src/hooks/corvusAfterCommit')
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
      try {
        const req = await createLocalReq({}, payload)
        const key = (await db.beginTransaction())!
        req.transactionID = key
        const refresh = vi.fn(async () => {})
        await queueCorvusAfterCommit(req, MARKER, refresh)
        const session = db.sessions[key].db
        const { rows } = await session.execute('select pg_backend_pid() as pid')
        if (wasStored) await session.execute('commit')
        await db.pool.query('select pg_terminate_backend($1)', [rows[0].pid])
        await expect(db.commitTransaction(key)).rejects.toThrow(
          FAILED_COMMIT_ERROR,
        )
        expect(refresh).toHaveBeenCalledTimes(wasStored ? 1 : 0)
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('does not report a rollback', async () => {
      const key = (await db.beginTransaction())!
      await expect(db.rollbackTransaction(key)).resolves.toBeUndefined()
      await expect(db.commitTransaction(key)).resolves.toBeUndefined()
    })

    it('CONTROL: the adapter alone reports that commit as done', async () => {
      const { postgresAdapter } = await import('@payloadcms/db-postgres')
      const { buildConfig, getPayload } = await import('payload')
      const { releaseOnFailedBegin } = await import('../src/lib/db/poolWaits')
      const bare = await getPayload({
        key: MARKER,
        config: buildConfig({
          secret: 'not-a-real-secret',
          collections: [],
          db: postgresAdapter({
            pool: { connectionString },
            push: false,
          }),
        }),
      })
      const adapter = bare.db as unknown as PostgresAdapter
      releaseOnFailedBegin(adapter.pool)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const key = (await adapter.beginTransaction())!
        const { rows } = await adapter.sessions[key].db.execute(
          'select pg_backend_pid() as pid',
        )
        await adapter.pool.query('select pg_terminate_backend($1)', [
          rows[0].pid,
        ])
        await expect(adapter.commitTransaction(key)).resolves.toBeUndefined()
      } finally {
        vi.restoreAllMocks()
        await bare.destroy()
      }
    })
  },
)
