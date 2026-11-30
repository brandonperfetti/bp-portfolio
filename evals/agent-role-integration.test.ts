// @vitest-environment node
import { pbkdf2Sync, randomUUID } from 'node:crypto'

import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Access, PayloadRequest, Where } from 'payload'

import { AGENT_MEDIA_ERRORS } from '../src/access/agentMedia'
import { UNCHECKED_WRITE_ERROR } from '../src/access/checkedWrites'
import { ACCOUNT_CHANGED_ERROR } from '../src/access/guardAccounts'
import { POST_GONE_ERROR } from '../src/access/guardScheduling'
import {
  createFixturePage,
  createFixturePost,
} from './fixtures/payload-fixtures'

/**
 * The drafts-only agent role (#489), against the real config, Postgres, REST,
 * GraphQL and MCP endpoints.
 *
 * @remarks Every request goes through `handleEndpoints`, the dispatcher the
 * `[...slug]` route handler awaits, with a token from a real login or a real
 * MCP key, so what is under test is what a caller can reach. A refusal is
 * asserted twice wherever it guards stored data: the response, and the row
 * read back from Postgres. `docs/CONTENT_WORKFLOW.md` describes the role.
 */

const draft = vi.hoisted(() => ({ enabled: 0, disabled: 0 }))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))
vi.mock('next/headers', () => ({
  draftMode: async () => ({
    enable: () => (draft.enabled += 1),
    disable: () => (draft.disabled += 1),
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`redirected to ${path}`)
  },
}))

const connectionString = process.env.DATABASE_URI

/** Marks every row this file writes, for exact cleanup. */
const MARKER = 'zz-agent-role'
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

type Reply = { status: number; text: string; json: Record<string, unknown> }
type Row = Record<string, unknown>

