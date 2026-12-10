// @vitest-environment node
import { pbkdf2Sync, randomUUID } from 'node:crypto'

import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Payload } from 'payload'

import { ACCOUNT_CHANGED_ERROR } from '../src/access/guardAccounts'
import { POST_GONE_ERROR } from '../src/access/guardScheduling'
import { lockPostUpdate } from '../src/access/postWrites'
import { createFixturePost } from './fixtures/payload-fixtures'

/**
 * The guards around the database adapter, and what one staff account can and
 * cannot do beside another, against the real config, Postgres and endpoints.
 *
 * @remarks Requests go through `handleEndpoints`, the dispatcher the `[...slug]`
 * route handler awaits, with a token from a real login or a real MCP key. The
 * `payload` under test connected on a retry, after a first connection that
 * failed, which is where `onInit` would not have run.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-adapter-guards'
const RETRIED = `${MARKER}-retried`
const FUTURE = '2099-01-01T12:00:00.000Z'

const content = (text: string) => ({
  root: {
    type: 'root',
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
    children: [
      {
        type: 'paragraph',
        version: 1,
        direction: 'ltr',
        format: '',
        indent: 0,
        textFormat: 0,
        children: [
          {
            type: 'text',
            version: 1,
            detail: 0,
            format: 0,
            mode: 'normal',
            style: '',
            text,
          },
        ],
      },
    ],
  },
})

/** Each wrapped method, and how many guards wrap it. */
const WRAPPED_ONCE = { create: 1, deleteVersions: 1, updateOne: 1 }

/** Count the wraps of an adapter's methods from here on. */
const countWraps = (adapter: object): typeof WRAPPED_ONCE => {
  const methods = adapter as Record<string, unknown>
  const counts = { create: 0, deleteVersions: 0, updateOne: 0 }
  for (const name of Object.keys(counts) as (keyof typeof counts)[]) {
    let method = methods[name]
    Object.defineProperty(adapter, name, {
      get: () => method,
      set: (wrapped) => {
        method = wrapped
        counts[name] += 1
      },
    })
  }
  return counts
}

type Config = Awaited<typeof import('../src/payload.config').default>
type Reply = { status: number; text: string; json: Record<string, unknown> }
type Row = Record<string, unknown>

