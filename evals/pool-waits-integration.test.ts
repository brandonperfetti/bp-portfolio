// @vitest-environment node
import { randomUUID } from 'node:crypto'

import type { PostgresAdapter } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { rememberReplacedReset } from '../src/collections/Users/hooks/keepEarlierResetLink'
import { FAILED_COMMIT_ERROR } from '../src/lib/db/failedCommit'
import {
  DB_CONNECTION_TIMEOUT_MS,
  releaseOnFailedBegin,
} from '../src/lib/db/poolWaits'

/**
 * Bounded waits for a pooled database connection, on REAL Postgres.
 *
 * @remarks The cases named CONTROL repeat the one before them without the
 * setting, guard or hook, and must still wait, or keep the connection. One
 * that stops doing so means the installed driver changed and the code it
 * covers can go. Pools here are the test's own and small; nothing exhausts
 * the one Payload uses.
 */

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-pool-waits-integration'
type Pool = PostgresAdapter['pool']

/**
 * The timeout of the pools below. It also covers opening a connection, which
 * takes hundreds of milliseconds when the tier's files run in parallel.
 */
const OWN_TIMEOUT_MS = 3_000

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
      await withPool(
        { max: 3, connectionTimeoutMillis: OWN_TIMEOUT_MS },
        async (pool) => {
          let outcome: PromiseSettledResult<void>[] = []
          const work = holdAndWait(pool, 3).then((result) => (outcome = result))
          expect(await settlesWithin(work, 3 * OWN_TIMEOUT_MS)).toBe(true)
          const failed = outcome.filter(
            (result) => result.status === 'rejected',
          )
          expect(failed.length).toBeGreaterThan(0)
          for (const result of failed)
            expect(String(result.reason)).toMatch(/timeout exceeded/)
          expect((await pool.query('select 1 as one')).rows).toEqual([
            { one: 1 },
          ])
          expect(pool.waitingCount).toBe(0)
        },
      )
    })

    it('CONTROL: without a timeout the same wait does not end', async () => {
      await withPool({ max: 3 }, async (pool) => {
        expect(
          await settlesWithin(holdAndWait(pool, 3), 2 * OWN_TIMEOUT_MS),
        ).toBe(false)
        expect(pool.waitingCount).toBe(3)
      })
    })

    const failBegin = (pool: Pool) =>
      drizzle({ client: pool }).transaction(async () => {}, {
        isolationLevel: 'not a level' as never,
      })

    it('returns the connection when a transaction cannot begin', async () => {
      await withPool(
        { max: 1, connectionTimeoutMillis: OWN_TIMEOUT_MS },
        async (pool) => {
          releaseOnFailedBegin(pool)
          releaseOnFailedBegin(pool)
          for (let i = 0; i < 3; i += 1)
            await expect(failBegin(pool)).rejects.toThrow(/begin/i)
          expect((await pool.query('select 1 as one')).rows).toEqual([
            { one: 1 },
          ])
          await drizzle({ client: pool }).transaction(async (tx) => {
            await tx.execute('select 1')
          })
          expect(pool.totalCount - pool.idleCount).toBe(0)
        },
      )
    })

    it('releases once after a checkout that ran no statement', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (error: unknown) => unhandled.push(error)
      process.on('unhandledRejection', onUnhandled)
      try {
        await withPool(
          { max: 1, connectionTimeoutMillis: OWN_TIMEOUT_MS },
          async (pool) => {
            releaseOnFailedBegin(pool)
            const idle = await pool.connect()
            const query = idle.query
            idle.release()
            expect(idle.query).not.toBe(query)
            await expect(failBegin(pool)).rejects.toThrow(/begin/i)
            await new Promise((resolve) => setImmediate(resolve))
            expect(unhandled).toEqual([])
            expect(pool.totalCount - pool.idleCount).toBe(0)
          },
        )
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('gives a caller that also releases the error of its begin', async () => {
      await withPool(
        { max: 1, connectionTimeoutMillis: OWN_TIMEOUT_MS },
        async (pool) => {
          releaseOnFailedBegin(pool)
          const client = await pool.connect()
          const work = async () => {
            try {
              await client.query('begin isolation level nonsense')
            } finally {
              client.release()
            }
          }
          await expect(work()).rejects.toThrow(/syntax error/)
          expect(pool.totalCount).toBe(0)
          expect((await pool.query('select 1 as one')).rows).toEqual([
            { one: 1 },
          ])
        },
      )
    })

    it('survives the loss of an idle connection', async () => {
      const other = await db.pool.connect()
      const client = await db.pool.connect()
      const { rows } = await client.query('select pg_backend_pid() as pid')
      const lost = new Promise((resolve) => client.once('end', resolve))
      client.release()
      await other.query('select pg_terminate_backend($1)', [rows[0].pid])
      other.release()
      // Unhandled, the report of this loss fails the whole run.
      await lost
      await expect(payload.count({ collection: 'users' })).resolves.toBeTruthy()
    })

    it('CONTROL: without the guard that connection is gone', async () => {
      await withPool(
        { max: 1, connectionTimeoutMillis: OWN_TIMEOUT_MS },
        async (pool) => {
          await expect(failBegin(pool)).rejects.toThrow(/begin/i)
          await expect(pool.query('select 1')).rejects.toThrow(
            /timeout exceeded/,
          )
        },
      )
    })

    it('guards the pool of a retry after a first connection that failed', async () => {
      const { createLocalReq, getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      const { queueCorvusAfterCommit } =
        await import('../src/hooks/corvusAfterCommit')
      const real = await config
      let attempts = 0
      const onInit = vi.fn()
      const options = {
        key: MARKER,
        config: {
          ...real,
          onInit,
          db: {
            ...real.db,
            init: (args: Parameters<typeof real.db.init>[0]) => {
              const adapter = real.db.init(args) as unknown as PostgresAdapter
              attempts += 1
              if (attempts === 1) {
                // Payload rejects this one with nothing listening.
                void Promise.resolve(adapter.initializing).catch(() => {})
                adapter.poolOptions = {
                  ...adapter.poolOptions,
                  connectionString: 'postgres://nobody@127.0.0.1:1/none',
                }
              }
              return adapter
            },
          },
        },
      }
      await expect(getPayload(options as never)).rejects.toThrow(
        /cannot connect/,
      )
      const retried = await getPayload(options as never)
      const logged = vi
        .spyOn(retried.logger, 'error')
        .mockImplementation(() => {})
      try {
        const { pool } = retried.db as unknown as PostgresAdapter
        const before = pool.totalCount - pool.idleCount
        await expect(
          retried.db.beginTransaction({ isolationLevel: 'no level' as never }),
        ).rejects.toThrow(/cannot begin transaction/)
        expect(pool.totalCount - pool.idleCount).toBe(before)

        // The refresh hook is installed the same way.
        const req = await createLocalReq({}, retried)
        req.transactionID = (await retried.db.beginTransaction())!
        try {
          await expect(
            queueCorvusAfterCommit(req, MARKER, async () => {}),
          ).resolves.toBe(true)
        } finally {
          await retried.db.rollbackTransaction(req.transactionID)
        }
        expect(attempts).toBe(2)
        // Payload runs `onInit` on this retry as well; it installs nothing.
        expect(onInit).toHaveBeenCalledTimes(1)
        expect(pool.listenerCount('error')).toBe(1)
      } finally {
        logged.mockRestore()
        await retried.destroy()
      }
    })

    it('installs on the first connect, with no onInit, and once per pool', async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      const first = await getPayload({
        config,
        disableOnInit: true,
        key: `${MARKER}-first`,
      })
      try {
        const adapter = first.db as unknown as PostgresAdapter
        const { commitTransaction, pool } = adapter
        const { connect } = pool
        expect(pool.listenerCount('error')).toBe(1)
        expect(connect).not.toBe(Object.getPrototypeOf(pool).connect)

        await adapter.connect!()
        expect(adapter.pool).toBe(pool)
        expect(pool.listenerCount('error')).toBe(1)
        expect(pool.connect).toBe(connect)
        expect(adapter.commitTransaction).toBe(commitTransaction)
      } finally {
        await first.destroy()
      }
    })

    it('stops a migration whose connection is lost', async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      vi.stubEnv('PAYLOAD_MIGRATING', 'true')
      let migrating: typeof payload | undefined
      try {
        migrating = await getPayload({ config, key: `${MARKER}-migrating` })
        const adapter = migrating.db as unknown as PostgresAdapter
        const { pool } = adapter
        await adapter.connect!()
        expect(adapter.pool).toBe(pool)
        expect(pool.listenerCount('acquire')).toBe(1)
        // With a listener, a lost connection would not stop the migration.
        expect(pool.listenerCount('error')).toBe(0)
        expect(db.pool.listenerCount('error')).toBe(1)
        // The connection the adapter opened first, which has a listener of its
        // own, and a second one: both stop the process.
        const clients = [await pool.connect(), await pool.connect()]
        try {
          for (const client of clients)
            expect(() => client.emit('error', new Error('lost'))).toThrow(
              'lost',
            )
        } finally {
          for (const client of clients) client.release()
        }
      } finally {
        vi.unstubAllEnvs()
        await migrating?.destroy()
      }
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
        // Without the guard, losing it here is an uncaught exception.
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          await db.pool.query('select pg_terminate_backend($1)', [rows[0].pid])
          await lost
          expect(logged).toHaveBeenCalledWith(
            expect.stringContaining('lost a database connection'),
            expect.any(String),
          )
        } finally {
          logged.mockRestore()
        }
        const ended = db[end](id)
        if (end === 'commitTransaction')
          await expect(ended).rejects.toThrow(FAILED_COMMIT_ERROR)
        else await ended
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
          const before = held()
          let heldDuringEmail: number | undefined
          const mail = vi
            .spyOn(payload.email, 'sendEmail')
            .mockImplementation(async () => {
              heldDuringEmail = held() - before
            })
          expect(
            await peak(async () => {
              expect((await send(email)).status).toBe(200)
              expect((await send(email)).status).toBe(200)
            }),
          ).toBe(1)
          // Payload's minimum interval between two emails still applies.
          expect(mail).toHaveBeenCalledTimes(1)
          expect(heldDuringEmail).toBe(0)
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
          expect((await row(email)).resetPasswordToken).toBeTruthy()
          // The failed attempt does not use up the interval.
          expect((await send(email)).status).toBe(200)
          expect(mail).toHaveBeenCalledTimes(2)
        })
      })

      /** Let the next request past Payload's minimum email interval. */
      const passInterval = (email: string) =>
        db.pool.query(
          'update users set reset_password_requested_at = null where email = $1',
          [email],
        )

      /** Ask for a link that is sent, then a second whose email fails. */
      const failRepeat = async (email: string) => {
        vi.spyOn(payload.email, 'sendEmail')
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('mail is down'))
        expect((await send(email)).status).toBe(200)
        const earlier = await row(email)
        expect(earlier.resetPasswordToken).toBeTruthy()
        await passInterval(email)
        const most = await peak(async () => {
          expect((await send(email)).status).toBe(500)
        })
        return { earlier, most }
      }

      it('keeps the earlier link when a repeat email fails (#505)', async () => {
        await withUser(async (email) => {
          const { earlier, most } = await failRepeat(email)
          expect(most).toBe(1)
          const after = await row(email)
          expect(after.resetPasswordToken).toBe(earlier.resetPasswordToken)
          expect(after.resetPasswordExpiration).toBe(
            earlier.resetPasswordExpiration,
          )
          // The earlier link still sets a password that signs in.
          const password = randomUUID()
          await payload.resetPassword({
            collection: 'users',
            data: { password, token: earlier.resetPasswordToken! },
            overrideAccess: true,
          })
          const { user } = await payload.login({
            collection: 'users',
            data: { email, password },
          })
          expect(user?.email).toBe(email)
        })
      })

      it('keeps the earlier link when a repeat email fails over GraphQL', async () => {
        const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
        const post = GRAPHQL_POST(Promise.resolve(payload.config))
        await withUser(async (email) => {
          vi.spyOn(payload.email, 'sendEmail')
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('mail is down'))
          expect((await send(email)).status).toBe(200)
          const earlier = await row(email)
          await passInterval(email)
          // One connection at a time: the transaction was released, so the
          // restore, not Payload's rollback, is what keeps the earlier link.
          const most = await peak(async () => {
            const response = await post(
              new Request('http://localhost:3000/api/graphql', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  query: `mutation { forgotPasswordUser(email: "${email}") }`,
                }),
              }),
            )
            expect((await response.json()).errors).toBeTruthy()
          })
          expect(most).toBe(1)
          expect((await row(email)).resetPasswordToken).toBe(
            earlier.resetPasswordToken,
          )
        })
      })

      it('CONTROL: without the restore the earlier link stops working', async () => {
        const { hooks } = payload.collections.users.config
        const original = hooks.beforeChange
        hooks.beforeChange = original.filter(
          (hook) => hook !== rememberReplacedReset,
        )
        try {
          await withUser(async (email) => {
            const { earlier } = await failRepeat(email)
            expect((await row(email)).resetPasswordToken).not.toBe(
              earlier.resetPasswordToken,
            )
          })
        } finally {
          hooks.beforeChange = original
        }
      })

      it('replaces an earlier link that has expired', async () => {
        await withUser(async (email) => {
          vi.spyOn(payload.email, 'sendEmail')
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('mail is down'))
          expect((await send(email)).status).toBe(200)
          const earlier = await row(email)
          await db.pool.query(
            `update users set reset_password_requested_at = null,
               reset_password_expiration = now() - interval '1 minute'
             where email = $1`,
            [email],
          )
          expect((await send(email)).status).toBe(500)
          expect((await row(email)).resetPasswordToken).not.toBe(
            earlier.resetPasswordToken,
          )
        })
      })

      it('keeps the minimum interval after a repeat email fails', async () => {
        await withUser(async (email) => {
          await failRepeat(email)
          const mail = vi
            .spyOn(payload.email, 'sendEmail')
            .mockResolvedValue(undefined)
          mail.mockClear()
          // The failed attempt does not use up the interval...
          expect((await send(email)).status).toBe(200)
          // ...and the email it then sends does.
          expect((await send(email)).status).toBe(200)
          expect(mail).toHaveBeenCalledTimes(1)
        })
      })

      it.each(['local', 'REST', 'GraphQL'] as const)(
        'leaves a Local API caller its own transaction (%s request)',
        async (payloadAPI) => {
          const id = (await db.beginTransaction())!
          try {
            await payload.forgotPassword({
              collection: 'users',
              data: { email: address() },
              disableEmail: true,
              req: { payloadAPI, transactionID: id },
            })
            expect(db.sessions[id]).toBeTruthy()
          } finally {
            await db.rollbackTransaction(id)
          }
        },
      )

      it.each(['REST', 'GraphQL'] as const)(
        'never commits work already in a %s transaction',
        async (payloadAPI) => {
          const { createLocalReq, forgotPasswordOperation } =
            await import('payload')
          const name = `${MARKER}-${randomUUID()}`
          const id = (await db.beginTransaction())!
          try {
            const req = await createLocalReq(
              { req: { payloadAPI, transactionID: id } },
              payload,
            )
            await payload.create({
              collection: 'tags',
              data: { slug: name, title: name },
              req,
            })
            await forgotPasswordOperation({
              collection: payload.collections.users,
              data: { email: address() } as never,
              req,
            })
            expect(db.sessions[id]).toBeTruthy()
          } finally {
            await db.rollbackTransaction(id)
            // Counts what outlived the rollback, and leaves none behind.
            const { rowCount } = await db.pool.query(
              'delete from tags where slug = $1',
              [name],
            )
            expect(rowCount).toBe(0)
          }
        },
      )

      it('holds one connection at a time over GraphQL', async () => {
        const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
        const post = GRAPHQL_POST(Promise.resolve(payload.config))
        const most = await peak(async () => {
          const response = await post(
            new Request('http://localhost:3000/api/graphql', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                query: `mutation {
                  a: forgotPasswordUser(email: "${address()}")
                  b: forgotPasswordUser(email: "${address()}")
                }`,
              }),
            }),
          )
          expect((await response.json()).data).toEqual({ a: true, b: true })
        })
        expect(most).toBe(1)
      })
    })
  },
)
