// @vitest-environment node
import { randomUUID } from 'node:crypto'

import type { PostgresAdapter } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  DB_CONNECTION_TIMEOUT_MS,
  releaseOnFailedBegin,
} from '../src/lib/db/poolWaits'

/**
 * Bounded waits for a pooled database connection, on REAL Postgres.
 *
 * @remarks Each guarantee carries its control: the same steps without the
 * setting or guard, which must still wait, or keep the connection. A control
 * that stops failing means the installed driver changed and the code it
 * covers can go. Pools here are the test's own and small; nothing exhausts
 * the one Payload uses.
 */

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-pool-waits-integration'
type Pool = PostgresAdapter['pool']

describe('pool waits integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

/** Whether `work` settles (either way) within `ms`. */
async function settlesWithin(work: Promise<unknown>, ms: number) {
  let timer: NodeJS.Timeout | undefined
  const settled = await Promise.race([
    work.then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    }),
  ])
  clearTimeout(timer)
  return settled
}

describe.skipIf(!connectionString)(
  'bounded pool waits (real Payload, real Postgres)',
  { timeout: 60_000 },
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let db: PostgresAdapter

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config: await config })
      db = payload.db as unknown as PostgresAdapter
    }, 60_000)

    afterAll(async () => {
      await payload?.delete({
        collection: 'users',
        where: { email: { like: `%${MARKER}%` } },
      })
      await payload?.destroy()
    }, 60_000)

    const held = () => db.pool.totalCount - db.pool.idleCount

    /** A pool of this test's own, ended whatever the case did to it. */
    const withPool = async (
      options: Partial<Pool['options']>,
      run: (pool: Pool) => Promise<void>,
    ) => {
      const PoolClass = db.pool.constructor as new (options: object) => Pool
      const pool = new PoolClass({ connectionString, ...options })
      // Ending a pool destroys its sockets, which reports here.
      pool.on('error', () => {})
      const clients = new Set<{ end: () => Promise<void> }>()
      pool.on('connect', (client) => {
        client.on('error', () => {})
        clients.add(client as unknown as { end: () => Promise<void> })
      })
      try {
        await run(pool)
      } finally {
        await Promise.allSettled([...clients].map((client) => client.end()))
        // Not awaited: `end` never resolves on a pool that lost a connection.
        void pool.end()
      }
    }

    /** `max` callers that each hold one connection and then ask for another. */
    const holdAndWait = async (pool: Pool, max: number) => {
      const first = await Promise.all(
        Array.from({ length: max }, () => pool.connect()),
      )
      const work = Promise.allSettled(
        first.map(async (client) => {
          try {
            const second = await pool.connect()
            second.release()
          } finally {
            client.release()
          }
        }),
      )
      return work
    }

    it('configures the pool Payload uses', () => {
      expect(db.pool.options.connectionTimeoutMillis).toBe(
        DB_CONNECTION_TIMEOUT_MS,
      )
    })

    it('ends a full wait with an error and recovers', async () => {
      await withPool({ max: 3, connectionTimeoutMillis: 250 }, async (pool) => {
        let outcome: PromiseSettledResult<void>[] = []
        const work = holdAndWait(pool, 3).then((result) => (outcome = result))
        expect(await settlesWithin(work, 5_000)).toBe(true)
        const failed = outcome.filter((result) => result.status === 'rejected')
        expect(failed.length).toBeGreaterThan(0)
        for (const result of failed)
          expect(String(result.reason)).toMatch(/timeout exceeded/)
        expect((await pool.query('select 1 as one')).rows).toEqual([{ one: 1 }])
        expect(pool.waitingCount).toBe(0)
      })
    })

    it('CONTROL: without a timeout the same wait does not end', async () => {
      await withPool({ max: 3 }, async (pool) => {
        expect(await settlesWithin(holdAndWait(pool, 3), 2_000)).toBe(false)
        expect(pool.waitingCount).toBe(3)
      })
    })

    const failBegin = (pool: Pool) =>
      drizzle({ client: pool }).transaction(async () => {}, {
        isolationLevel: 'not a level' as never,
      })

    it('returns the connection when a transaction cannot begin', async () => {
      await withPool({ max: 1, connectionTimeoutMillis: 250 }, async (pool) => {
        releaseOnFailedBegin(pool)
        releaseOnFailedBegin(pool)
        for (let i = 0; i < 3; i += 1)
          await expect(failBegin(pool)).rejects.toThrow(/begin/i)
        expect((await pool.query('select 1 as one')).rows).toEqual([{ one: 1 }])
        await drizzle({ client: pool }).transaction(async (tx) => {
          await tx.execute('select 1')
        })
        expect(pool.totalCount - pool.idleCount).toBe(0)
      })
    })

    it('CONTROL: without the guard that connection is gone', async () => {
      await withPool({ max: 1, connectionTimeoutMillis: 250 }, async (pool) => {
        await expect(failBegin(pool)).rejects.toThrow(/begin/i)
        await expect(pool.query('select 1')).rejects.toThrow(/timeout exceeded/)
      })
    })

    it('guards the pool Payload uses', async () => {
      const before = held()
      vi.spyOn(payload.logger, 'error').mockImplementation(() => {})
      try {
        for (let i = 0; i < 3; i += 1)
          await expect(
            db.beginTransaction({ isolationLevel: 'not a level' as never }),
          ).rejects.toThrow(/cannot begin transaction/)
      } finally {
        vi.restoreAllMocks()
      }
      await vi.waitFor(() => expect(held()).toBe(before))
    })

    it.each(['commitTransaction', 'rollbackTransaction'] as const)(
      '%s returns the connection of a transaction whose backend died',
      async (end) => {
        const before = held()
        let lost: Promise<void> | undefined
        db.pool.once('acquire', (client) => {
          lost = new Promise((resolve) => client.once('end', resolve))
        })
        const id = (await db.beginTransaction())!
        const { rows } = await db.sessions[id].db.execute(
          'select pg_backend_pid() as pid',
        )
        expect(held()).toBe(before + 1)
        await db.pool.query('select pg_terminate_backend($1)', [rows[0].pid])
        // Without the guard, losing it here is an uncaught exception.
        await lost
        await db[end](id)
        expect(db.sessions[id]).toBeUndefined()
        await vi.waitFor(() => expect(held()).toBe(before))
        await expect(
          payload.count({ collection: 'users' }),
        ).resolves.toBeTruthy()
      },
    )

    describe('a request through the API', () => {
      const address = () => `${MARKER}-${randomUUID()}@example.test`

      const send = async (email: string) => {
        const { handleEndpoints } = await import('payload')
        return handleEndpoints({
          config: payload.config,
          path: '/api/users/forgot-password',
          request: new Request(
            'http://localhost:3000/api/users/forgot-password',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email }),
            },
          ),
        })
      }

      /** The most connections held at once while `run` is the only work. */
      const peak = async (run: () => Promise<unknown>) => {
        const before = held()
        let most = 0
        const onAcquire = () => (most = Math.max(most, held() - before))
        db.pool.on('acquire', onAcquire)
        try {
          await run()
        } finally {
          db.pool.off('acquire', onAcquire)
        }
        await vi.waitFor(() => expect(held()).toBe(before))
        return most
      }

      const withUser = async (run: (email: string) => Promise<void>) => {
        const email = address()
        const user = await payload.create({
          collection: 'users',
          data: { email, name: MARKER, password: randomUUID() },
        })
        try {
          await run(email)
        } finally {
          vi.restoreAllMocks()
          await payload.delete({ collection: 'users', id: user.id })
        }
      }

      const row = async (email: string) => {
        const { docs } = await payload.find({
          collection: 'users',
          where: { email: { equals: email } },
          showHiddenFields: true,
        })
        return docs[0]
      }

      it('uses one connection at a time, and sends one email', async () => {
        await withUser(async (email) => {
          const mail = vi
            .spyOn(payload.email, 'sendEmail')
            .mockResolvedValue(undefined)
          expect(
            await peak(async () => {
              expect((await send(email)).status).toBe(200)
              expect((await send(email)).status).toBe(200)
            }),
          ).toBe(1)
          // Payload's minimum interval between two emails still applies.
          expect(mail).toHaveBeenCalledTimes(1)
          expect((await row(email)).resetPasswordToken).toBeTruthy()
        })
      })

      it('uses one connection for an address with no account', async () => {
        expect(
          await peak(async () => {
            expect((await send(address())).status).toBe(200)
          }),
        ).toBe(1)
      })

      it('CONTROL: without the hook it holds two', async () => {
        const { hooks } = payload.collections.users.config
        const original = hooks.beforeOperation
        hooks.beforeOperation = []
        try {
          expect(await peak(() => send(address()))).toBe(2)
        } finally {
          hooks.beforeOperation = original
        }
      })

      it('recovers from an email failure', async () => {
        await withUser(async (email) => {
          const mail = vi
            .spyOn(payload.email, 'sendEmail')
            .mockRejectedValueOnce(new Error('mail is down'))
            .mockResolvedValue(undefined)
          const sessions = Object.keys(db.sessions).length
          await peak(async () => {
            expect((await send(email)).status).toBe(500)
          })
          expect(Object.keys(db.sessions)).toHaveLength(sessions)
          // The failed attempt does not use up the interval.
          expect((await send(email)).status).toBe(200)
          expect(mail).toHaveBeenCalledTimes(2)
        })
      })

      it('leaves a Local API caller its own transaction', async () => {
        const id = (await db.beginTransaction())!
        try {
          await payload.forgotPassword({
            collection: 'users',
            data: { email: address() },
            disableEmail: true,
            req: { transactionID: id },
          })
          expect(db.sessions[id]).toBeTruthy()
        } finally {
          await db.rollbackTransaction(id)
        }
      })
    })
  },
)
