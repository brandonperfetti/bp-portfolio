// @vitest-environment node
import { createRequire } from 'node:module'

import { sql } from '@payloadcms/db-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * The keyword query's server-side statement timeout, on REAL Postgres (#618
 * review).
 *
 * @remarks `withTimeout` stops the wait, not the statement: a query past it
 * kept its pooled connection until Postgres finished. Retrieval now runs the
 * keyword query through `executeWithStatementTimeout`, which sets a
 * transaction-local `statement_timeout`. Only a database can show that
 * Postgres cancels the statement, that the connection then goes back to the
 * pool, and that the setting does not outlive the transaction.
 *
 * Each case uses a pool of ONE connection, its own, so the next checkout
 * succeeds only if the slow statement gave that connection back. The CONTROL
 * runs the same slow statement without the helper and must still hold the
 * connection; if it stops doing so, the driver changed. No rows are written.
 */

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

import {
  executeWithStatementTimeout,
  withTimeout,
} from '../src/lib/ai/retrieval'

/** `pg` and `drizzle-orm`, resolved through the adapter that ships them. */
const requireFromRoot = createRequire(import.meta.url)
const requireFromAdapter = createRequire(
  requireFromRoot.resolve('@payloadcms/db-postgres'),
)
const { Pool } = requireFromAdapter('pg')
const { drizzle } = requireFromAdapter('drizzle-orm/node-postgres')

const connectionString = process.env.DATABASE_URI

/** The server-side bound under test, scaled down from retrieval's 5 s. */
const STATEMENT_MS = 500

/** The client-side bound, shorter, so the caller gives up first, as in production. */
const CLIENT_MS = 200

/** How long a checkout waits for the pool's one connection. */
const CHECKOUT_MS = 2_000

/** The slow statement: far past every bound above. */
const SLEEP_SECONDS = 6

type Db = Parameters<typeof executeWithStatementTimeout>[0] & {
  execute: (query: unknown) => Promise<{ rows: Record<string, unknown>[] }>
}

interface OnePool {
  end: () => Promise<void>
  totalCount: number
  idleCount: number
}

const pools: OnePool[] = []

/** A drizzle handle over a pool of exactly one connection. */
function onePool(): { pool: OnePool; db: Db } {
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: CHECKOUT_MS,
  }) as OnePool
  pools.push(pool)
  return { pool, db: drizzle(pool) as Db }
}

const slowQuery = () => sql`SELECT pg_sleep(${SLEEP_SECONDS})`

/** An error and each `cause` under it: drizzle wraps the driver's error. */
function causes(error: unknown): { code?: unknown; message?: unknown }[] {
  const chain: { code?: unknown; message?: unknown }[] = []
  let current = error
  while (current && typeof current === 'object' && !chain.includes(current)) {
    chain.push(current)
    current = (current as { cause?: unknown }).cause
  }
  return chain
}

/** The SQLSTATE on a driver error, wherever drizzle put it. */
const sqlState = (error: unknown) =>
  causes(error).find((link) => typeof link.code === 'string')?.code

/** Whether any error in the chain says it timed out. */
const timedOut = (error: unknown) =>
  causes(error).some((link) => /timeout/i.test(String(link.message)))

it('refuses to be skipped in CI', () => {
  if (!process.env.CI) return
  expect(
    connectionString,
    'the e2e job must set DATABASE_URI, or this whole tier silently skips',
  ).toBeTruthy()
})

describe.skipIf(!connectionString)(
  'keyword query statement timeout against real Postgres',
  { timeout: 30_000 },
  () => {
    beforeAll(async () => {
      // Open each pool's connection outside the timed cases: a cold
      // connection in a busy tier takes hundreds of milliseconds.
      for (const { db } of [onePool(), onePool()])
        await db.execute(sql`SELECT 1`)
    })

    afterAll(async () => {
      await Promise.all(pools.map((pool) => pool.end()))
    })

    it('cancels a slow keyword query in Postgres and releases its connection', async () => {
      const { pool, db } = onePool()
      const started = Date.now()
      const statement = executeWithStatementTimeout(
        db,
        slowQuery(),
        STATEMENT_MS,
      )
      // The caller's own bound still fires first, as retrieval's does.
      await expect(
        withTimeout(statement, CLIENT_MS, 'client bound'),
      ).rejects.toThrow('client bound')

      // Postgres cancelled the statement: query_canceled, long before the
      // sleep would have ended.
      const error = await statement.then(
        () => undefined,
        (reason: unknown) => reason,
      )
      expect(sqlState(error)).toBe('57014')
      expect(Date.now() - started).toBeLessThan(SLEEP_SECONDS * 1_000)

      // The pool's only connection is free again: this checkout gets it.
      const { rows } = await db.execute(sql`SHOW statement_timeout`)
      // And the timeout ended with the transaction: nothing leaks to the
      // next user of the connection.
      expect(rows[0]?.statement_timeout).toBe('0')
      expect(pool.totalCount).toBe(1)
      expect(Date.now() - started).toBeLessThan(SLEEP_SECONDS * 1_000)
    })

    it('leaves the session timeout as it was after a keyword query that commits', async () => {
      // The case above ends in a rollback, which undoes even a session-level
      // `set_config(…, false)`. A query that succeeds commits, so only a
      // transaction-local setting ends with it. The connection's own value is
      // set first, at session level, so a leak shows as a change to it.
      const { pool, db } = onePool()
      await db.execute(sql`SET statement_timeout = '3s'`)
      const { rows: before } = await db.execute(sql`SHOW statement_timeout`)
      expect(before[0]?.statement_timeout).toBe('3s')

      const result = (await executeWithStatementTimeout(
        db,
        sql`SELECT 1 AS one`,
        STATEMENT_MS,
      )) as { rows: Record<string, unknown>[] }
      expect(result.rows).toEqual([{ one: 1 }])

      // The pool's only connection, so this is the one the query used.
      const { rows: after } = await db.execute(sql`SHOW statement_timeout`)
      expect(after[0]?.statement_timeout).toBe('3s')
      expect(pool.totalCount).toBe(1)
    })

    it('CONTROL: without it, the slow query keeps its connection past the client bound', async () => {
      const { db } = onePool()
      const statement = db.execute(slowQuery())
      await expect(
        withTimeout(statement, CLIENT_MS, 'client bound'),
      ).rejects.toThrow('client bound')

      // Still running in Postgres, so the next checkout waits and times out.
      const checkout = await db.execute(sql`SELECT 1`).then(
        () => undefined,
        (reason: unknown) => reason,
      )
      expect(checkout).toBeDefined()
      expect(timedOut(checkout)).toBe(true)

      // Let it finish, so the pool can end.
      await statement.catch(() => undefined)
    })
  },
)