describe('adapter guards integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'the guards around the adapter (real Payload, real Postgres)',
  { timeout: 60_000 },
  () => {
    let config: Config
    let payload: Payload
    let handleEndpoints: typeof import('payload').handleEndpoints
    let attempts = 0
    /** The assignments to the failed adapter, and to the retried one. */
    const wraps: (typeof WRAPPED_ONCE)[] = []

    const password = randomUUID()
    const ids: Record<string, number> = {}
    const auth: Record<string, string> = {}
    const key = randomUUID()
    let sequence = 0
    const slug = (name: string) => `${MARKER}-${name}-${(sequence += 1)}`

    const adapter = () => payload.db as unknown as PostgresAdapter
    const rows = async (query: ReturnType<typeof sql>): Promise<Row[]> =>
      (await adapter().drizzle.execute(query)).rows as Row[]
    /** Commit what `work` did, or let go of every row it holds when it fails. */
    const inTransaction = async <T>(
      work: (transactionID: string) => Promise<T>,
    ): Promise<T> => {
      const transactionID = (await payload.db.beginTransaction()) as string
      try {
        const result = await work(transactionID)
        await payload.db.commitTransaction(transactionID)
        return result
      } catch (error) {
        await payload.db.rollbackTransaction(transactionID)
        throw error
      }
    }
    /** The connections that wait for a lock this transaction holds. */
    const someoneWaitsFor = async (
      transactionID: string,
      answered?: () => boolean,
    ): Promise<number[] | null> => {
      const holder = await adapter().sessions[transactionID].db.execute(
        sql`SELECT pg_backend_pid() AS pid`,
      )
      const pid = Number(holder.rows[0].pid)
      for (let tries = 0; tries < 100; tries += 1) {
        const waiting = await rows(
          sql`SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`,
        )
        if (waiting.length > 0) return waiting.map((row) => Number(row.pid))
        if (answered?.()) return null
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      throw new Error('nothing waited for a lock this transaction holds')
    }
    /**
     * Hold `lock` in a transaction of its own and start `write`. Reports whether
     * `write` waited for it, whether it held the advisory lock `queue` while it
     * waited, and what it answered once the lock was let go. `meanwhile` is
     * run by the holder while `write` waits: it fails if `write` is in its way.
     */
    const holding = async <T>(
      lock: ReturnType<typeof sql>,
      write: () => Promise<T>,
      queue?: [number, number],
      meanwhile?: (run: typeof rows, waiters: number[]) => Promise<unknown>,
    ): Promise<{ blocked: boolean; queued: boolean; outcome: T }> => {
      const holder = (await payload.db.beginTransaction()) as string
      let answered = false
      let pending: Promise<PromiseSettledResult<T>> | undefined
      let waiters: number[] | null = null
      let queued = false
      try {
        await adapter().sessions[holder].db.execute(lock)
        pending = write().then(
          (value) => ({ status: 'fulfilled', value }) as const,
          (reason: unknown) => ({ status: 'rejected', reason }) as const,
        )
        void pending.then(() => (answered = true))
        waiters = await someoneWaitsFor(holder, () => answered)
        if (waiters && queue) {
          const held = await rows(sql`SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND granted
              AND classid = ${queue[0]} AND objid = ${queue[1]}
              AND pid = ANY(${`{${waiters.join(',')}}`}::int[])`)
          queued = held.length > 0
        }
        if (waiters && meanwhile) {
          const { db } = adapter().sessions[holder]
          await db.execute(sql`SET LOCAL lock_timeout = '2s'`)
          await meanwhile(
            async (query) => (await db.execute(query)).rows as Row[],
            waiters,
          )
        }
      } finally {
        await payload.db.rollbackTransaction(holder)
        // Also when a check above failed: nothing may write in the next test.
        await pending
      }
      const result = await pending!
      if (result.status === 'rejected') throw result.reason
      return { blocked: waiters !== null, queued, outcome: result.value }
    }
    /**
     * Run `other` against the rows `work` holds, once `work` has them, and
     * return its outcome after the transaction ends.
     */
    const race = async <T>(
      work: (transactionID: string) => Promise<unknown>,
      other: () => Promise<T>,
    ): Promise<T> => {
      let started: Promise<PromiseSettledResult<T>[]> | undefined
      try {
        await inTransaction(async (transactionID) => {
          await work(transactionID)
          started = Promise.allSettled([other()])
          await someoneWaitsFor(transactionID)
        })
      } finally {
        await started
      }
      const [outcome] = await started!
      if (outcome.status === 'rejected') throw outcome.reason
      return outcome.value
    }
    const open = () => Object.keys(adapter().sessions)

    const request = async (
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: unknown,
    ): Promise<Reply> => {
      const response = await handleEndpoints({
        config,
        path: `/api${path.split('?')[0]}`,
        payloadInstanceCacheKey: RETRIED,
        request: new Request(`http://localhost:3000/api${path}`, {
          method,
          headers: {
            ...headers,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      })
      const text = await response.text()
      let json: Record<string, unknown> = {}
      try {
        json = JSON.parse(text) as Record<string, unknown>
      } catch {
        // Not JSON: the assertions on `text` say what it was.
      }
      return { status: response.status, text, json }
    }
    const call = (
      method: string,
      path: string,
      as: string | null,
      body?: unknown,
    ) => request(method, path, as ? { Authorization: auth[as] } : {}, body)
    const mcp = (calls: [string, Record<string, unknown>][]) => {
      const messages = calls.map(([name, args], index) => ({
        id: index + 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { arguments: args, name },
      }))
      return request(
        'POST',
        '/mcp',
        {
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${key}`,
        },
        messages.length === 1 ? messages[0] : messages,
      )
    }
    const refused = (reply: Reply) =>
      expect([401, 403], reply.text).toContain(reply.status)

    const draftPost = async () =>
      (
        await createFixturePost(payload, {
          data: {
            title: `${MARKER} draft`,
            slug: slug('draft'),
            content: content('draft'),
            _status: 'draft',
          },
        })
      ).id as number
    const postRow = async (id: number) =>
      (
        await rows(
          sql`SELECT title, _status AS status FROM posts WHERE id = ${id}`,
        )
      )[0]
    const draftSave = (
      id: number,
      transactionID: string,
      title = `${MARKER} saved`,
    ) =>
      payload.update({
        collection: 'posts',
        id,
        draft: true,
        data: { title },
        req: { transactionID } as never,
      })
    const schedule = (id: number, req?: never) =>
      payload.jobs.queue({
        task: 'schedulePublish',
        waitUntil: new Date(FUTURE),
        input: {
          type: 'publish',
          doc: { relationTo: 'posts', value: id },
        } as never,
        req,
      })
    /** The scheduled publishes of posts: a page can have the same id. */
    const ofPosts = sql`task_slug = 'schedulePublish' AND input->'doc'->>'relationTo' = 'posts'`
    const jobs = (id: number) =>
      rows(
        sql`SELECT id FROM payload_jobs WHERE ${ofPosts} AND input->'doc'->>'value' = ${String(id)}`,
      )

    const account = async (name: string) => {
      const { email, id } = await payload.create({
        collection: 'users',
        overrideAccess: true,
        data: {
          email: `${slug(name)}@example.test`,
          name: MARKER,
          password,
        },
      })
      const credentials = { email, password }
      const login = await call('POST', '/users/login', null, credentials)
      expect(login.status, login.text).toBe(200)
      ids[name] = id
      auth[name] = `JWT ${String(login.json.token)}`
      return { credentials, id }
    }

    const cleanup = async () => {
      const like = `${MARKER}%`
      await rows(
        sql`DELETE FROM payload_jobs WHERE input->'doc'->>'relationTo' = 'posts' AND input->'doc'->>'value' IN (SELECT id::text FROM posts WHERE slug LIKE ${like})`,
      )
      for (const collection of ['posts', 'tags'] as const) {
        await payload.delete({
          collection,
          where: { slug: { like: MARKER } },
          overrideAccess: true,
        })
      }
      await rows(
        sql`DELETE FROM payload_mcp_api_keys WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${like})`,
      )
      await payload.delete({
        collection: 'users',
        where: { email: { like: MARKER } },
        overrideAccess: true,
      })
    }

    beforeAll(async () => {
      const core = await import('payload')
      handleEndpoints = core.handleEndpoints
      config = await (await import('../src/payload.config')).default

      const retrying = {
        key: RETRIED,
        config: {
          ...config,
          db: {
            ...config.db,
            init: (args: Parameters<typeof config.db.init>[0]) => {
              const made = config.db.init(args) as unknown as PostgresAdapter
              attempts += 1
              wraps.push(countWraps(made))
              if (attempts === 1) {
                // Payload rejects this one with nothing listening.
                void Promise.resolve(made.initializing).catch(() => {})
                made.poolOptions = {
                  ...made.poolOptions,
                  connectionString: 'postgres://nobody@127.0.0.1:1/none',
                }
              }
              return made
            },
          },
        },
      }
      await expect(core.getPayload(retrying as never)).rejects.toThrow(
        /cannot connect/,
      )
      payload = await core.getPayload(retrying as never)
      await cleanup()
      await account('staff')
      await account('colleague')
      await payload.create({
        collection: 'payload-mcp-api-keys',
        overrideAccess: true,
        data: {
          apiKey: key,
          enableAPIKey: true,
          label: MARKER,
          user: ids.staff,
          posts: { create: true, delete: true, find: true, update: true },
        } as never,
      })
    }, 120_000)

    afterAll(async () => {
      try {
        if (payload) await cleanup()
      } finally {
        await payload?.db?.destroy?.()
      }
    }, 60_000)

    describe('are installed on every connect', () => {
      it('once each, on the adapter of a retry', () => {
        expect(attempts).toBe(2)
        expect(wraps[0]).toEqual({ create: 0, deleteVersions: 0, updateOne: 0 })
        expect(wraps[1]).toEqual(WRAPPED_ONCE)
      })

      it('once each on a first connection, and no more after a reconnect', async () => {
        const { getPayload } = await import('payload')
        let counts: typeof WRAPPED_ONCE | undefined
        const first = await getPayload({
          config: {
            ...config,
            db: {
              ...config.db,
              init: (args: Parameters<typeof config.db.init>[0]) => {
                const made = config.db.init(args)
                counts = countWraps(made)
                return made
              },
            },
          } as never,
          key: `${MARKER}-first`,
        })
        try {
          expect(counts).toEqual(WRAPPED_ONCE)
          await first.db.connect!()
          expect(counts).toEqual(WRAPPED_ONCE)
        } finally {
          await first.db.destroy?.()
        }
      })

      it('in a migration too, and a failed install fails the connection', async () => {
        const { getPayload } = await import('payload')
        vi.stubEnv('PAYLOAD_MIGRATING', 'true')
        let counts: typeof WRAPPED_ONCE | undefined
        let migrating: Payload | undefined
        let broken: Payload['db'] | undefined
        const withInit = (change: (made: Payload['db']) => void) => ({
          ...config,
          db: {
            ...config.db,
            init: (args: Parameters<typeof config.db.init>[0]) => {
              const made = config.db.init(args) as unknown as Payload['db']
              change(made)
              return made
            },
          },
        })
        try {
          migrating = await getPayload({
            config: withInit((made) => (counts = countWraps(made))) as never,
            key: `${MARKER}-migrating`,
          })
          expect(counts).toEqual(WRAPPED_ONCE)
          await expect(
            getPayload({
              config: withInit((made) => {
                broken = made
                Object.defineProperty(made, 'deleteVersions', {
                  get: () => {
                    throw new Error('no deleteVersions')
                  },
                })
              }) as never,
              key: `${MARKER}-broken`,
            }),
          ).rejects.toThrow('no deleteVersions')
        } finally {
          vi.unstubAllEnvs()
          await migrating?.db.destroy?.()
          await broken?.destroy?.()
        }
      })
    })

    describe('what changed on an account is not undone by a request already running', () => {
      type Raced = Awaited<ReturnType<typeof account>>
      const stored = (id: number) =>
        rows(sql`SELECT hash, email FROM users WHERE id = ${id}`)
      const draft = () =>
        call('POST', '/posts?draft=true', 'raced', {
          title: `${MARKER} raced`,
          slug: slug('raced'),
          content: content('raced'),
        })
      const REQUESTS: [string, (raced: Raced) => Promise<Reply>][] = [
        [
          'login',
          ({ credentials }) => call('POST', '/users/login', null, credentials),
        ],
        ['refresh', () => call('POST', '/users/refresh-token', 'raced')],
        ['logout', () => call('POST', '/users/logout', 'raced')],
        [
          'logout of every session',
          () => call('POST', '/users/logout?allSessions=true', 'raced'),
        ],
        [
          'forgot password',
          ({ credentials: { email } }) =>
            call('POST', '/users/forgot-password', null, { email }),
        ],
        [
          'save',
          ({ id }) =>
            call('PATCH', `/users/${id}`, 'raced', { name: `${MARKER} new` }),
        ],
        [
          'password change',
          ({ id }) =>
            call('PATCH', `/users/${id}`, 'raced', { password: randomUUID() }),
        ],
      ]
      const CHANGES: [string, (id: number) => ReturnType<typeof sql>][] = [
        ['deleted', (id) => sql`DELETE FROM users WHERE id = ${id}`],
        [
          'email changed',
          (id) =>
            sql`UPDATE users SET email = ${`${MARKER}-${id}@example.test`} WHERE id = ${id}`,
        ],
        [
          'password changed',
          (id) =>
            sql`UPDATE users SET hash = 'changed', salt = 'changed' WHERE id = ${id}`,
        ],
      ]
      it.each(
        REQUESTS.flatMap(([name, run]) =>
          CHANGES.map(([change, query]) => [change, name, query, run] as const),
        ),
      )('%s, during a %s', async (change, name, query, run) => {
        const raced = await account('raced')
        const before = await draft()
        expect(before.status, before.text).toBe(201)
        let after: Row[] = []
        const reply = await race(
          async (transactionID) => {
            const tx = adapter().sessions[transactionID].db
            await tx.execute(query(raced.id))
            after = (
              await tx.execute(
                sql`SELECT hash, email FROM users WHERE id = ${raced.id}`,
              )
            ).rows as Row[]
          },
          () => run(raced),
        )
        expect(await stored(raced.id)).toEqual(after)
        // Forgot password reads the account after its own wait, so it works on
        // what is there.
        if (name !== 'forgot password') {
          expect(reply.text).toContain(ACCOUNT_CHANGED_ERROR)
        }
        refused(
          change === 'deleted'
            ? await draft()
            : await call('POST', '/users/login', null, raced.credentials),
        )
      })

      it('its writers queue on the advisory lock and keep it while they wait for the row', async () => {
        const { id } = await account('raced')
        const refresh = () => call('POST', '/users/refresh-token', 'raced')
        const behind = await holding(
          sql`SELECT pg_advisory_xact_lock(489, ${id})`,
          refresh,
        )
        expect(behind.blocked).toBe(true)
        expect(behind.outcome.status, behind.outcome.text).toBe(200)

        const atRow = await holding(
          sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`,
          refresh,
          [489, id],
        )
        expect(atRow.blocked).toBe(true)
        expect(atRow.queued).toBe(true)
        expect(atRow.outcome.status, atRow.outcome.text).toBe(200)
      })

      it('and the same account’s parallel requests all finish', async () => {
        const raced = await account('raced')
        const refreshed = await Promise.all(
          Array.from({ length: 8 }, () =>
            call('POST', '/users/refresh-token', 'raced'),
          ),
        )
        expect(refreshed.map(({ status }) => status)).toEqual(
          Array(8).fill(200),
        )
        const wrong = await Promise.all(
          Array.from({ length: 12 }, () =>
            call('POST', '/users/login', null, {
              ...raced.credentials,
              password: randomUUID(),
            }),
          ),
        )
        for (const { status, text } of wrong) expect(status, text).toBe(401)
        const locked = await call(
          'POST',
          '/users/login',
          null,
          raced.credentials,
        )
        expect(locked.status, locked.text).toBe(401)
        expect(open()).toEqual([])
      })

      it('nor by the lockout that ends its sessions', async () => {
        const { credentials, id } = await account('raced')
        let after: Row[] = []
        await race(
          async (transactionID) => {
            const tx = adapter().sessions[transactionID].db
            await tx.execute(
              sql`UPDATE users SET hash = 'changed', login_attempts = 4 WHERE id = ${id}`,
            )
            after = (
              await tx.execute(
                sql`SELECT hash, email FROM users WHERE id = ${id}`,
              )
            ).rows as Row[]
          },
          () =>
            Promise.all(
              Array.from({ length: 6 }, () =>
                call('POST', '/users/login', null, {
                  ...credentials,
                  password: randomUUID(),
                }),
              ),
            ),
        )
        expect(await stored(id)).toEqual(after)
        expect(open()).toEqual([])
      })

      it('nor by a login that fails after it upgraded the password hash', async () => {
        const { credentials, id } = await account('raced')
        const salt = randomUUID()
        const hash = pbkdf2Sync(password, salt, 25_000, 512, 'sha256').toString(
          'hex',
        )
        await rows(
          sql`UPDATE users SET hash = ${hash}, salt = ${salt} WHERE id = ${id}`,
        )
        const { hooks } = payload.collections.users.config
        const { beforeLogin } = hooks
        // beforeLogin runs after login has upgraded the hash inside its own
        // transaction. Read it there, so the test proves the upgrade happened,
        // then fail the login.
        let upgraded: unknown
        hooks.beforeLogin = [
          async ({ req }) => {
            const transaction = (await req.transactionID) as string
            const found = await adapter().sessions[transaction].db.execute(
              sql`SELECT hash FROM users WHERE id = ${id}`,
            )
            upgraded = (found.rows[0] as Row).hash
            throw new Error('no login')
          },
        ]
        let login: Reply
        try {
          login = await call('POST', '/users/login', null, credentials)
        } finally {
          hooks.beforeLogin = beforeLogin
        }
        expect(login.status, login.text).toBe(500)
        expect(upgraded).toEqual(expect.any(String))
        expect(upgraded).not.toBe(hash)
        expect(open()).toEqual([])
        expect((await stored(id))[0].hash).toBe(hash)
      })

      it('and one that nobody races goes through, password reset included', async () => {
        const raced = await account('raced')
        for (const [name, run] of REQUESTS.slice(0, 2)) {
          const reply = await run(raced)
          expect(reply.status, `${name} ${reply.text}`).toBe(200)
        }
        const save = await call('PATCH', `/users/${raced.id}`, 'raced', {
          email: `${slug('renamed')}@example.test`,
          password: randomUUID(),
        })
        expect(save.status, save.text).toBe(200)
        const { email } = save.json.doc as { email: string }
        const token = await payload.forgotPassword({
          collection: 'users',
          data: { email },
          disableEmail: true,
        })
        const reset = await call('POST', '/users/reset-password', null, {
          password,
          token,
        })
        expect(reset.status, reset.text).toBe(200)
        const login = await call('POST', '/users/login', null, {
          email,
          password,
        })
        expect(login.status, login.text).toBe(200)
        const own = await call('DELETE', `/users/${raced.id}`, 'raced')
        // A reset ends every session, the one this token names included.
        refused(own)
        auth.raced = `JWT ${String(login.json.token)}`
        const deleted = await call('DELETE', `/users/${raced.id}`, 'raced')
        expect(deleted.status, deleted.text).toBe(200)
      })
    })

    describe('scheduling and deleting a post', () => {
      it('a schedule waits behind a delete and is refused, or goes through when that is undone', async () => {
        const deleted = await draftPost()
        const own = await draftPost()
        try {
          await expect(
            race(
              (transactionID) =>
                payload.delete({
                  collection: 'posts',
                  id: deleted,
                  req: { transactionID } as never,
                }),
              () => schedule(deleted),
            ),
          ).rejects.toThrow(POST_GONE_ERROR)
          expect(await postRow(deleted)).toBeUndefined()
          expect(await jobs(deleted)).toEqual([])
          expect(open()).toEqual([])

          // In a caller's own transaction, the refusal leaves it to the caller.
          await inTransaction(async (transactionID) => {
            const req = { transactionID } as never
            await payload.delete({ collection: 'posts', id: own, req })
            await expect(schedule(own, req)).rejects.toThrow(POST_GONE_ERROR)
          })
          expect(await postRow(own)).toBeUndefined()
          expect(await jobs(own)).toEqual([])
        } finally {
          await rows(
            sql`DELETE FROM payload_jobs WHERE ${ofPosts} AND input->'doc'->>'value' IN (${String(deleted)}, ${String(own)})`,
          )
        }
        const kept = await draftPost()
        const { blocked } = await holding(
          sql`DELETE FROM posts WHERE id = ${kept}`,
          () => schedule(kept),
        )
        expect(blocked).toBe(true)
        expect(await jobs(kept)).toHaveLength(1)
      })

      it('a delete waits behind a schedule and takes its job with it', async () => {
        const id = await draftPost()
        const reply = await race(
          (transactionID) => schedule(id, { transactionID } as never),
          () => call('DELETE', `/posts/${id}`, 'staff'),
        )
        expect(reply.status, reply.text).toBe(200)
        expect(await postRow(id)).toBeUndefined()
        expect(await jobs(id)).toEqual([])
      })

      it('a delete waits for a save of the post instead of deadlocking with it', async () => {
        const id = await draftPost()
        const { blocked, outcome } = await holding(
          sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
          () => call('DELETE', `/posts/${id}`, 'staff'),
          undefined,
          // What a save does next, with the post already its own.
          (run) =>
            run(
              sql`UPDATE _posts_v SET latest = latest WHERE parent_id = ${id}`,
            ),
        )
        expect(blocked).toBe(true)
        expect(outcome.status, outcome.text).toBe(200)
      })

      it('a delete of a post someone else is editing is refused before it waits for the post', async () => {
        const id = await draftPost()
        await payload.create({
          collection: 'payload-locked-documents',
          data: {
            document: { relationTo: 'posts', value: id },
            user: { relationTo: 'users', value: ids.colleague },
          } as never,
        })
        const { blocked, outcome } = await holding(
          sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
          () => call('DELETE', `/posts/${id}`, 'staff'),
        )
        expect(blocked).toBe(false)
        expect(outcome.status, outcome.text).toBe(423)
        expect(await postRow(id)).toBeDefined()
      })

      it('a delete without a transaction deletes neither the post nor its versions', async () => {
        const id = await draftPost()
        await expect(
          payload.delete({ collection: 'posts', id, disableTransaction: true }),
        ).rejects.toThrow('no longer active')
        expect(await postRow(id)).toBeDefined()
        expect(
          await rows(sql`SELECT 1 FROM _posts_v WHERE parent_id = ${id}`),
        ).not.toEqual([])
      })

      it.each([
        ['a draft save', 'draft', 'PATCH', '?draft=true', {}],
        ['an autosave', 'draft', 'PATCH', '?draft=true&autosave=true', {}],
        ['a publish', 'draft', 'PATCH', '', { _status: 'published' }],
        ['an unpublish', 'published', 'PATCH', '', { _status: 'draft' }],
        ['a bulk update', 'draft', 'PATCH', 'where', {}],
        ['a restored version', 'draft', 'POST', 'restore', {}],
      ])(
        '%s waits for the post before it writes',
        async (_, status, method, query, data) => {
          const id = await draftPost()
          if (status === 'published') {
            await payload.update({
              collection: 'posts',
              id,
              data: { _status: 'published' },
            })
          }
          const stored = async (run: typeof rows) => [
            await run(
              sql`SELECT * FROM _posts_v WHERE parent_id = ${id} ORDER BY id`,
            ),
            await run(sql`SELECT * FROM posts WHERE id = ${id}`),
          ]
          const before = await stored(rows)
          const [version] = before[0]
          const path =
            {
              where: `/posts?where[id][equals]=${id}`,
              restore: `/posts/versions/${version.id}`,
            }[query] ?? `/posts/${id}${query}`
          const { blocked, outcome } = await holding(
            sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
            () =>
              call(method, path, 'staff', {
                title: `${MARKER} waits`,
                ...data,
              }),
            undefined,
            async (run, waiters) => {
              // Waits at the lock: not at its own write of the row, and not
              // after its commit, for the embeddings refresh.
              const waiting = await rows(
                sql`SELECT query FROM pg_stat_activity WHERE pid = ANY(${`{${waiters.join(',')}}`}::int[])`,
              )
              expect(waiting).toEqual([
                {
                  query: 'SELECT id FROM posts WHERE id = $1 FOR NO KEY UPDATE',
                },
              ])
              expect(await stored(rows)).toEqual(before)
              // Free: it has locked nothing before the post.
              await run(
                sql`UPDATE _posts_v SET latest = latest WHERE parent_id = ${id}`,
              )
            },
          )
          expect(blocked).toBe(true)
          expect(outcome.status, outcome.text).toBe(200)
        },
      )

      it('a save leaves a post free for another that lists it as related', async () => {
        const id = await draftPost()
        const lock = (strength: string) =>
          rows(
            sql.raw(
              `SELECT id FROM posts WHERE id = ${id} FOR ${strength} NOWAIT`,
            ),
          )
        await inTransaction(async (transactionID) => {
          await draftSave(id, transactionID)
          await expect(lock('NO KEY UPDATE')).rejects.toThrow()
          expect(await lock('KEY SHARE')).toEqual([{ id }])
        })
      })

      it('a save takes the lock before any other hook of the change', () => {
        const posts = config.collections.find(({ slug }) => slug === 'posts')!
        expect(posts.hooks.beforeChange[0]).toBe(lockPostUpdate)
      })

      it('two saves at once leave one latest version', async () => {
        const id = await draftPost()
        const reply = await race(
          (transactionID) => draftSave(id, transactionID),
          () =>
            call('PATCH', `/posts/${id}?draft=true&autosave=true`, 'staff', {
              title: `${MARKER} second`,
            }),
        )
        expect(reply.status, reply.text).toBe(200)
        const latest = await rows(
          sql`SELECT version_title AS title FROM _posts_v WHERE parent_id = ${id} AND latest`,
        )
        expect(latest).toEqual([{ title: `${MARKER} second` }])
      })

      it('a delete behind a draft save takes the version it wrote too', async () => {
        const id = await draftPost()
        const marker = slug('saved-before-delete')
        try {
          const reply = await race(
            (transactionID) => draftSave(id, transactionID, marker),
            () => call('DELETE', `/posts/${id}`, 'staff'),
          )
          expect(reply.status, reply.text).toBe(200)
          expect(
            await rows(
              sql`SELECT parent_id FROM _posts_v WHERE version_title = ${marker}`,
            ),
          ).toEqual([])
        } finally {
          await rows(sql`DELETE FROM _posts_v WHERE version_title = ${marker}`)
        }
      })

      it('an update without a transaction is refused', async () => {
        const id = await draftPost()
        await expect(
          payload.update({
            collection: 'posts',
            id,
            data: { title: `${MARKER} no transaction` },
            disableTransaction: true,
          }),
        ).rejects.toThrow('no longer active')
        expect((await postRow(id)).title).toBe(`${MARKER} draft`)
      })

      it('a schedule whose commit fails says so', async () => {
        const id = await draftPost()
        const commit = vi
          .spyOn(payload.db, 'commitTransaction')
          .mockImplementationOnce((transaction) =>
            payload.db.rollbackTransaction(transaction),
          )
        try {
          await expect(schedule(id)).rejects.toThrow('not stored')
        } finally {
          commit.mockRestore()
        }
      })

      it('a schedule queued inside the transaction that wrote the post goes through', async () => {
        const id = await draftPost()
        await inTransaction(async (transactionID) => {
          const req = { transactionID } as never
          await draftSave(id, transactionID)
          await schedule(id, req)
        })
        expect(await jobs(id)).toHaveLength(1)
      })
    })

    describe('every staff account has the whole CMS, and no one else has any of it', () => {
      it('creates, publishes, edits, unpublishes and deletes what a colleague wrote', async () => {
        const created = await call('POST', '/posts?draft=true', 'colleague', {
          title: `${MARKER} shared`,
          slug: slug('shared'),
          content: content('shared'),
        })
        expect(created.status, created.text).toBe(201)
        const { id } = created.json.doc as { id: number }
        for (const data of [
          { _status: 'published' },
          { title: `${MARKER} edited`, _status: 'published' },
          { _status: 'draft' },
          { _status: 'published' },
        ]) {
          const reply = await call('PATCH', `/posts/${id}`, 'staff', data)
          expect(reply.status, reply.text).toBe(200)
        }
        expect(await postRow(id)).toEqual({
          title: `${MARKER} edited`,
          status: 'published',
        })
        const deleted = await call('DELETE', `/posts/${id}`, 'staff')
        expect(deleted.status, deleted.text).toBe(200)
        const tag = await call('POST', '/tags', 'colleague', {
          title: MARKER,
          slug: slug('tag'),
        })
        expect(tag.status, tag.text).toBe(201)
      })

      it('makes another account, which then has the same access', async () => {
        const reply = await call('POST', '/users', 'staff', {
          email: `${slug('made')}@example.test`,
          name: MARKER,
          password,
        })
        expect(reply.status, reply.text).toBe(201)
        const { email } = reply.json.doc as { email: string }
        const login = await call('POST', '/users/login', null, {
          email,
          password,
        })
        auth.made = `JWT ${String(login.json.token)}`
        const post = await call('POST', '/posts', 'made', {
          title: `${MARKER} by a new account`,
          slug: slug('made'),
          content: content('made'),
          _status: 'published',
        })
        expect(post.status, post.text).toBe(201)
        expect(post.text).not.toMatch(/everPublished|"role"/)
      })

      it('its MCP key publishes, one message at a time, and only it can see the key', async () => {
        const [one, two] = [await draftPost(), await draftPost()]
        const publish = (id: number): [string, Record<string, unknown>] => [
          'updatePosts',
          { id, _status: 'published' },
        ]
        const both = await mcp([publish(one), publish(two)])
        expect(both.status, both.text).toBe(413)
        expect((await postRow(one)).status).toBe('draft')
        expect((await postRow(two)).status).toBe('draft')
        const reply = await mcp([publish(one)])
        expect(reply.text).toContain('updated successfully')
        expect((await postRow(one)).status).toBe('published')

        const keys = (as: string | null) =>
          call('GET', '/payload-mcp-api-keys', as)
        expect((await keys('staff')).text).toContain(MARKER)
        expect((await keys('colleague')).json.totalDocs).toBe(0)
        refused(await keys(null))
      })

      it('makes keys that act as itself, whichever account it names', async () => {
        const label = `${MARKER} foreign`
        const reply = await call('POST', '/payload-mcp-api-keys', 'staff', {
          apiKey: randomUUID(),
          enableAPIKey: true,
          label,
          user: ids.colleague,
        })
        expect(reply.status, reply.text).toBe(201)
        const made = await rows(
          sql`SELECT user_id::int AS user FROM payload_mcp_api_keys WHERE label = ${label}`,
        )
        expect(made).toEqual([{ user: ids.staff }])
        const found = await rows(
          sql`SELECT user_id FROM payload_mcp_api_keys WHERE user_id = ${ids.colleague}`,
        )
        expect(found).toEqual([])
      })

      it('reads gated bodies and drafts; a visitor and a key sent as a session read neither', async () => {
        const gated = await createFixturePost(payload, {
          data: {
            title: `${MARKER} gated`,
            slug: slug('gated'),
            content: content('gated'),
            _status: 'published',
            access: { visibility: 'gated' },
          },
        })
        const draft = await draftPost()
        auth.key = `payload-mcp-api-keys API-Key ${key}`
        for (const [as, seen] of [
          ['staff', true],
          ['key', false],
          [null, false],
        ] as const) {
          const body = await call('GET', `/posts/${gated.id}`, as)
          expect(body.status, String(as)).toBe(200)
          expect(Boolean(body.json.content), String(as)).toBe(seen)
          const hidden = await call('GET', `/posts/${draft}`, as)
          expect(hidden.status, String(as)).toBe(seen ? 200 : 404)
          const write = await call('PATCH', `/posts/${draft}`, as, {
            title: `${MARKER} ${String(as)}`,
          })
          expect(write.status, String(as)).toBe(seen ? 200 : 403)
          // Staff writes first; nobody after it changes anything.
          expect((await postRow(draft)).title).toBe(`${MARKER} staff`)
        }
      })

      it('the built config gives a visitor these reads only, staff the rest, and a key row no write of ours', async () => {
        const visitor: string[] = []
        const staff: string[] = []
        const keyWrites: string[] = []
        for (const [operations, configs] of [
          [['create', 'read', 'update', 'delete'], config.collections],
          [['read', 'update'], config.globals],
        ] as const) {
          for (const collection of configs) {
            const { access, slug: name, versions } = collection
            const all: string[] = [...operations]
            if (versions) all.push('readVersions')
            if ('auth' in collection && collection.auth) all.push('unlock')
            for (const operation of all) {
              const allows = (user: Row | null): unknown => {
                const rule = (access as Row)[operation] as
                  ((args: unknown) => unknown) | undefined
                const req = { payload, query: {}, user }
                return rule ? rule({ req }) : Boolean(user)
              }
              const line = `${operation} ${name}`
              const open = await allows(null)
              if (open === true) visitor.push(line)
              else if (open) visitor.push(`${line} ${JSON.stringify(open)}`)
              const full = await allows({ id: 1, collection: 'users' })
              if (full !== true) staff.push(`${line} ${JSON.stringify(full)}`)
              // Payload's and the plugins' own collections ask for any user. No
              // request signs in as a key (below).
              const ours = !/^(payload-|redirects$|search$)/.test(name)
              const key = { id: 1, collection: 'payload-mcp-api-keys' }
              if (ours && !/^read/.test(operation) && (await allows(key))) {
                keyWrites.push(line)
              }
            }
          }
        }
        const published = JSON.stringify({ _status: { equals: 'published' } })
        expect(visitor.sort()).toEqual([
          'read authors',
          'read categories',
          // #566: published certifications only, like pages and posts.
          `read certifications ${published}`,
          'read cookie-consent',
          'read footer',
          'read identity',
          'read media',
          'read navigation',
          `read pages ${published}`,
          `read posts ${published}`,
          // #581: published projects only, like certifications.
          `read projects ${published}`,
          'read redirects',
          'read search',
          'read site-settings',
          'read tags',
          'read tech-stack',
          'read uses',
          'read work-history',
        ])
        const ownId = JSON.stringify({ id: { equals: 1 } })
        const ownKey = JSON.stringify({ user: { equals: 1 } })
        const ownPreference = JSON.stringify({
          and: [
            { 'user.value': { equals: 1 } },
            { 'user.relationTo': { equals: 'users' } },
          ],
        })
        // Everything else answers staff with true, not with a filter.
        expect(staff.sort()).toEqual([
          'create payload-jobs false',
          'create payload-kv false',
          'create search false',
          'delete payload-jobs false',
          'delete payload-kv false',
          `delete payload-mcp-api-keys ${ownKey}`,
          `delete payload-preferences ${ownPreference}`,
          `delete users ${ownId}`,
          'read payload-jobs false',
          'read payload-kv false',
          `read payload-mcp-api-keys ${ownKey}`,
          `read payload-preferences ${ownPreference}`,
          `unlock payload-mcp-api-keys ${ownKey}`,
          `unlock users ${ownId}`,
          'update payload-jobs false',
          'update payload-kv false',
          `update payload-mcp-api-keys ${ownKey}`,
          `update payload-preferences ${ownPreference}`,
          `update users ${ownId}`,
        ])
        expect(keyWrites).toEqual([])
        refused(
          await call('POST', '/search/reindex', null, {
            collections: ['posts'],
          }),
        )
      })

      it.each([
        ['a staff account', { id: 1, collection: 'users' }, true],
        [
          'an MCP key row',
          { id: 1, collection: 'payload-mcp-api-keys' },
          false,
        ],
        ['nobody', null, false],
      ])('the jobs endpoints answer %s as they should', (_, user, allowed) => {
        const { access } = config.jobs
        for (const operation of ['cancel', 'queue', 'run'] as const) {
          expect(
            access?.[operation]?.({ req: { user } as never }),
            operation,
          ).toBe(allowed)
        }
      })

      it.each(['delete', 'unlock', 'update'] as const)(
        'an account’s %s is for that account alone, not for a key row with its id',
        async (operation) => {
          const users = config.collections.find(({ slug }) => slug === 'users')!
          const answer = (user: unknown) =>
            users.access[operation]!({ req: { user } as never })
          expect(await answer({ id: 7, collection: 'users' })).toEqual({
            id: { equals: 7 },
          })
          expect(
            await answer({ id: 7, collection: 'payload-mcp-api-keys' }),
          ).toBe(false)
          expect(await answer(null)).toBe(false)
        },
      )

      it('an account session is the only way to sign in to REST and GraphQL', () => {
        // A Payload upgrade that registers another strategy adds a principal:
        // decide what it may do before changing this list.
        expect(payload.authStrategies.map(({ name }) => name)).toEqual([
          'local-jwt',
        ])
      })

      it('nothing a visitor can read is related to an account or a key', () => {
        // A public read can sort and filter through a relationship, and which
        // fields that reaches is Payload's to decide.
        const targets = (value: unknown): string[] => {
          if (typeof value !== 'object' || value === null) return []
          const { relationTo, type } = value as Row
          const own =
            type === 'relationship' || type === 'upload'
              ? [relationTo].flat().map(String)
              : []
          const { blocks, fields, tabs } = value as Row
          const nested = [blocks, fields, tabs].flatMap((list) =>
            Array.isArray(list) ? list.flatMap(targets) : [],
          )
          return [...own, ...nested]
        }
        for (const collection of [...config.collections, ...config.globals]) {
          if (
            collection.slug === 'users' ||
            collection.slug.startsWith('payload-')
          ) {
            continue
          }
          expect(targets(collection), collection.slug).not.toContain('users')
          expect(targets(collection).join()).not.toContain('payload-')
        }
      })
    })
  },
)