describe('agent role integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(
      connectionString,
      'the e2e job must set DATABASE_URI, or this tier silently skips',
    ).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'the drafts-only agent role (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let config: Awaited<typeof import('../src/payload.config').default>
    let handleEndpoints: typeof import('payload').handleEndpoints

    const password = randomUUID()
    const ids: Record<string, number> = {}
    const auth: Record<string, string> = {}
    const mcpKeys = {
      owner: randomUUID(),
      agent: randomUUID(),
      none: randomUUID(),
    }
    let sequence = 0
    const slug = (name: string) => `${MARKER}-${name}-${(sequence += 1)}`

    const db = () => (payload.db as unknown as PostgresAdapter).drizzle
    const rows = async (query: ReturnType<typeof sql>): Promise<Row[]> =>
      (await db().execute(query)).rows as Row[]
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
    /**
     * Returns the connections that wait for a lock this transaction holds, once
     * there is one.
     */
    const someoneWaitsFor = async (
      transactionID: string,
      answered?: () => boolean,
    ): Promise<number[] | null> => {
      const { sessions } = payload.db as unknown as PostgresAdapter
      const holder = await sessions[transactionID].db.execute(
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
     * Whether one of `pids` holds the advisory lock `(key1, key2)` now.
     *
     * @remarks Asked while the writer waits for its row: the queue lock only
     * does its job when the writer still holds it there, and one taken on any
     * connection but the write's own is released at once.
     */
    const holdsQueue = async (
      pids: number[],
      key1: number,
      key2: number,
    ): Promise<boolean> =>
      (
        await rows(sql`SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND mode = 'ExclusiveLock'
            AND classid = ${key1} AND objid = ${key2} AND objsubid = 2
            AND pid = ANY(${`{${pids.join(',')}}`}::int[])`)
      ).length > 0
    /**
     * Hold `lock` in a transaction of its own and start `write`. Reports
     * whether `write` waited for the lock before it answered, whether it held
     * the advisory lock `queue` while it waited, and what it answered once the
     * lock was let go.
     */
    const holding = async <T>(
      lock: ReturnType<typeof sql>,
      write: () => Promise<T>,
      queue?: [number, number],
    ): Promise<{ blocked: boolean; queued: boolean; outcome: T }> => {
      const { sessions } = payload.db as unknown as PostgresAdapter
      const holder = (await payload.db.beginTransaction()) as string
      let answered = false
      let pending: Promise<PromiseSettledResult<T>> | undefined
      let waiters: number[] | null = null
      let queued = false
      try {
        await sessions[holder].db.execute(lock)
        pending = write().then(
          (value) => ({ status: 'fulfilled', value }) as const,
          (reason: unknown) => ({ status: 'rejected', reason }) as const,
        )
        void pending.then(() => (answered = true))
        waiters = await someoneWaitsFor(holder, () => answered)
        if (waiters && queue) queued = await holdsQueue(waiters, ...queue)
      } finally {
        await payload.db.rollbackTransaction(holder)
      }
      const result = await pending!
      if (result.status === 'rejected') throw result.reason
      // Held past its transaction, it would block every later write.
      if (queue) {
        expect(
          await rows(sql`SELECT pid FROM pg_locks WHERE locktype = 'advisory'
            AND classid = ${queue[0]} AND objid = ${queue[1]} AND objsubid = 2`),
        ).toEqual([])
      }
      return { blocked: waiters !== null, queued, outcome: result.value }
    }
    /**
     * Run `other` against the rows `work` holds, once `work` has them, and
     * return its outcome after the transaction ends, whichever way it ends.
     */
    const race = async <T>(
      work: (transactionID: string) => Promise<unknown>,
      other: () => Promise<T>,
      meanwhile: () => Promise<unknown> = async () => {},
    ): Promise<T> => {
      let started: Promise<PromiseSettledResult<T>[]> | undefined
      try {
        await inTransaction(async (transactionID) => {
          await work(transactionID)
          started = Promise.allSettled([other()])
          await someoneWaitsFor(transactionID)
          await meanwhile()
        })
      } finally {
        await started
      }
      const [outcome] = await started!
      if (outcome.status === 'rejected') throw outcome.reason
      return outcome.value
    }
    const postRow = async (id: number | string): Promise<Row> =>
      (
        await rows(
          sql`SELECT title, slug, _status, published_at, ever_published FROM posts WHERE id = ${Number(id)}`,
        )
      )[0]
    const versionRows = (id: number | string) =>
      rows(
        sql`SELECT id, version_title AS title, version__status AS status, version_published_at AS published_at FROM _posts_v WHERE parent_id = ${Number(id)} ORDER BY id`,
      )
    /** Everything a refused write must leave alone. */
    const snapshot = async (id: number | string) =>
      JSON.stringify([await postRow(id), await versionRows(id)])

    const call = async (
      method: string,
      path: string,
      as: string | null,
      body?: unknown,
    ): Promise<Reply> => {
      const form = body instanceof FormData
      const response = await handleEndpoints({
        config,
        path: `/api${path.split('?')[0]}`,
        request: new Request(`http://localhost:3000/api${path}`, {
          method,
          headers: {
            ...(as ? { Authorization: auth[as] } : {}),
            ...(body && !form ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body
            ? { body: form ? (body as FormData) : JSON.stringify(body) }
            : {}),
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

    const mcp = async (
      key: keyof typeof mcpKeys,
      name: string,
      args: Record<string, unknown>,
    ): Promise<Reply> => {
      const response = await handleEndpoints({
        config,
        path: '/api/mcp',
        request: new Request('http://localhost:3000/api/mcp', {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${mcpKeys[key]}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            id: 1,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { arguments: args, name },
          }),
        }),
      })
      return { status: response.status, text: await response.text(), json: {} }
    }

    /** Several tool calls in one JSON-RPC batch. */
    const mcpBatch = async (
      key: keyof typeof mcpKeys,
      calls: [string, Record<string, unknown>][],
    ): Promise<Reply> => {
      const response = await handleEndpoints({
        config,
        path: '/api/mcp',
        request: new Request('http://localhost:3000/api/mcp', {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${mcpKeys[key]}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(
            calls.map(([name, args], id) => ({
              id: id + 1,
              jsonrpc: '2.0',
              method: 'tools/call',
              params: { arguments: args, name },
            })),
          ),
        }),
      })
      return { status: response.status, text: await response.text(), json: {} }
    }

    const graphql = async (
      as: string | null,
      query: string,
    ): Promise<Reply> => {
      // GraphQL is its own route in this app, not one of the REST endpoints.
      const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
      const response = await GRAPHQL_POST(Promise.resolve(config))(
        new Request('http://localhost:3000/api/graphql', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(as ? { Authorization: auth[as] } : {}),
          },
          body: JSON.stringify({ query }),
        }),
      )
      const text = await response.text()
      return {
        status: response.status,
        text,
        json: JSON.parse(text) as Record<string, unknown>,
      }
    }

    const png = async () => {
      const { default: sharp } = await import('sharp')
      return sharp({
        create: { width: 4, height: 4, channels: 3, background: '#123456' },
      })
        .png()
        .toBuffer()
    }
    /** Every row an upload made, whatever a test did to its alt text since. */
    const uploads: number[] = []
    const upload = async (
      as: string,
      file: { name: string; type: string; bytes: Buffer | string },
      alt = `${MARKER} upload`,
      method = 'POST',
      path = '/media',
    ) => {
      const form = new FormData()
      const bytes =
        typeof file.bytes === 'string' ? file.bytes : new Uint8Array(file.bytes)
      form.set('file', new File([bytes], file.name, { type: file.type }))
      form.set('_payload', JSON.stringify({ alt }))
      const reply = await call(method, path, as, form)
      const { id } = (reply.json.doc ?? {}) as { id?: number }
      if (id) uploads.push(id)
      return reply
    }
    const uploadPng = async (as: string) => {
      const reply = await upload(as, {
        name: `${slug('cover')}.png`,
        type: 'image/png',
        bytes: await png(),
      })
      expect(reply.status, reply.text).toBe(201)
      return (reply.json.doc as { id: number }).id
    }

    /** A never-published draft nobody in particular wrote. */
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
    const publishedPost = async () =>
      (
        await createFixturePost(payload, {
          data: {
            title: `${MARKER} live`,
            slug: slug('live'),
            content: content('live'),
            _status: 'published',
          },
        })
      ).id as number

    /** The HTTP status of each GraphQL error: a schema error has none. */
    const statusCodes = (reply: Reply) =>
      (reply.json.errors as { extensions?: { statusCode?: number } }[])?.map(
        ({ extensions }) => extensions?.statusCode,
      )
    const refused = (reply: Reply) =>
      expect([401, 403], reply.text).toContain(reply.status)
    const refusedByMcp = (reply: Reply) =>
      expect(reply.text).toMatch(
        /not allowed|agent account|Forbidden|No posts/i,
      )

    const cleanup = async () => {
      if (!payload) return
      const like = `${MARKER}%`
      await db().execute(
        sql`DELETE FROM payload_jobs WHERE input->'doc'->>'relationTo' = 'posts' AND input->'doc'->>'value' IN (SELECT id::text FROM posts WHERE slug LIKE ${like})`,
      )
      for (const collection of ['posts', 'pages'] as const) {
        await payload.delete({
          collection,
          where: { slug: { like: MARKER } },
          overrideAccess: true,
        })
      }
      // A failed run can leave versions without a post, whose slugs a later
      // run would find taken.
      await db().execute(
        sql`DELETE FROM _posts_v WHERE parent_id IS NULL AND version_slug LIKE ${like}`,
      )
      await payload.delete({
        collection: 'media',
        where: { or: [{ alt: { like: MARKER } }, { id: { in: uploads } }] },
        overrideAccess: true,
      })
      // By account, not by label: a key left behind keeps its account's row
      // from being deleted (`user_id` is NOT NULL).
      await db().execute(
        sql`DELETE FROM payload_mcp_api_keys WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`${MARKER}%`})`,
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
      payload = await core.getPayload({ config })
      await cleanup()

      for (const [name, role] of [
        ['owner', 'owner'],
        ['otherOwner', 'owner'],
        ['agent', 'agent'],
        ['otherAgent', 'agent'],
        ['none', 'agent'],
      ] as const) {
        const user = await payload.create({
          collection: 'users',
          overrideAccess: true,
          data: {
            email: `${MARKER}-${name.toLowerCase()}@example.test`,
            name: MARKER,
            password,
            role,
          },
        })
        ids[name] = user.id
        const login = await call('POST', '/users/login', null, {
          email: user.email,
          password,
        })
        expect(login.status, login.text).toBe(200)
        expect(login.json.token).toEqual(expect.any(String))
        auth[name] = `JWT ${String(login.json.token)}`
      }
      // What an insert by the previous release leaves behind.
      await db().execute(
        sql`UPDATE users SET role = NULL WHERE id = ${ids.none}`,
      )
      for (const name of ['owner', 'agent', 'none'] as const) {
        const tools = { create: true, delete: true, find: true, update: true }
        const key = await payload.create({
          collection: 'payload-mcp-api-keys',
          overrideAccess: true,
          data: {
            apiKey: mcpKeys[name],
            enableAPIKey: true,
            label: `${MARKER} ${name}`,
            user: ids[name],
            posts: tools,
            pages: tools,
            projects: tools,
            techStack: tools,
            uses: tools,
            categories: tools,
            tags: tools,
            workHistory: tools,
            media: { create: true, find: true, update: true },
          } as never,
        })
        ids[`${name}Key`] = key.id as number
        auth[`${name}Key`] = `payload-mcp-api-keys API-Key ${mcpKeys[name]}`
      }
    }, 120_000)

    afterAll(async () => {
      try {
        await cleanup()
      } finally {
        await payload?.db?.destroy?.()
      }
    }, 60_000)

    /** Everyone who is signed in and is not an owner. */
    const LIMITED = [
      'agent',
      'none',
      'agentKey',
      'ownerKey',
      'noneKey',
    ] as const

    describe('the whole config, enumerated', () => {
      const run = async (access: Access | undefined, user: unknown) =>
        access
          ? access({
              req: { payload, user, query: {} } as unknown as PayloadRequest,
            })
          : Boolean(user)

      const principals = () => ({
        agent: { id: 2, collection: 'users', role: 'agent' },
        roleless: { id: 3, collection: 'users' },
        nullRole: { id: 3, collection: 'users', role: null },
        unknownRole: { id: 3, collection: 'users', role: 'admin' },
        key: { id: 1, collection: 'payload-mcp-api-keys' },
        keyClaimingRole: {
          id: 1,
          collection: 'payload-mcp-api-keys',
          role: 'owner',
        },
      })

      /** The agent role, in full. Anything the config grants beyond it fails. */
      const AGENT: Record<string, Record<string, unknown>> = {
        posts: {
          create: true,
          read: true,
          update: { everPublished: { not_equals: true } },
        },
        media: { create: true, update: { uploadedBy: { equals: 2 } } },
      }

      it('grants a signed-in account that is not an owner nothing but the agent list', async () => {
        const surprises: string[] = []
        expect(config.collections.length).toBeGreaterThanOrEqual(17)
        for (const collection of config.collections) {
          const access = collection.access as Record<string, Access | undefined>
          for (const [name, user] of Object.entries(principals())) {
            for (const operation of ['create', 'update', 'delete', 'unlock']) {
              const expected =
                (name === 'agent' && AGENT[collection.slug]?.[operation]) ||
                false
              const actual = (await run(access[operation], user)) || false
              if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                surprises.push(
                  `${name} ${operation} ${collection.slug}: ${JSON.stringify(actual)}`,
                )
              }
            }
            for (const operation of ['read', 'readVersions']) {
              const visitor = await run(access[operation], null)
              const expected =
                (name === 'agent' && AGENT[collection.slug]?.[operation]) ||
                visitor
              const actual = await run(access[operation], user)
              if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                surprises.push(
                  `${name} ${operation} ${collection.slug}: ${JSON.stringify(actual)}`,
                )
              }
            }
          }
        }
        for (const global of config.globals) {
          for (const [name, user] of Object.entries(principals())) {
            if (await run(global.access.update as Access, user)) {
              surprises.push(`${name} update ${global.slug}`)
            }
            for (const operation of ['read', 'readVersions'] as const) {
              const access = global.access[operation] as Access | undefined
              const visitor = await run(access, null)
              const actual = await run(access, user)
              if (JSON.stringify(actual) !== JSON.stringify(visitor)) {
                surprises.push(`${name} ${operation} ${global.slug}`)
              }
            }
          }
        }
        expect(surprises).toEqual([])
      })

      it('lets an owner do what Payload and the config would', async () => {
        const owner = { id: 1, collection: 'users', role: 'owner' }
        const denied: string[] = []
        for (const collection of config.collections) {
          const access = collection.access as Record<string, Access | undefined>
          for (const operation of ['create', 'read', 'update', 'delete']) {
            if (!(await run(access[operation], owner))) {
              denied.push(`${operation} ${collection.slug}`)
            }
          }
        }
        // Server-owned in Payload and the search plugin, before and after #489.
        expect(denied.sort()).toEqual([
          'create payload-jobs',
          'create payload-kv',
          'create search',
          'delete payload-jobs',
          'delete payload-kv',
          'read payload-jobs',
          'read payload-kv',
          'update payload-jobs',
          'update payload-kv',
        ])
        for (const global of config.globals) {
          expect(await run(global.access.update as Access, owner)).toBe(true)
        }
      })

      it('keeps the jobs endpoints for owners', async () => {
        for (const user of [...Object.values(principals()), null]) {
          const req = { user } as unknown as PayloadRequest
          for (const operation of ['cancel', 'queue', 'run'] as const) {
            expect(
              await config.jobs.access?.[operation]?.({ req } as never),
            ).toBe(false)
          }
        }
      })

      it('refuses every write over REST, in every collection and global', async () => {
        const open: string[] = []
        for (const as of LIMITED) {
          for (const { slug: collection } of config.collections) {
            const attempts: [string, string, unknown?][] = [
              ['DELETE', `/${collection}?where[id][greater_than]=999999998`],
              ['DELETE', `/${collection}/999999999`],
            ]
            if (as !== 'agent' || !['posts', 'media'].includes(collection)) {
              attempts.push(
                ['POST', `/${collection}`, { title: MARKER, name: MARKER }],
                ['PATCH', `/${collection}/999999999`, { title: MARKER }],
                [
                  'PATCH',
                  `/${collection}?where[id][greater_than]=999999998`,
                  { title: MARKER },
                ],
              )
            }
            for (const [method, path, body] of attempts) {
              const reply = await call(method, path, as, body)
              if (![401, 403, 404, 501].includes(reply.status)) {
                open.push(`${as} ${method} ${path}: ${reply.status}`)
              }
            }
          }
          for (const { slug: global } of config.globals) {
            const reply = await call('POST', `/globals/${global}`, as, {})
            if (![401, 403].includes(reply.status)) {
              open.push(`${as} POST /globals/${global}: ${reply.status}`)
            }
          }
          for (const path of [
            '/payload-jobs/run',
            '/payload-jobs/handle-schedules',
          ]) {
            const reply = await call('GET', path, as)
            if (![401, 403].includes(reply.status)) {
              open.push(`${as} GET ${path}: ${reply.status} ${reply.text}`)
            }
          }
          const reindex = await call('POST', '/search/reindex', as, {
            collections: ['posts'],
          })
          if (reindex.status !== 401) open.push(`${as} reindex`)
        }
        expect(open).toEqual([])
      }, 120_000)
    })

    describe('what an agent can do', () => {
      it('creates a draft, uploads a cover, attaches it, edits it and opens the preview (REST)', async () => {
        const cover = await uploadPng('agent')
        const stored = await rows(
          sql`SELECT uploaded_by::int AS uploaded_by, filename FROM media WHERE id = ${cover}`,
        )
        expect(stored[0].uploaded_by).toBe(ids.agent)
        // Never a name the agent chose: the store is shared, and overwrites.
        expect(stored[0].filename).toMatch(
          /^zz-agent-role-cover-\d+-[0-9a-f-]{36}\.png$/,
        )

        const created = await call('POST', '/posts?draft=true', 'agent', {
          title: `${MARKER} by agent`,
          slug: slug('by-agent'),
          content: content('body'),
        })
        expect(created.status, created.text).toBe(201)
        const { id } = created.json.doc as { id: number }

        for (const [path, title] of [
          [`/posts/${id}?draft=true`, 'draft save'],
          [`/posts/${id}?draft=true&autosave=true`, 'autosave'],
          [`/posts/${id}`, 'draft:false, still a draft'],
        ]) {
          const edited = await call('PATCH', path, 'agent', {
            heroImage: cover,
            title: `${MARKER} ${title}`,
          })
          expect(edited.status, edited.text).toBe(200)
        }
        const row = await postRow(id)
        expect(row).toMatchObject({
          _status: 'draft',
          ever_published: false,
          published_at: null,
          title: `${MARKER} draft:false, still a draft`,
        })

        const { GET } = await import('../src/app/(frontend)/next/preview/route')
        const before = draft.enabled
        await expect(
          GET(
            new Request(
              `http://localhost:3000/next/preview?path=/articles/${String(row.slug)}`,
              { headers: { Authorization: auth.agent } },
            ) as never,
          ),
        ).rejects.toThrow(`redirected to /articles/${String(row.slug)}`)
        expect(draft.enabled).toBe(before + 1)
      }, 60_000)

      it('creates and edits a draft over MCP, with the tool default draft:false', async () => {
        const theSlug = slug('mcp')
        const created = await mcp('agent', 'createPosts', {
          access: { visibility: 'public' },
          title: `${MARKER} mcp`,
          slug: theSlug,
          slugLock: false,
          content: content('body'),
        })
        expect(created.text).toContain('created successfully')
        const [{ id }] = await rows(
          sql`SELECT id FROM posts WHERE slug = ${theSlug}`,
        )
        const updated = await mcp('agent', 'updatePosts', {
          id,
          title: `${MARKER} mcp edited`,
        })
        expect(updated.text).toContain('updated successfully')
        expect(await postRow(id as number)).toMatchObject({
          _status: 'draft',
          title: `${MARKER} mcp edited`,
        })
      }, 60_000)

      it('edits the alt text of its own upload, by id, by where and over MCP', async () => {
        const id = await uploadPng('agent')
        for (const [path, alt] of [
          [`/media/${id}`, `${MARKER} by id`],
          [`/media?where[id][equals]=${id}`, `${MARKER} by where`],
        ]) {
          expect((await call('PATCH', path, 'agent', { alt })).status).toBe(200)
        }
        const reply = await mcp('agent', 'updateMedia', {
          id,
          alt: `${MARKER} by mcp`,
        })
        expect(reply.text).toContain('updated successfully')
        const [row] = await rows(sql`SELECT alt FROM media WHERE id = ${id}`)
        expect(row.alt).toBe(`${MARKER} by mcp`)
      }, 60_000)

      it('reads drafts and gated bodies, and no account, version, key or page draft', async () => {
        const id = await draftPost()
        const read = await call('GET', `/posts/${id}?draft=true`, 'agent')
        expect(read.status).toBe(200)
        expect(read.json.content).toBeTruthy()

        for (const as of ['agent', 'none']) {
          refused(await call('GET', '/users/me', as))
          refused(await call('GET', `/users/${ids[as]}`, as))
          refused(await call('GET', '/users?limit=100', as))
          refused(await call('GET', '/users/count', as))
        }
        const login = await call('POST', '/users/login', null, {
          email: `${MARKER}-agent@example.test`,
          password,
        })
        expect(login.status).toBe(200)
        expect(login.json.token).toBeTruthy()
        expect(JSON.stringify(login.json)).not.toContain('"role"')

        refused(await call('GET', `/posts/versions?limit=1`, 'agent'))
        refused(await call('GET', `/pages/versions?limit=1`, 'agent'))
        refused(await call('GET', `/payload-mcp-api-keys`, 'agent'))
        refused(await call('GET', `/payload-locked-documents`, 'agent'))

        const page = await createFixturePage(payload, {
          data: {
            title: MARKER,
            slug: slug('page'),
            _status: 'draft',
            layout: [{ blockType: 'spacer', size: 'md' }],
          },
        })
        const pages = await call(
          'GET',
          `/pages?draft=true&where[id][equals]=${page.id}`,
          'agent',
        )
        expect(pages.json.docs).toEqual([])
      }, 60_000)
    })

    describe('an agent cannot make anything public', () => {
      const creates: [string, string, Record<string, unknown>][] = [
        ['_status published', '/posts', { _status: 'published' }],
        [
          '_status published, draft',
          '/posts?draft=true',
          { _status: 'published' },
        ],
        [
          'draft:false published',
          '/posts?draft=false',
          { _status: 'published' },
        ],
        [
          'all locales',
          '/posts?publishAllLocales=true',
          { _status: 'published' },
        ],
        [
          'one locale',
          '/posts?publishSpecificLocale=en&locale=all',
          { _status: 'published' },
        ],
        ['a future publishedAt', '/posts?draft=true', { publishedAt: FUTURE }],
        [
          'a past publishedAt',
          '/posts',
          { publishedAt: '2020-01-01T12:00:00.000Z' },
        ],
        ['a zero publishedAt', '/posts?draft=true', { publishedAt: 0 }],
        ['a null status', '/posts', { _status: null }],
      ]

      it.each(creates)('REST create: %s', async (_name, path, extra) => {
        const theSlug = slug('denied')
        const reply = await call('POST', path, 'agent', {
          title: MARKER,
          slug: theSlug,
          content: content('x'),
          ...extra,
        })
        refused(reply)
        expect(
          await rows(sql`SELECT id FROM posts WHERE slug = ${theSlug}`),
        ).toEqual([])
      })

      it.each(creates)(
        'REST update by id and where: %s',
        async (_name, path, extra) => {
          const id = await draftPost()
          const before = await snapshot(id)
          const query = path.split('?')[1] ?? ''
          refused(await call('PATCH', `/posts/${id}?${query}`, 'agent', extra))
          const bulk = await call(
            'PATCH',
            `/posts?where[id][equals]=${id}&${query}`,
            'agent',
            extra,
          )
          expect(bulk.json.docs ?? [], bulk.text).toEqual([])
          expect(await snapshot(id)).toBe(before)
        },
      )

      it.each([
        ['_status published', { _status: 'published' }],
        ['_status published, draft', { _status: 'published', draft: true }],
        [
          '_status published, draft:false',
          { _status: 'published', draft: false },
        ],
        ['a future publishedAt', { publishedAt: FUTURE }],
      ])('MCP create and update: %s', async (_name, extra) => {
        const theSlug = slug('denied')
        refusedByMcp(
          await mcp('agent', 'createPosts', {
            access: { visibility: 'public' },
            title: MARKER,
            slug: theSlug,
            slugLock: false,
            content: content('x'),
            ...extra,
          }),
        )
        expect(
          await rows(sql`SELECT id FROM posts WHERE slug = ${theSlug}`),
        ).toEqual([])

        const id = await draftPost()
        const before = await snapshot(id)
        refusedByMcp(await mcp('agent', 'updatePosts', { id, ...extra }))
        refusedByMcp(
          await mcp('agent', 'updatePosts', {
            where: JSON.stringify({ id: { equals: id } }),
            ...extra,
          }),
        )
        expect(await snapshot(id)).toBe(before)
      })

      it('GraphQL create, update, unpublish, duplicate, delete and restore', async () => {
        const id = await draftPost()
        const live = await publishedPost()
        const before = [await snapshot(id), await snapshot(live)]
        const [version] = await versionRows(id)
        const body = JSON.stringify(content('gql')).replace(/"(\w+)":/g, '$1:')
        const required = `access: { visibility: public }, content: ${body}`
        for (const mutation of [
          `createPost(data: { title: "${MARKER}", slug: "${slug('gql')}", ${required}, _status: published }) { id }`,
          `updatePost(id: ${id}, data: { ${required}, _status: published }) { id }`,
          `updatePost(id: ${id}, draft: true, data: { ${required}, publishedAt: "${FUTURE}" }) { id }`,
          `updatePost(id: ${live}, data: { ${required}, _status: draft }) { id }`,
          `updatePost(id: ${live}, draft: true, data: { ${required}, title: "x" }) { id }`,
          `updatePost(id: ${live}, draft: true, autosave: true, data: { ${required}, title: "x" }) { id }`,
          `duplicatePost(id: ${id}, data: { title: "x", slug: "${slug('gql')}", ${required} }) { id }`,
          `deletePost(id: ${id}) { id }`,
          `restoreVersionPost(id: ${String(version.id)}) { id }`,
        ]) {
          const reply = await graphql('agent', `mutation { ${mutation} }`)
          expect(statusCodes(reply), `${mutation}: ${reply.text}`).toEqual([
            403,
          ])
        }
        expect([await snapshot(id), await snapshot(live)]).toEqual(before)
      }, 60_000)

      it('cannot schedule a publish, run one, or enter the admin that schedules', async () => {
        const { canAccessAdmin, createLocalReq } = await import('payload')
        for (const as of LIMITED) {
          const { user } = await payload.auth({
            headers: new Headers({ Authorization: auth[as] }),
          })
          const req = await createLocalReq({ user: user as never }, payload)
          await expect(canAccessAdmin({ req }), as).rejects.toThrow()
        }

        // Even a job that names an agent as its user publishes nothing.
        const id = await draftPost()
        await payload.jobs.queue({
          task: 'schedulePublish',
          input: {
            type: 'publish',
            doc: { relationTo: 'posts', value: String(id) },
            user: { relationTo: 'users', value: ids.agent },
          } as never,
        })
        const [job] = await rows(
          sql`SELECT id FROM payload_jobs WHERE input->'doc'->>'value' = ${String(id)}`,
        )
        await payload.jobs.runByID({ id: job.id as number, silent: true })
        expect(await postRow(id)).toMatchObject({ _status: 'draft' })
      }, 60_000)

      it('refuses the same writes when access is overridden but the request is an agent’s', async () => {
        const user = {
          id: ids.agent,
          collection: 'users',
          role: 'agent',
        } as never
        const id = await draftPost()
        const live = await publishedPost()
        const before = [await snapshot(id), await snapshot(live)]
        const trusted = {
          collection: 'posts',
          overrideAccess: true,
          user,
        } as const
        await expect(
          payload.update({ ...trusted, id, data: { _status: 'published' } }),
        ).rejects.toMatchObject({ status: 403 })
        await expect(
          payload.update({
            ...trusted,
            id: live,
            data: { title: 'x' },
            draft: true,
          }),
        ).rejects.toMatchObject({ status: 403 })
        await expect(payload.delete({ ...trusted, id })).rejects.toMatchObject({
          status: 403,
        })
        await expect(
          payload.duplicate({ ...trusted, id }),
        ).rejects.toMatchObject({ status: 403 })
        expect([await snapshot(id), await snapshot(live)]).toEqual(before)
      }, 60_000)
    })

    describe('an agent cannot touch a post that is or was published', () => {
      const edits: [string, string, Record<string, unknown>][] = [
        ['edit', '', { title: 'x' }],
        ['draft save', 'draft=true', { title: 'x' }],
        ['autosave', 'draft=true&autosave=true', { title: 'x' }],
        ['unpublish', '', { _status: 'draft' }],
        ['unpublish all locales', 'unpublishAllLocales=true', {}],
        ['slug', 'draft=true', { slug: `${MARKER}-taken`, slugLock: false }],
        [
          'clear the marker',
          'draft=true',
          { everPublished: false, title: 'x' },
        ],
      ]

      const states: [string, () => Promise<number>][] = [
        ['published', publishedPost],
        [
          'published, with an owner draft over it',
          async () => {
            const id = await publishedPost()
            await payload.update({
              collection: 'posts',
              id,
              draft: true,
              data: { title: `${MARKER} pending` },
            })
            return id
          },
        ],
        [
          'unpublished',
          async () => {
            const id = await publishedPost()
            await payload.update({
              collection: 'posts',
              id,
              data: { _status: 'draft' },
            })
            return id
          },
        ],
        [
          'unpublished, date cleared, published versions pruned',
          async () => {
            const id = await publishedPost()
            await payload.update({
              collection: 'posts',
              id,
              data: { _status: 'draft', publishedAt: null },
            })
            await db().execute(
              sql`DELETE FROM _posts_v WHERE parent_id = ${id} AND version__status = 'published'`,
            )
            return id
          },
        ],
        [
          'published by the previous release after the migration (no marker)',
          async () => {
            const id = await publishedPost()
            await db().execute(
              sql`UPDATE posts SET ever_published = NULL WHERE id = ${id}`,
            )
            await db().execute(
              sql`UPDATE _posts_v SET version_ever_published = NULL WHERE parent_id = ${id}`,
            )
            return id
          },
        ],
        [
          'published and unpublished by the previous release (no marker)',
          async () => {
            const id = await publishedPost()
            await payload.update({
              collection: 'posts',
              id,
              data: { _status: 'draft' },
            })
            await db().execute(
              sql`UPDATE posts SET ever_published = NULL WHERE id = ${id}`,
            )
            await db().execute(
              sql`UPDATE _posts_v SET version_ever_published = NULL WHERE parent_id = ${id}`,
            )
            return id
          },
        ],
        [
          'a draft an owner put a date on',
          async () => {
            const id = await draftPost()
            await payload.update({
              collection: 'posts',
              id,
              data: { publishedAt: FUTURE },
            })
            return id
          },
        ],
        [
          'a draft with a scheduled publish',
          async () => {
            const id = await draftPost()
            await payload.jobs.queue({
              task: 'schedulePublish',
              waitUntil: new Date(FUTURE),
              input: {
                type: 'publish',
                doc: { relationTo: 'posts', value: String(id) },
                user: { relationTo: 'users', value: ids.owner },
              } as never,
            })
            return id
          },
        ],
      ]

      it.each(states)(
        'REST and MCP: %s',
        async (_name, make) => {
          const id = await make()
          const before = await snapshot(id)
          for (const [name, query, data] of edits) {
            const byId = await call(
              'PATCH',
              `/posts/${id}?${query}`,
              'agent',
              data,
            )
            expect([401, 403], `${name}: ${byId.text}`).toContain(byId.status)
            const bulk = await call(
              'PATCH',
              `/posts?where[id][equals]=${id}&${query}`,
              'agent',
              data,
            )
            expect(bulk.json.docs ?? [], `${name} bulk: ${bulk.text}`).toEqual(
              [],
            )
            const tool = await mcp('agent', 'updatePosts', {
              id,
              ...data,
              ...(query.startsWith('draft') ? { draft: true } : {}),
            })
            expect(tool.text, name).not.toContain('updated successfully')
            expect(await snapshot(id), name).toBe(before)
          }
          refused(await call('DELETE', `/posts/${id}`, 'agent'))
          refused(await call('POST', `/posts/${id}/duplicate`, 'agent', {}))
          for (const { id: version } of await versionRows(id)) {
            for (const query of ['', '?draft=true']) {
              refused(
                await call(
                  'POST',
                  `/posts/versions/${String(version)}${query}`,
                  'agent',
                  {},
                ),
              )
            }
          }
          refusedByMcp(await mcp('agent', 'deletePosts', { id }))
          expect(await snapshot(id)).toBe(before)
        },
        120_000,
      )

      it('refuses restore, delete and duplicate on a never-published post too', async () => {
        const id = await draftPost()
        const before = await snapshot(id)
        const [version] = await versionRows(id)
        refused(
          await call(
            'POST',
            `/posts/versions/${String(version.id)}`,
            'agent',
            {},
          ),
        )
        refused(
          await call(
            'POST',
            `/posts/versions/${String(version.id)}?draft=true`,
            'agent',
            {},
          ),
        )
        refused(
          await call('POST', `/posts/${id}/duplicate?draft=true`, 'agent', {}),
        )
        refused(
          await call('POST', `/posts?duplicateFromID=${id}`, 'agent', {
            _status: 'published',
          }),
        )
        refused(await call('DELETE', `/posts/${id}`, 'agent'))
        refusedByMcp(await mcp('agent', 'deletePosts', { id }))
        refusedByMcp(
          await mcp('agent', 'deletePosts', {
            where: JSON.stringify({ id: { equals: id } }),
          }),
        )
        expect(await snapshot(id)).toBe(before)
      }, 60_000)

      it('refuses a bulk update, of drafts too, and leaves an owner’s edit lock', async () => {
        const mine = await draftPost()
        const live = await publishedPost()
        const before = [await snapshot(mine), await snapshot(live)]
        const lock = await payload.create({
          collection: 'payload-locked-documents',
          data: {
            document: { relationTo: 'posts', value: live },
            user: { relationTo: 'users', value: ids.owner },
          } as never,
        })
        const data = { title: `${MARKER} bulk` }
        for (const query of ['draft=true', 'overrideLock=true', '']) {
          refused(
            await call(
              'PATCH',
              `/posts?where[id][in]=${mine},${live}&${query}`,
              'agent',
              data,
            ),
          )
        }
        refusedByMcp(
          await mcp('agent', 'updatePosts', {
            ...data,
            where: JSON.stringify({ id: { in: [mine, live] } }),
          }),
        )
        expect([await snapshot(mine), await snapshot(live)]).toEqual(before)
        expect(
          await rows(
            sql`SELECT id FROM payload_locked_documents WHERE id = ${lock.id}`,
          ),
        ).toHaveLength(1)
        await payload.delete({
          collection: 'payload-locked-documents',
          id: lock.id,
        })
      }, 60_000)

      it('a schedule waits for an agent’s uncommitted edit, and closes the post to the next one', async () => {
        const id = await draftPost()
        const schedule = () =>
          payload.jobs.queue({
            task: 'schedulePublish',
            waitUntil: new Date(FUTURE),
            input: {
              type: 'publish',
              doc: { relationTo: 'posts', value: String(id) },
              user: { relationTo: 'users', value: ids.owner },
            } as never,
          })
        const jobs = () =>
          rows(
            sql`SELECT id FROM payload_jobs WHERE input->'doc'->>'value' = ${String(id)}`,
          )
        let queued = false
        await race(
          (transactionID) =>
            payload.update({
              collection: 'posts',
              id,
              data: { title: `${MARKER} unreviewed` },
              overrideAccess: false,
              user: {
                id: ids.agent,
                collection: 'users',
                role: 'agent',
              } as never,
              req: { transactionID } as never,
            }),
          () => schedule().then(() => (queued = true)),
          async () => {
            expect(queued).toBe(false)
            expect(await jobs()).toEqual([])
          },
        )
        expect(await jobs()).toHaveLength(1)
        refused(await call('PATCH', `/posts/${id}`, 'agent', { title: 'late' }))
      }, 60_000)

      it('a schedule waits for the lock an agent’s check takes', async () => {
        const id = await draftPost()
        const { sessions } = payload.db as unknown as PostgresAdapter
        await race(
          (transactionID) =>
            sessions[transactionID].db.execute(
              sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
            ),
          () =>
            payload.jobs.queue({
              task: 'schedulePublish',
              waitUntil: new Date(FUTURE),
              input: {
                type: 'publish',
                doc: { relationTo: 'posts', value: id },
              } as never,
            }),
        )
      }, 60_000)

      it('a save, a schedule and a delete each keep their place in the post’s queue while they wait for its row', async () => {
        // A row lock alone is not fair, so a save that keeps coming back could
        // hold off a delete or a schedule. The queue is an advisory lock, and
        // it only queues anything while the writer still holds it at the row.
        const writes: [string, (id: number) => Promise<unknown>][] = [
          [
            'save',
            (id) =>
              call('PATCH', `/posts/${id}`, 'agent', {
                title: `${MARKER} queued`,
              }),
          ],
          [
            'schedule',
            (id) =>
              payload.jobs.queue({
                task: 'schedulePublish',
                waitUntil: new Date(FUTURE),
                input: {
                  type: 'publish',
                  doc: { relationTo: 'posts', value: id },
                } as never,
              }),
          ],
          ['delete', (id) => call('DELETE', `/posts/${id}`, 'owner')],
        ]
        for (const [name, write] of writes) {
          const id = await draftPost()
          const { blocked, queued, outcome } = await holding(
            sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
            () => write(id),
            [490, id],
          )
          expect(blocked, name).toBe(true)
          expect(queued, name).toBe(true)
          const reply = outcome as Partial<Reply>
          if (reply.status !== undefined) {
            expect(reply.status, `${name} ${reply.text}`).toBe(200)
          }
        }
      }, 60_000)

      it('a delete of a post someone else is editing is refused before it waits for the post', async () => {
        // The edit-lock check can read on another connection than the delete's
        // (it does at a snapshot isolation level), so a delete must not be
        // holding the post yet when it runs.
        const id = await draftPost()
        const lock = await payload.create({
          collection: 'payload-locked-documents',
          data: {
            document: { relationTo: 'posts', value: id },
            user: { relationTo: 'users', value: ids.agent },
          } as never,
        })
        try {
          const { blocked, outcome } = await holding(
            sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
            () => call('DELETE', `/posts/${id}`, 'owner'),
          )
          expect(blocked).toBe(false)
          expect(outcome.status, outcome.text).toBe(423)
          expect(await postRow(id)).toBeDefined()
        } finally {
          await payload.delete({
            collection: 'payload-locked-documents',
            id: lock.id,
          })
        }
      }, 60_000)

      it.each(['agent', 'owner'] as const)(
        'the %s key sends one MCP call at a time, so no two share a transaction',
        async (key) => {
          const ids = [await draftPost(), await draftPost()]
          const before = [await snapshot(ids[0]), await snapshot(ids[1])]
          const edit = (id: number): [string, Record<string, unknown>] => [
            'updatePosts',
            { id, title: `${MARKER} batched` },
          ]
          const both = await mcpBatch(key, ids.map(edit))
          expect(both.status, both.text).toBe(413)
          expect([await snapshot(ids[0]), await snapshot(ids[1])]).toEqual(
            before,
          )
          const one = await mcpBatch(key, [edit(ids[0])])
          expect(one.status, one.text).toBe(200)
          expect(one.text).toContain('updated successfully')
        },
        60_000,
      )

      describe('a write whose transaction is gone', () => {
        type Ends = (req: PayloadRequest) => Promise<void>
        const ends: [string, Ends][] = [
          [
            // What Payload's `killTransaction` does.
            'rolled back and forgotten',
            async (req) => {
              await payload.db.rollbackTransaction(req.transactionID!)
              delete req.transactionID
            },
          ],
          [
            'committed',
            (req) => payload.db.commitTransaction(req.transactionID!),
          ],
          [
            'replaced by another',
            async (req) => {
              await payload.db.rollbackTransaction(req.transactionID!)
              req.transactionID =
                (await payload.db.beginTransaction()) ?? undefined
            },
          ],
        ]
        /** Run `work` with `hook` added to one of a collection's hook lists. */
        const withHook = async <T>(
          collection: 'media' | 'posts',
          list: 'beforeChange' | 'beforeValidate',
          hook: (args: { req: PayloadRequest }) => Promise<void>,
          work: () => Promise<T>,
        ): Promise<T> => {
          const { hooks } = payload.collections[collection].config
          const before = hooks[list]
          let ran = 0
          hooks[list] = [
            ...(before as never[]),
            (async (args: { req: PayloadRequest }) => {
              ran += 1
              await hook(args)
            }) as never,
          ]
          try {
            return await work()
          } finally {
            hooks[list] = before as never
            expect(ran, 'the hook did not run').toBeGreaterThan(0)
          }
        }
        const open = () =>
          Object.keys((payload.db as unknown as PostgresAdapter).sessions)

        describe.each(ends)('%s after the check', (ending, end) => {
          it('stores no edit of a post', async () => {
            const id = await draftPost()
            const before = await snapshot(id)
            const reply = await withHook(
              'posts',
              'beforeChange',
              ({ req }) => end(req),
              () =>
                call('PATCH', `/posts/${id}`, 'agent', {
                  title: `${MARKER} unchecked`,
                }),
            )
            expect(reply.status, reply.text).toBe(409)
            expect(reply.text).toContain(UNCHECKED_WRITE_ERROR)
            expect(await snapshot(id)).toBe(before)
            expect(open()).toEqual([])
          }, 60_000)

          it('stores no edit of an upload', async () => {
            const id = await uploadPng('agent')
            const row = () =>
              rows(sql`SELECT alt, updated_at FROM media WHERE id = ${id}`)
            const before = await row()
            const reply = await withHook(
              'media',
              'beforeChange',
              ({ req }) => end(req),
              () =>
                call('PATCH', `/media/${id}`, 'agent', {
                  alt: `${MARKER} unchecked`,
                }),
            )
            expect(reply.status, reply.text).toBe(409)
            expect(reply.text).toContain(UNCHECKED_WRITE_ERROR)
            expect(await row()).toEqual(before)
            expect(open()).toEqual([])
          }, 60_000)

          it('stores no version when it goes between the post and its version', async () => {
            const id = await draftPost()
            const row = await postRow(id)
            const before = await versionRows(id)
            const updateOne = payload.db.updateOne
            let ran = false
            payload.db.updateOne = async (args) => {
              const result = await updateOne(args)
              if (args.collection === 'posts') {
                ran = true
                await end(args.req as PayloadRequest)
              }
              return result
            }
            try {
              const reply = await call('PATCH', `/posts/${id}`, 'agent', {
                title: `${MARKER} unchecked`,
              })
              expect(reply.status, reply.text).toBe(409)
            } finally {
              payload.db.updateOne = updateOne
            }
            expect(ran).toBe(true)
            expect(await versionRows(id)).toEqual(before)
            // The refusal undoes nothing: a row the checked transaction had
            // already committed stays, and any other ending took it back.
            expect((await postRow(id)).title).toBe(
              ending === 'committed' ? `${MARKER} unchecked` : row.title,
            )
            expect(open()).toEqual([])
          }, 60_000)
        })

        it.each(ends.slice(0, 2))(
          'stores no new post: %s',
          async (_, end) => {
            const title = `${MARKER} unchecked ${randomUUID()}`
            const reply = await withHook(
              'posts',
              'beforeChange',
              ({ req }) => end(req),
              () =>
                call('POST', '/posts', 'agent', {
                  title,
                  slug: slug('unchecked'),
                  content: content('unchecked'),
                  _status: 'draft',
                }),
            )
            expect(reply.status, reply.text).toBe(409)
            expect(
              await rows(sql`SELECT id FROM posts WHERE title = ${title}`),
            ).toEqual([])
            expect(open()).toEqual([])
          },
          60_000,
        )

        it('is refused by the check itself, whoever writes', async () => {
          const id = await draftPost()
          const before = await snapshot(id)
          for (const as of ['agent', 'owner']) {
            const reply = await withHook(
              'posts',
              'beforeValidate',
              ({ req }) => ends[0][1](req),
              () =>
                call('PATCH', `/posts/${id}`, as, {
                  title: `${MARKER} unchecked`,
                }),
            )
            expect(reply.status, `${as} ${reply.text}`).toBe(500)
            expect(await snapshot(id)).toBe(before)
          }
          expect(open()).toEqual([])
        }, 60_000)

        it('a check of one post does not allow the write of another', async () => {
          const [one, other] = [await draftPost(), await draftPost()]
          const before = await snapshot(other)
          const user = { id: ids.agent, collection: 'users', role: 'agent' }
          await inTransaction(async (transactionID) => {
            const req = { transactionID, user } as never
            await payload.update({
              collection: 'posts',
              id: one,
              data: { title: `${MARKER} checked` },
              overrideAccess: false,
              user: user as never,
              req,
            })
            await expect(
              payload.db.updateOne({
                collection: 'posts',
                id: other,
                data: { title: `${MARKER} unchecked` },
                req,
              }),
            ).rejects.toThrow(UNCHECKED_WRITE_ERROR)
          })
          expect((await postRow(one)).title).toBe(`${MARKER} checked`)
          expect(await snapshot(other)).toBe(before)
        }, 60_000)

        it('deletes neither a post nor its versions', async () => {
          const id = await draftPost()
          const before = await snapshot(id)
          await expect(
            payload.delete({
              collection: 'posts',
              id,
              disableTransaction: true,
            }),
          ).rejects.toThrow('no longer active')
          expect(await snapshot(id)).toBe(before)
        }, 60_000)
      })

      it('an owner’s publish that prunes old versions does not queue behind the post’s writers', async () => {
        // The clean-up and a delete call the same method, and only a delete
        // queues: a publish holds the row by then, and would wait in the
        // opposite order from every other writer.
        const id = await draftPost()
        await db().execute(sql`
          INSERT INTO _posts_v (parent_id, version_title, version__status, created_at, updated_at)
          SELECT ${id}, 'old', 'draft', '2000-01-01', '2000-01-01'
            FROM generate_series(1, 60)`)
        const { blocked, outcome } = await holding(
          sql`SELECT pg_advisory_xact_lock(490, ${id})`,
          () =>
            call('PATCH', `/posts/${id}`, 'owner', {
              _status: 'published',
              title: `${MARKER} pruned`,
            }),
        )
        expect(outcome.status, outcome.text).toBe(200)
        expect(blocked).toBe(false)
        expect(
          (await versionRows(id)).filter(({ title }) => title === 'old').length,
        ).toBeLessThan(60)
      }, 60_000)

      it('a schedule whose commit fails says so', async () => {
        const id = await draftPost()
        const commit = vi
          .spyOn(payload.db, 'commitTransaction')
          .mockImplementationOnce((key) => payload.db.rollbackTransaction(key))
        try {
          await expect(
            payload.jobs.queue({
              task: 'schedulePublish',
              waitUntil: new Date(FUTURE),
              input: {
                type: 'publish',
                doc: { relationTo: 'posts', value: id },
              } as never,
            }),
          ).rejects.toThrow('not stored')
        } finally {
          commit.mockRestore()
        }
      }, 60_000)

      it('a schedule queued inside the transaction that wrote the post goes through', async () => {
        const id = await draftPost()
        await inTransaction(async (transactionID) => {
          const req = { transactionID } as never
          await payload.update({
            collection: 'posts',
            id,
            draft: true,
            data: { title: `${MARKER} same transaction` },
            req,
          })
          const input = {
            type: 'publish',
            doc: { relationTo: 'posts', value: id },
          }
          await payload.jobs.queue({
            task: 'schedulePublish',
            waitUntil: new Date(FUTURE),
            input: input as never,
            req,
          })
        })
        expect(
          await rows(
            sql`SELECT id FROM payload_jobs WHERE input->'doc'->>'value' = ${String(id)}`,
          ),
        ).toHaveLength(1)
      }, 60_000)

      it('a schedule that waits behind a delete is refused, and goes through when the delete is undone', async () => {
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
        const jobs = (id: number) =>
          rows(
            sql`SELECT id FROM payload_jobs WHERE input->'doc'->>'value' = ${String(id)}`,
          )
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
          expect(
            Object.keys((payload.db as unknown as PostgresAdapter).sessions),
          ).toEqual([])

          // In a caller's own transaction, the refusal leaves it to the caller.
          await inTransaction(async (transactionID) => {
            const req = { transactionID } as never
            await payload.delete({ collection: 'posts', id: own, req })
            await expect(schedule(own, req)).rejects.toThrow(POST_GONE_ERROR)
          })
          expect(await postRow(own)).toBeUndefined()
          expect(await jobs(own)).toEqual([])
        } finally {
          // `cleanup` finds a job by its post, and these are gone.
          await db().execute(
            sql`DELETE FROM payload_jobs WHERE input->'doc'->>'value' IN (${String(deleted)}, ${String(own)})`,
          )
        }

        const kept = await draftPost()
        const { blocked } = await holding(
          sql`DELETE FROM posts WHERE id = ${kept}`,
          () => schedule(kept),
        )
        expect(blocked).toBe(true)
        expect(await jobs(kept)).toHaveLength(1)
      }, 60_000)

      it('no write stores the marker as false over a true one', async () => {
        const id = await draftPost()
        const hooks = payload.collections.posts.config.hooks.beforeChange
        const publishMeanwhile = async ({ req }: { req: PayloadRequest }) => {
          const { sessions } = payload.db as unknown as PostgresAdapter
          await sessions[(await req.transactionID)!].db.execute(
            sql`UPDATE posts SET ever_published = true WHERE id = ${id}`,
          )
        }
        hooks.push(publishMeanwhile)
        try {
          const save = await call('PATCH', `/posts/${id}`, 'owner', {
            title: `${MARKER} slow`,
            everPublished: false,
          })
          expect(save.status, save.text).toBe(200)
        } finally {
          hooks.splice(hooks.indexOf(publishMeanwhile), 1)
        }
        expect(await postRow(id)).toMatchObject({
          ever_published: true,
          title: `${MARKER} slow`,
        })
      }, 60_000)

      it('every write but an owner’s publish holds the row from its check until it commits', async () => {
        const id = await draftPost()
        const hooks = payload.collections.posts.config.hooks.beforeChange
        let seen: string[] = []
        const probe = async () => {
          // `KEY SHARE` is what a related post's save takes on this row: it must
          // pass, or two posts that list each other deadlock.
          for (const lock of ['NO KEY UPDATE', 'KEY SHARE']) {
            await db()
              .execute(
                sql`SELECT id FROM posts WHERE id = ${id} FOR ${sql.raw(lock)} NOWAIT`,
              )
              .then(
                () => seen.push(`${lock} free`),
                (error: Error & { cause?: { code?: string } }) => {
                  // `lock_not_available`: anything else is not an answer.
                  if (error.cause?.code !== '55P03') throw error
                  seen.push(`${lock} held`)
                },
              )
          }
        }
        hooks.push(probe)
        try {
          const held = ['NO KEY UPDATE held', 'KEY SHARE free']
          const free = ['NO KEY UPDATE free', 'KEY SHARE free']
          for (const [as, query, data, expected] of [
            ['agent', '', {}, held],
            ['owner', '', {}, held],
            ['owner', 'draft=true', { publishedAt: FUTURE }, held],
            ['owner', 'draft=true&autosave=true', {}, held],
            ['owner', '', { _status: 'published' }, free],
          ] as const) {
            seen = []
            const edit = await call('PATCH', `/posts/${id}?${query}`, as, {
              title: `${MARKER} held`,
              ...data,
            })
            expect(edit.status, edit.text).toBe(200)
            expect(seen, `${as} ${query}`).toEqual(expected)
          }
        } finally {
          hooks.splice(hooks.indexOf(probe), 1)
        }
      }, 60_000)

      it('an edit that waits behind a schedule is refused when it commits', async () => {
        const id = await draftPost()
        const { drizzle, sessions } = payload.db as unknown as PostgresAdapter
        const edit = await race(
          (transactionID) =>
            sessions[transactionID].db.execute(
              sql`SELECT id FROM posts WHERE id = ${id} FOR UPDATE`,
            ),
          () => call('PATCH', `/posts/${id}`, 'agent', { title: 'raced' }),
          () =>
            drizzle.execute(
              sql`INSERT INTO payload_jobs (task_slug, input) VALUES ('schedulePublish', ${JSON.stringify(
                {
                  type: 'publish',
                  doc: { relationTo: 'posts', value: String(id) },
                },
              )}::jsonb)`,
            ),
        )
        refused(edit)
      }, 60_000)

      it('cannot clear a date that only the draft version, or only the live row, holds', async () => {
        const onVersion = await draftPost()
        await payload.update({
          collection: 'posts',
          id: onVersion,
          draft: true,
          data: { publishedAt: FUTURE },
        })
        const onRow = await draftPost()
        await db().execute(
          sql`UPDATE posts SET published_at = now() WHERE id = ${onRow}`,
        )
        for (const id of [onVersion, onRow]) {
          const before = await snapshot(id)
          for (const query of ['', 'draft=true']) {
            refused(
              await call('PATCH', `/posts/${id}?${query}`, 'agent', {
                title: 'x',
                publishedAt: null,
              }),
            )
          }
          expect(await snapshot(id)).toBe(before)
        }
      }, 60_000)

      it.each([
        ['a published version', true, 'draft', false],
        ['a live status', false, 'published', false],
        ['a marked version', false, 'draft', true],
      ])(
        'one sign of publication is enough: only %s',
        async (_name, keepVersion, status, marked) => {
          const id = await publishedPost()
          await db().execute(
            sql`UPDATE posts SET ever_published = NULL, published_at = NULL, _status = ${status} WHERE id = ${id}`,
          )
          await db().execute(
            sql`UPDATE _posts_v SET version_ever_published = NULL, version_published_at = NULL, latest = NULL WHERE parent_id = ${id}`,
          )
          await db().execute(
            keepVersion
              ? sql`INSERT INTO _posts_v (parent_id, version_title, version_slug, version__status, latest) SELECT id, title, slug, 'draft', true FROM posts WHERE id = ${id}`
              : sql`UPDATE _posts_v SET version__status = 'draft', latest = true WHERE parent_id = ${id}`,
          )
          if (marked) {
            await db().execute(
              sql`UPDATE _posts_v SET version_ever_published = true WHERE parent_id = ${id}`,
            )
          }
          const before = await snapshot(id)
          refused(
            await call('PATCH', `/posts/${id}`, 'agent', {
              title: 'x',
              _status: 'draft',
              content: content('x'),
            }),
          )
          expect(await snapshot(id)).toBe(before)
        },
        60_000,
      )

      it('saves only complete posts, with no internal reference and a slug of their own', async () => {
        const id = await draftPost()
        const live = await publishedPost()
        const before = await snapshot(id)
        const link = (relationTo: string | string[]) => ({
          root: {
            ...content('x').root,
            children: [
              {
                type: 'paragraph',
                version: 1,
                children: [
                  {
                    type: 'link',
                    version: 3,
                    children: [],
                    fields: {
                      linkType: 'internal',
                      doc: { relationTo, value: ids.owner },
                    },
                  },
                ],
              },
            ],
          },
        })
        for (const flag of [
          'unpublishAllLocales=true',
          'publishAllLocales=true',
          'publishSpecificLocale=en',
        ]) {
          for (const data of [{ title: 'x' }, { parent: null }]) {
            refused(await call('PATCH', `/posts/${id}?${flag}`, 'agent', data))
          }
        }
        for (const query of ['draft=true', 'draft=true&autosave=true', '']) {
          const incomplete = await call(
            'PATCH',
            `/posts/${id}?${query}`,
            'agent',
            { title: null },
          )
          expect(incomplete.status, incomplete.text).toBe(400)
          for (const relationTo of [
            'users',
            ['posts', 'users'],
            'payload-mcp-api-keys',
          ]) {
            refused(
              await call('PATCH', `/posts/${id}?${query}`, 'agent', {
                content: link(relationTo),
              }),
            )
          }
          refused(
            await call('PATCH', `/posts/${id}?${query}`, 'agent', {
              slug: (await postRow(live)).slug,
              slugLock: false,
            }),
          )
        }
        // A slug of digits, sent as a number, is the same slug. No fixture is
        // ever committed without the marker: other files read this database.
        const numeric = Date.now()
        const numbered = await draftPost()
        const { sessions } = payload.db as unknown as PostgresAdapter
        const transactionID = (await payload.db.beginTransaction()) as string
        try {
          await sessions[transactionID].db.execute(
            sql`UPDATE posts SET slug = ${String(numeric)} WHERE id = ${numbered}`,
          )
          await expect(
            payload.update({
              collection: 'posts',
              id,
              data: { slug: numeric as never, slugLock: false },
              overrideAccess: false,
              user: {
                id: ids.agent,
                collection: 'users',
                role: 'agent',
              } as never,
              req: { transactionID } as never,
            }),
          ).rejects.toMatchObject({ status: 403 })
        } finally {
          await payload.db.rollbackTransaction(transactionID)
        }
        const pending = slug('pending')
        await payload.update({
          collection: 'posts',
          id: live,
          draft: true,
          data: { slug: pending, slugLock: false },
        })
        refused(
          await call('PATCH', `/posts/${id}`, 'agent', {
            slug: pending,
            slugLock: false,
          }),
        )
        refused(
          await call('POST', '/posts', 'agent', {
            title: MARKER,
            slug: (await postRow(live)).slug,
            slugLock: false,
            content: content('x'),
          }),
        )
        expect(await snapshot(id)).toBe(before)
      }, 60_000)

      it('an edit that waits behind an owner’s publish is refused when it commits', async () => {
        const id = await draftPost()
        const edit = await race(
          (transactionID) =>
            payload.update({
              collection: 'posts',
              id,
              data: { _status: 'published' },
              req: { transactionID } as never,
            }),
          () =>
            call('PATCH', `/posts/${id}?draft=true`, 'agent', {
              title: 'raced',
            }),
        )
        refused(edit)
        expect((await versionRows(id)).map((v) => v.title)).not.toContain(
          'raced',
        )
      }, 60_000)
    })

    describe('an agent cannot reach media that is not its own, or a file that is', () => {
      it.each([
        [
          'svg',
          'x.svg',
          'image/svg+xml',
          '<svg xmlns="http://www.w3.org/2000/svg"/>',
        ],
        [
          'svg named png',
          'x.png',
          'image/png',
          '<svg xmlns="http://www.w3.org/2000/svg"/>',
        ],
        ['pdf', 'x.pdf', 'application/pdf', '%PDF-1.4\n%%EOF'],
        [
          'html named png',
          'x.png',
          'image/png',
          '<html><script>1</script></html>',
        ],
      ])('upload: %s', async (_name, name, type, bytes) => {
        const reply = await upload(
          'agent',
          { name, type, bytes },
          `${MARKER} denied`,
        )
        refused(reply)
        expect(
          await rows(
            sql`SELECT id FROM media WHERE alt = ${`${MARKER} denied`}`,
          ),
        ).toEqual([])
      })

      it('upload: a png that calls itself svg, and a png named html', async () => {
        const bytes = await png()
        refused(
          await upload('agent', {
            name: 'x.svg',
            type: 'image/svg+xml',
            bytes,
          }),
        )
        refused(
          await upload('agent', { name: 'x.html', type: 'image/png', bytes }),
        )
      })

      it('upload: a client-upload reference to stored bytes', async () => {
        const own = await uploadPng('owner')
        const [{ filename }] = await rows(
          sql`SELECT filename FROM media WHERE id = ${own}`,
        )
        const form = new FormData()
        form.set(
          'file',
          JSON.stringify({
            clientUploadContext: {},
            collectionSlug: 'media',
            filename,
            mimeType: 'image/png',
            size: 1,
          }),
        )
        form.set('_payload', JSON.stringify({ alt: `${MARKER} reference` }))
        const reply = await call('POST', '/media', 'agent', form)
        expect(reply.status, reply.text).toBeGreaterThanOrEqual(400)
        expect(
          await rows(
            sql`SELECT id FROM media WHERE alt = ${`${MARKER} reference`}`,
          ),
        ).toEqual([])
      })

      it('others’ uploads, unattributed uploads, replacement, crop, delete, and the owner column', async () => {
        const bytes = await png()
        const mine = await uploadPng('agent')
        const theirs = await uploadPng('otherAgent')
        const owners = await uploadPng('owner')
        const server = (
          await payload.create({
            collection: 'media',
            data: { alt: `${MARKER} server` },
            file: {
              data: bytes,
              mimetype: 'image/png',
              name: `${slug('server')}.png`,
              size: bytes.length,
            },
          })
        ).id
        const all = () =>
          rows(
            sql`SELECT id, alt, filename, filesize, uploaded_by::int AS uploaded_by, focal_x, focal_y, created_at FROM media WHERE id IN (${mine}, ${theirs}, ${owners}, ${server}) ORDER BY id`,
          )
        const before = await all()
        expect(before.map((row) => row.uploaded_by)).toEqual([
          ids.agent,
          ids.otherAgent,
          null,
          null,
        ])

        const file = { name: 'new.png', type: 'image/png', bytes }
        for (const id of [theirs, owners, server]) {
          refused(await call('PATCH', `/media/${id}`, 'agent', { alt: 'x' }))
          refused(await upload('agent', file, 'x', 'PATCH', `/media/${id}`))
          const bulk = await call(
            'PATCH',
            `/media?where[id][equals]=${id}`,
            'agent',
            { alt: 'x' },
          )
          expect(bulk.json.docs ?? []).toEqual([])
          expect(
            (await mcp('agent', 'updateMedia', { id, alt: 'x' })).text,
          ).not.toContain('updated successfully')
          refused(await call('DELETE', `/media/${id}`, 'agent'))
        }
        refused(await upload('agent', file, 'x', 'PATCH', `/media/${mine}`))
        refused(
          await upload(
            'agent',
            file,
            'x',
            'PATCH',
            `/media?where[id][equals]=${mine}`,
          ),
        )
        refused(
          await call(
            'PATCH',
            `/media/${mine}?uploadEdits[focalPoint][x]=1&uploadEdits[focalPoint][y]=1`,
            'agent',
            { alt: 'x' },
          ),
        )
        for (const data of [
          { focalX: 1, focalY: 1 },
          { alt: 'x', createdAt: '2020-01-01T00:00:00.000Z' },
        ]) {
          refused(await call('PATCH', `/media/${mine}`, 'agent', data))
        }
        refused(
          await upload(
            'agent',
            file,
            'x',
            'POST',
            '/media?uploadEdits[crop][x]=0&uploadEdits[crop][y]=0&uploadEdits[crop][width]=50&uploadEdits[crop][height]=50&uploadEdits[widthInPixels]=2&uploadEdits[heightInPixels]=2',
          ),
        )
        refused(await call('POST', `/media/${mine}/duplicate`, 'agent', {}))
        refused(await call('DELETE', `/media/${mine}`, 'agent'))
        expect(await all()).toEqual(before)

        refused(
          await call('PATCH', `/media/${mine}`, 'agent', {
            uploadedBy: ids.owner,
          }),
        )
        await call('PATCH', `/media/${server}`, 'owner', {
          uploadedBy: ids.agent,
        })
        expect((await all()).map((row) => row.uploaded_by)).toEqual(
          before.map((row) => row.uploaded_by),
        )
      }, 120_000)

      it('nothing a visitor can read is related to an account or a key', () => {
        // A public read can sort and filter through a relationship, and which
        // fields that reaches is Payload's to decide: no relationship, nothing
        // to reach.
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
        for (const collection of config.collections) {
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

      it('never sends the uploader to a reader', async () => {
        const id = await uploadPng('agent')
        const anonymous = await call('GET', `/media/${id}?depth=2`, null)
        expect(anonymous.text).not.toContain('uploadedBy')
        const local = await payload.findByID({
          collection: 'media',
          id,
          depth: 2,
        })
        expect(JSON.stringify(local)).not.toContain('uploadedBy')
      })
    })

    describe('an agent cannot change access', () => {
      it('its own account or anyone else’s, by any route', async () => {
        const before = await rows(
          sql`SELECT id, email, name, role, hash, salt FROM users WHERE email LIKE ${`${MARKER}%`} ORDER BY id`,
        )
        for (const as of LIMITED) {
          for (const target of ['agent', 'owner', 'otherAgent', 'none']) {
            for (const data of [
              { role: 'owner' },
              { email: `${MARKER}-taken@example.test` },
              { password: 'changed' },
              { name: 'changed' },
            ]) {
              refused(await call('PATCH', `/users/${ids[target]}`, as, data))
              const bulk = await call(
                'PATCH',
                `/users?where[id][equals]=${ids[target]}`,
                as,
                data,
              )
              expect(bulk.json.docs ?? []).toEqual([])
            }
            refused(await call('DELETE', `/users/${ids[target]}`, as))
            refused(
              await call('POST', '/users/unlock', as, {
                email: `${MARKER}-${target.toLowerCase()}@example.test`,
              }),
            )
          }
          refused(
            await call('POST', '/users', as, {
              email: `${MARKER}-new@example.test`,
              password,
              role: 'owner',
            }),
          )
          const me = await graphql(
            as,
            `mutation { updateUser(id: ${ids.agent}, data: { role: owner }) { id } }`,
          )
          expect(statusCodes(me), me.text).toEqual([403])
        }
        expect(
          await rows(
            sql`SELECT id, email, name, role, hash, salt FROM users WHERE email LIKE ${`${MARKER}%`} ORDER BY id`,
          ),
        ).toEqual(before)
      }, 120_000)

      it('a token password reset works for an owner only', async () => {
        for (const [name, works] of [
          ['agent', false],
          ['none', false],
          ['otherOwner', true],
        ] as const) {
          const [{ email, hash }] = await rows(
            sql`SELECT email, hash FROM users WHERE id = ${ids[name]}`,
          )
          const token = await payload.forgotPassword({
            collection: 'users',
            data: { email: String(email) },
            disableEmail: true,
          })
          const reply = await call('POST', '/users/reset-password', null, {
            password,
            token,
          })
          const [after] = await rows(
            sql`SELECT hash, role FROM users WHERE id = ${ids[name]}`,
          )
          expect(reply.status, reply.text).toBe(works ? 200 : 403)
          expect(after.hash !== hash).toBe(works)
        }
        // A reset ends every session of the account it worked for.
        const login = await call('POST', '/users/login', null, {
          email: `${MARKER}-otherowner@example.test`,
          password,
        })
        auth.otherOwner = `JWT ${String(login.json.token)}`
      }, 60_000)

      it('no preference row is written or deleted, and an owner’s still are', async () => {
        const key = `${MARKER}-preference`
        for (const as of LIMITED) {
          const path = `/payload-preferences/${key}`
          const stored = () =>
            rows(sql`SELECT value FROM payload_preferences WHERE key = ${key}`)
          const owner = as === 'agent' ? ids.agent : ids.owner
          const mine = await payload.create({
            collection: 'payload-preferences',
            data: { key, value: { mine: true } } as never,
            user: { id: owner, collection: 'users' } as never,
          })
          try {
            const before = await stored()
            expect(before).toHaveLength(1)
            for (const reply of [
              await call('POST', path, as, { value: { x: 1 } }),
              await call('DELETE', path, as),
            ]) {
              expect([401, 403], `${as}: ${reply.text}`).toContain(reply.status)
            }
            expect(await stored(), as).toEqual(before)
          } finally {
            await payload.delete({
              collection: 'payload-preferences',
              id: mine.id,
            })
          }
        }
        const kept = await call(
          'POST',
          `/payload-preferences/${key}`,
          'owner',
          { value: { x: 1 } },
        )
        expect(kept.status, kept.text).toBe(200)
        await db().execute(
          sql`DELETE FROM payload_preferences WHERE key = ${key}`,
        )
      }, 60_000)

      it('MCP keys: none created, read, re-bound, rotated or deleted', async () => {
        const before = await rows(
          sql`SELECT id, label, user_id, api_key_index FROM payload_mcp_api_keys WHERE label LIKE ${`${MARKER}%`} ORDER BY id`,
        )
        for (const as of LIMITED) {
          refused(
            await call('POST', '/payload-mcp-api-keys', as, {
              apiKey: randomUUID(),
              enableAPIKey: true,
              label: `${MARKER} new`,
              user: ids.owner,
            }),
          )
          refused(await call('GET', '/payload-mcp-api-keys', as))
          for (const key of ['agentKey', 'ownerKey', 'noneKey']) {
            const path = `/payload-mcp-api-keys/${ids[key]}`
            refused(await call('GET', path, as))
            refused(await call('PATCH', path, as, { user: ids.owner }))
            refused(
              await call('PATCH', path, as, {
                apiKey: randomUUID(),
                enableAPIKey: true,
              }),
            )
            refused(await call('DELETE', path, as))
          }
        }
        expect(
          await rows(
            sql`SELECT id, label, user_id, api_key_index FROM payload_mcp_api_keys WHERE label LIKE ${`${MARKER}%`} ORDER BY id`,
          ),
        ).toEqual(before)
      }, 120_000)

      it('MCP: no write to any other collection', async () => {
        // No row has this id: a tool that were allowed would say so, and
        // nothing of the database's own is at stake if one is.
        const nothing = JSON.stringify({ id: { equals: 999999999 } })
        const named = { title: MARKER, slug: slug('tool') }
        const category = 'ai'
        const tools = [
          [
            'Pages',
            'pages',
            { ...named, draft: true, hero: { type: 'none' }, layout: [] },
          ],
          ['Projects', 'projects', named],
          ['TechStack', 'tech-stack', { name: MARKER, category }],
          ['Uses', 'uses', { ...named, category }],
          ['Categories', 'categories', named],
          ['Tags', 'tags', named],
          [
            'WorkHistory',
            'work-history',
            { company: MARKER, title: MARKER, startDate: FUTURE },
          ],
        ] as const
        for (const key of ['agent', 'none'] as const) {
          for (const [tool, , data] of tools) {
            refusedByMcp(await mcp(key, `create${tool}`, data))
            refusedByMcp(
              await mcp(key, `update${tool}`, {
                where: nothing,
                title: MARKER,
              }),
            )
            refusedByMcp(await mcp(key, `delete${tool}`, { where: nothing }))
          }
        }
        // The same calls by an owner's key: what was refused was the caller.
        for (const [tool, collection, data] of tools) {
          try {
            const created = await mcp('owner', `create${tool}`, data)
            expect(created.text, tool).toContain('created successfully')
          } finally {
            await payload.delete({
              collection,
              where: {
                [collection === 'tech-stack' ? 'name' : 'title']: {
                  equals: MARKER,
                },
              },
              overrideAccess: true,
            })
          }
        }
      }, 120_000)

      it('an account session is the only way to sign in to REST and GraphQL', () => {
        // A Payload upgrade that registers another strategy adds a principal:
        // decide what it may do before changing this list.
        expect(payload.authStrategies.map(({ name }) => name)).toEqual([
          'local-jwt',
        ])
      })

      it('preview: a roleless account and a key get no draft mode', async () => {
        const { GET } = await import('../src/app/(frontend)/next/preview/route')
        const before = draft.enabled
        for (const as of ['none', 'agentKey', 'ownerKey', 'noneKey']) {
          const response = await GET(
            new Request('http://localhost:3000/next/preview?path=/', {
              headers: { Authorization: auth[as] },
            }) as never,
          )
          expect(response.status, as).toBe(403)
        }
        expect(draft.enabled).toBe(before)
      })

      it('a roleless account and a key sent as a session read what a visitor reads', async () => {
        const id = await draftPost()
        for (const as of ['none', 'agentKey', 'ownerKey', 'noneKey']) {
          expect(
            (await call('GET', `/posts/${id}?draft=true`, as)).status,
          ).toBe(404)
          expect((await call('GET', `/posts/versions`, as)).status).toBe(403)
        }
        refusedByMcp(
          await mcp('none', 'createPosts', {
            access: { visibility: 'public' },
            title: MARKER,
            slug: slug('none'),
            slugLock: false,
            content: content('x'),
          }),
        )
        expect(
          (await mcp('none', 'findPosts', { id, draft: true })).text,
        ).not.toContain(`${MARKER} draft`)
      }, 60_000)
    })

    describe('gated bodies', () => {
      it('reach an owner and an agent, and nobody else', async () => {
        const post = await createFixturePost(payload, {
          data: {
            title: `${MARKER} gated`,
            slug: slug('gated'),
            content: content('gated'),
            _status: 'published',
            access: { visibility: 'gated' },
          },
        })
        for (const [as, seen] of [
          ['owner', true],
          ['agent', true],
          ['none', false],
          ['ownerKey', false],
          [null, false],
        ] as const) {
          const reply = await call('GET', `/posts/${post.id}`, as)
          expect(reply.status, String(as)).toBe(200)
          expect(Boolean(reply.json.content), String(as)).toBe(seen)
        }
      }, 60_000)
    })

    describe('an owner account behaves as before', () => {
      it('publishes, edits, unpublishes, restores, duplicates and deletes over REST', async () => {
        const created = await call('POST', '/posts', 'owner', {
          title: `${MARKER} owner`,
          slug: slug('owner'),
          content: content('x'),
          _status: 'published',
        })
        expect(created.status, created.text).toBe(201)
        const { id } = created.json.doc as { id: number }
        expect(await postRow(id)).toMatchObject({
          _status: 'published',
          ever_published: true,
        })
        expect(
          (
            await call('PATCH', `/posts/${id}?draft=true`, 'owner', {
              title: `${MARKER} edit`,
            })
          ).status,
        ).toBe(200)
        expect(
          (await call('PATCH', `/posts/${id}`, 'owner', { _status: 'draft' }))
            .status,
        ).toBe(200)
        expect(await postRow(id)).toMatchObject({
          _status: 'draft',
          ever_published: true,
        })
        const [version] = await versionRows(id)
        expect(
          (
            await call(
              'POST',
              `/posts/versions/${String(version.id)}`,
              'owner',
              {},
            )
          ).status,
        ).toBe(200)
        expect(await postRow(id)).toMatchObject({ ever_published: true })
        const copy = await call(
          'POST',
          `/posts/${id}/duplicate?draft=true`,
          'owner',
          { slug: slug('copy'), slugLock: false },
        )
        expect(copy.status, copy.text).toBeLessThan(300)
        const copied = await postRow((copy.json.doc as { id: number }).id)
        expect(copied).toMatchObject({
          _status: 'draft',
          ever_published: false,
        })
        expect(
          (await call('GET', '/posts/versions?limit=1', 'owner')).status,
        ).toBe(200)
        expect((await call('DELETE', `/posts/${id}`, 'owner')).status).toBe(200)
      }, 60_000)

      it('a draft an agent wrote is the owner’s to publish, and then not the agent’s to edit', async () => {
        const created = await call('POST', '/posts?draft=true', 'agent', {
          title: `${MARKER} handover`,
          slug: slug('handover'),
          content: content('x'),
        })
        const { id } = created.json.doc as { id: number }
        const published = await call('PATCH', `/posts/${id}`, 'owner', {
          _status: 'published',
        })
        expect(published.status, published.text).toBe(200)
        refused(
          await call('PATCH', `/posts/${id}?draft=true`, 'agent', {
            title: 'x',
          }),
        )
      }, 60_000)

      it('an MCP key linked to an owner publishes; one linked to an agent does not (it acts as its account)', async () => {
        const id = await draftPost()
        refusedByMcp(
          await mcp('agent', 'updatePosts', { id, _status: 'published' }),
        )
        const reply = await mcp('owner', 'updatePosts', {
          id,
          _status: 'published',
        })
        expect(reply.text).toContain('updated successfully')
        expect(await postRow(id)).toMatchObject({ _status: 'published' })

        // The account's role now decides, not the key's when it was made.
        const other = await draftPost()
        await db().execute(
          sql`UPDATE users SET role = 'agent' WHERE id = ${ids.owner}`,
        )
        try {
          refusedByMcp(
            await mcp('owner', 'updatePosts', {
              id: other,
              _status: 'published',
            }),
          )
        } finally {
          await db().execute(
            sql`UPDATE users SET role = 'owner' WHERE id = ${ids.owner}`,
          )
        }
        expect(await postRow(other)).toMatchObject({ _status: 'draft' })
      }, 60_000)

      it('edits and uploads any media type, and replaces a file', async () => {
        const svg = await upload('owner', {
          name: `${slug('svg')}.svg`,
          type: 'image/svg+xml',
          bytes:
            '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        })
        expect(svg.status, svg.text).toBe(201)
        const agents = await uploadPng('agent')
        const replaced = await upload(
          'owner',
          { name: `${slug('new')}.png`, type: 'image/png', bytes: await png() },
          `${MARKER} replaced`,
          'PATCH',
          `/media/${agents}`,
        )
        expect(replaced.status, replaced.text).toBe(200)
        const [row] = await rows(
          sql`SELECT uploaded_by::int AS uploaded_by FROM media WHERE id = ${agents}`,
        )
        expect(row.uploaded_by).toBe(ids.agent)
      }, 60_000)

      it('manages its own account and agents, not another owner, and never its own role', async () => {
        expect(
          (
            await call('PATCH', `/users/${ids.owner}`, 'owner', {
              name: `${MARKER} me`,
            })
          ).status,
        ).toBe(200)
        expect(
          (
            await call('PATCH', `/users/${ids.otherAgent}`, 'owner', {
              password,
            })
          ).status,
        ).toBe(200)
        expect(
          (await call('PATCH', `/users/${ids.none}`, 'owner', { name: MARKER }))
            .status,
        ).toBe(200)
        refused(
          await call('PATCH', `/users/${ids.otherOwner}`, 'owner', {
            name: 'x',
          }),
        )
        refused(await call('DELETE', `/users/${ids.otherOwner}`, 'owner'))

        await call('PATCH', `/users/${ids.owner}`, 'owner', { role: 'agent' })
        const [own] = await rows(
          sql`SELECT role FROM users WHERE id = ${ids.owner}`,
        )
        expect(own.role).toBe('owner')

        const created = await call('POST', '/users', 'owner', {
          email: `${MARKER}-hired@example.test`,
          password,
        })
        expect(created.status, created.text).toBe(201)
        const { id } = created.json.doc as { id: number }
        const [hired] = await rows(sql`SELECT role FROM users WHERE id = ${id}`)
        expect(hired.role, 'a new account with no role is an agent').toBe(
          'agent',
        )
        expect((await call('DELETE', `/users/${id}`, 'owner')).status).toBe(200)
      }, 60_000)

      it('issues keys for itself and for agents, never for another owner, and revokes them', async () => {
        const issue = (user: number) =>
          call('POST', '/payload-mcp-api-keys', 'owner', {
            apiKey: randomUUID(),
            enableAPIKey: true,
            label: `${MARKER} issued`,
            user,
          })
        for (const user of [ids.owner, ids.otherAgent]) {
          const reply = await issue(user)
          expect(reply.status, reply.text).toBe(201)
          const { id } = reply.json.doc as { id: number }
          const [row] = await rows(
            sql`SELECT user_id FROM payload_mcp_api_keys WHERE id = ${id}`,
          )
          expect(row.user_id).toBe(user)
          await call('PATCH', `/payload-mcp-api-keys/${id}`, 'owner', {
            user: ids.otherOwner,
          })
          const [after] = await rows(
            sql`SELECT user_id FROM payload_mcp_api_keys WHERE id = ${id}`,
          )
          expect(after.user_id, 'a key is never moved').toBe(user)
          expect(
            (await call('DELETE', `/payload-mcp-api-keys/${id}`, 'owner'))
              .status,
          ).toBe(200)
        }
        refused(await issue(ids.otherOwner))
        refused(await issue(ids.none))
        const listed = await call(
          'GET',
          '/payload-mcp-api-keys?limit=100&depth=0',
          'otherOwner',
        )
        expect(listed.status, listed.text).toBe(200)
        const users = (listed.json.docs as { user: number }[]).map(
          (key) => key.user,
        )
        expect(users).toContain(ids.agent)
        expect(users).not.toContain(ids.owner)
      }, 60_000)

      describe('what an owner does to an account is not undone by a request already running', () => {
        const account = async () => {
          const { email, id } = await payload.create({
            collection: 'users',
            data: {
              email: `${slug('raced')}@example.test`,
              name: MARKER,
              password,
              role: 'agent',
            },
          })
          const credentials = { email, password }
          const login = await call('POST', '/users/login', null, credentials)
          expect(login.status, login.text).toBe(200)
          auth.raced = `JWT ${String(login.json.token)}`
          return { credentials, id }
        }
        const stored = (id: number) =>
          rows(sql`SELECT role, hash, email FROM users WHERE id = ${id}`)
        type Raced = Awaited<ReturnType<typeof account>>
        /** A write the account may make, so only its access can refuse it. */
        const draft = () =>
          call('POST', '/posts?draft=true', 'raced', {
            title: `${MARKER} raced`,
            slug: slug('raced'),
            content: content('raced'),
          })
        const REQUESTS: [string, (raced: Raced) => Promise<Reply>][] = [
          [
            'login',
            ({ credentials }) =>
              call('POST', '/users/login', null, credentials),
          ],
          ['refresh', () => call('POST', '/users/refresh-token', 'raced')],
          [
            'GraphQL refresh',
            () => graphql('raced', 'mutation { refreshTokenUser { exp } }'),
          ],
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
            'another owner’s save',
            ({ id }) =>
              call('PATCH', `/users/${id}`, 'owner', { name: `${MARKER} new` }),
          ],
          [
            'another owner’s password change',
            ({ id }) =>
              call('PATCH', `/users/${id}`, 'owner', {
                password: randomUUID(),
              }),
          ],
        ]
        const CHANGES: [string, (id: number) => ReturnType<typeof sql>][] = [
          ['deleted', (id) => sql`DELETE FROM users WHERE id = ${id}`],
          [
            'role emptied',
            (id) => sql`UPDATE users SET role = NULL WHERE id = ${id}`,
          ],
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
          REQUESTS.flatMap(([request, run]) =>
            CHANGES.map(
              ([change, query]) => [change, request, query, run] as const,
            ),
          ),
        )(
          '%s, during a %s',
          async (change, request, query, run) => {
            const { sessions } = payload.db as unknown as PostgresAdapter
            const raced = await account()
            const before = await draft()
            expect(before.status, before.text).toBe(201)
            let after: Row[] = []
            const reply = await race(
              async (transactionID) => {
                const tx = sessions[transactionID].db
                await tx.execute(query(raced.id))
                after = (
                  await tx.execute(
                    sql`SELECT role, hash, email FROM users WHERE id = ${raced.id}`,
                  )
                ).rows as Row[]
              },
              () => run(raced),
            )
            expect(await stored(raced.id)).toEqual(after)
            // Forgot password reads the account after its own wait, so it
            // works on what is there.
            if (request !== 'forgot password') {
              expect(reply.text).toContain(ACCOUNT_CHANGED_ERROR)
            }
            // What the change took away stays gone: the access of a deleted or
            // role-less account, the old login of a changed one. (A session
            // already open outlives an email or password change, as before.)
            if (change === 'deleted' || change === 'role emptied') {
              refused(await draft())
            } else {
              refused(
                await call('POST', '/users/login', null, raced.credentials),
              )
            }
            await payload
              .delete({ collection: 'users', id: raced.id })
              .catch(() => undefined)
          },
          60_000,
        )

        const open = () =>
          Object.keys((payload.db as unknown as PostgresAdapter).sessions)

        it('serializes account writes on the advisory lock, so none starves a delete', async () => {
          // The fix for the starvation the authorization review measured: every
          // account write takes `pg_advisory_xact_lock(489, id)` first, so they
          // go one at a time and an owner's delete meets one competitor for the
          // row, not a stream of them. Proven deterministically here — a write
          // must wait behind a held advisory lock — and measured under load in
          // `_agent/evidence/2026-11-28-bp-portfolio-489-mutations-guard-accounts.log`
          // (delete ~150 ms with the lock, >25 s without).
          const { id } = await account()
          const { sessions } = payload.db as unknown as PostgresAdapter
          const holder = (await payload.db.beginTransaction()) as string
          await sessions[holder].db.execute(
            sql`SELECT pg_advisory_xact_lock(489, ${id})`,
          )
          let committed = false
          try {
            const write = call('POST', '/users/refresh-token', 'raced')
            // Not merely slow: the write must be *blocked* on a lock this
            // transaction holds, which is only the advisory lock. Without the
            // guard's lock nothing waits, and someoneWaitsFor throws.
            await someoneWaitsFor(holder)
            await payload.db.commitTransaction(holder)
            committed = true
            const done = await write
            expect(done.status, done.text).toBe(200)
          } finally {
            if (!committed) {
              await payload.db
                .rollbackTransaction(holder)
                .catch(() => undefined)
            }
          }
        }, 60_000)

        it('and keeps its place in that queue while it waits for the row', async () => {
          // An advisory lock taken on any connection but the write's own is
          // released at once and queues nothing, so ask while the write waits.
          const { id } = await account()
          const { blocked, queued, outcome } = await holding(
            sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`,
            () => call('POST', '/users/refresh-token', 'raced'),
            [489, id],
          )
          expect(blocked).toBe(true)
          expect(queued).toBe(true)
          expect(outcome.status, outcome.text).toBe(200)
        }, 60_000)

        it('and the same account’s parallel requests all finish', async () => {
          const raced = await account()
          const refreshed = await Promise.all(
            Array.from({ length: 8 }, () =>
              call('POST', '/users/refresh-token', 'raced'),
            ),
          )
          expect(refreshed.map(({ status }) => status)).toEqual(
            Array(8).fill(200),
          )
          const wrong = () =>
            Promise.all(
              Array.from({ length: 12 }, () =>
                call('POST', '/users/login', null, {
                  ...raced.credentials,
                  password: randomUUID(),
                }),
              ),
            )
          for (const { status, text } of await wrong()) {
            expect(status, text).toBe(401)
          }
          const locked = await call(
            'POST',
            '/users/login',
            null,
            raced.credentials,
          )
          expect(locked.status, locked.text).toBe(401)
          expect(open()).toEqual([])
        }, 60_000)

        it('nor by the lockout that ends its sessions', async () => {
          const { credentials, id } = await account()
          const { sessions } = payload.db as unknown as PostgresAdapter
          let after: Row[] = []
          const tries = async (count: number) =>
            Promise.all(
              Array.from({ length: count }, () =>
                call('POST', '/users/login', null, {
                  ...credentials,
                  password: randomUUID(),
                }),
              ),
            )
          await race(
            async (transactionID) => {
              const tx = sessions[transactionID].db
              await tx.execute(
                sql`UPDATE users SET role = NULL, login_attempts = 4 WHERE id = ${id}`,
              )
              after = (
                await tx.execute(
                  sql`SELECT role, hash, email FROM users WHERE id = ${id}`,
                )
              ).rows as Row[]
            },
            () => tries(6),
          )
          expect(await stored(id)).toEqual(after)
          expect(open()).toEqual([])
        }, 60_000)

        it('nor by a login that fails after it upgraded the password hash', async () => {
          const { credentials, id } = await account()
          const { sessions } = payload.db as unknown as PostgresAdapter
          const salt = randomUUID()
          const hash = pbkdf2Sync(
            password,
            salt,
            25_000,
            512,
            'sha256',
          ).toString('hex')
          await db().execute(
            sql`UPDATE users SET hash = ${hash}, salt = ${salt} WHERE id = ${id}`,
          )
          const { hooks } = payload.collections.users.config
          const { beforeLogin } = hooks
          // beforeLogin runs after login has upgraded the hash inside its own
          // transaction. Read it there, so the test proves the upgrade (and so
          // the stale-hash write the guard must allow) really happened, then
          // fail the login.
          let upgraded: unknown
          hooks.beforeLogin = [
            async ({ req }) => {
              const key = (await req.transactionID) as string
              upgraded = (
                (
                  await sessions[key].db.execute(
                    sql`SELECT hash FROM users WHERE id = ${id}`,
                  )
                ).rows[0] as Row
              ).hash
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
          expect(
            upgraded,
            'the opportunistic hash upgrade did not run',
          ).not.toBe(hash)
          expect(typeof upgraded).toBe('string')
          expect(open()).toEqual([])
          const [row] = await stored(id)
          expect(row.hash).toBe(hash)
          const deleted = await call('DELETE', `/users/${id}`, 'owner')
          expect(deleted.status, deleted.text).toBe(200)
        }, 60_000)

        it('and one that nobody races goes through, password reset included', async () => {
          const raced = await account()
          for (const [name, run] of REQUESTS.slice(0, 3)) {
            const reply = await run(raced)
            expect(reply.status, `${name} ${reply.text}`).toBe(200)
            expect(reply.text).not.toContain('"errors"')
          }
          const changed = randomUUID()
          const save = await call('PATCH', `/users/${raced.id}`, 'owner', {
            email: `${slug('renamed')}@example.test`,
            password: changed,
            role: 'owner',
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
          await db().execute(
            sql`UPDATE users SET role = NULL WHERE id = ${raced.id}`,
          )
        }, 60_000)
      })

      it('replaces a file an agent is editing the alt text of, and the edit is refused', async () => {
        const id = await uploadPng('agent')
        const file = () =>
          rows(sql`SELECT filename, filesize, alt FROM media WHERE id = ${id}`)
        const bytes = await png()
        let after: Row[] = []
        const { sessions } = payload.db as unknown as PostgresAdapter
        const edit = await race(
          async (transactionID) => {
            await payload.update({
              collection: 'media',
              id,
              data: { alt: `${MARKER} replaced` },
              file: {
                data: bytes,
                mimetype: 'image/png',
                name: `${slug('replaced')}.png`,
                size: bytes.length,
              },
              req: { transactionID } as PayloadRequest,
            })
            after = (
              await sessions[transactionID].db.execute(
                sql`SELECT filename, filesize, alt FROM media WHERE id = ${id}`,
              )
            ).rows as Row[]
          },
          () =>
            call('PATCH', `/media/${id}`, 'agent', { alt: `${MARKER} alt` }),
        )
        expect(edit.status, edit.text).toBe(409)
        expect(edit.text).toContain(AGENT_MEDIA_ERRORS.changed)
        expect(await file()).toEqual(after)
        const again = await call('PATCH', `/media/${id}`, 'agent', {
          alt: `${MARKER} alt`,
        })
        expect(again.status, again.text).toBe(200)
      }, 60_000)

      it('edits the alt text of an upload that a post being saved refers to', async () => {
        // A post save checks its references with KEY SHARE locks, which the
        // edit's own lock leaves alone; FOR UPDATE would wait, and deadlock.
        const id = await uploadPng('agent')
        const { blocked, outcome } = await holding(
          sql`SELECT id FROM media WHERE id = ${id} FOR KEY SHARE`,
          () =>
            call('PATCH', `/media/${id}`, 'agent', { alt: `${MARKER} shared` }),
        )
        expect(blocked).toBe(false)
        expect(outcome.status, outcome.text).toBe(200)
      }, 60_000)

      it('deletes a draft an agent is saving', async () => {
        const id = await draftPost()
        const { sessions } = payload.db as unknown as PostgresAdapter
        let saving = ''
        const deleted = await race(
          async (transactionID) => {
            // The locks a save takes, in the order it takes them.
            saving = transactionID
            await sessions[saving].db.execute(
              sql`SELECT pg_advisory_xact_lock(490, ${id})`,
            )
            await sessions[saving].db.execute(
              sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
            )
          },
          () => call('DELETE', `/posts/${id}`, 'owner'),
          async () => {
            // A save writes its version while it holds the post.
            await sessions[saving].db.execute(
              sql`UPDATE _posts_v SET updated_at = now() WHERE parent_id = ${id}`,
            )
          },
        )
        expect(deleted.status, deleted.text).toBe(200)
        expect(await postRow(id)).toBeUndefined()
      }, 60_000)

      it('writes other collections, globals, redirects and jobs as before', async () => {
        const tag = await call('POST', '/tags', 'owner', {
          title: `${MARKER} tag`,
          slug: slug('tag'),
        })
        expect(tag.status, tag.text).toBe(201)
        expect(
          (
            await call(
              'DELETE',
              `/tags/${(tag.json.doc as { id: number }).id}`,
              'owner',
            )
          ).status,
        ).toBe(200)
        const id = await draftPost()
        const redirect = await call('POST', '/redirects', 'owner', {
          from: `/${slug('from')}`,
          to: {
            type: 'reference',
            reference: { relationTo: 'posts', value: id },
          },
          type: '301',
        })
        expect(redirect.status, redirect.text).toBe(201)
        expect(
          (
            await call(
              'DELETE',
              `/redirects/${(redirect.json.doc as { id: number }).id}`,
              'owner',
            )
          ).status,
        ).toBe(200)
        // The footer is a row every file shares: undone, never committed.
        const transactionID = (await payload.db.beginTransaction()) as string
        try {
          await expect(
            payload.updateGlobal({
              slug: 'footer',
              data: {},
              overrideAccess: false,
              user: {
                id: ids.owner,
                collection: 'users',
                role: 'owner',
              } as never,
              req: { transactionID } as never,
            }),
          ).resolves.toBeTruthy()
        } finally {
          await payload.db.rollbackTransaction(transactionID)
        }
        expect(
          (await call('GET', '/payload-jobs/run?queue=zz-none', 'owner'))
            .status,
        ).toBe(200)
        const { canAccessAdmin, createLocalReq } = await import('payload')
        const { user } = await payload.auth({
          headers: new Headers({ Authorization: auth.owner }),
        })
        await expect(
          canAccessAdmin({
            req: await createLocalReq({ user: user as never }, payload),
          }),
        ).resolves.toBeUndefined()
      }, 60_000)

      it('a scheduled publish by an owner still runs', async () => {
        const id = await draftPost()
        await payload.jobs.queue({
          task: 'schedulePublish',
          input: {
            type: 'publish',
            doc: { relationTo: 'posts', value: String(id) },
            user: { relationTo: 'users', value: ids.owner },
          } as never,
        })
        const [job] = await rows(
          sql`SELECT id FROM payload_jobs WHERE input->'doc'->>'value' = ${String(id)}`,
        )
        await payload.jobs.runByID({ id: job.id as number, silent: true })
        expect(await postRow(id)).toMatchObject({
          _status: 'published',
          ever_published: true,
        })
      }, 60_000)

      it('a visitor still reads published content only', async () => {
        const live = await publishedPost()
        const hidden = await draftPost()
        expect((await call('GET', `/posts/${live}`, null)).status).toBe(200)
        expect((await call('GET', `/posts/${hidden}`, null)).status).toBe(404)
        const where: Where = { id: { equals: hidden } }
        const local = await payload.find({
          collection: 'posts',
          where,
          overrideAccess: false,
        })
        expect(local.docs).toEqual([])
        refused(await call('POST', '/posts', null, { title: 'x' }))
        refused(await call('GET', '/users', null))
      }, 60_000)
    })
  },
)
