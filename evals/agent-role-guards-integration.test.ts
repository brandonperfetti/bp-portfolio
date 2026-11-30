// @vitest-environment node
import { randomUUID } from 'node:crypto'

import {
  postgresAdapter,
  sql,
  type PostgresAdapter,
} from '@payloadcms/db-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Payload, PayloadRequest } from 'payload'

import { UNCHECKED_WRITE_ERROR } from '../src/access/checkedWrites'
import { ACCOUNT_CHANGED_ERROR } from '../src/access/guardAccounts'
import { UNGUARDED_ERROR, guardsInstalled } from '../src/access/guards'
import { POST_GONE_ERROR } from '../src/access/guardScheduling'
import { markPostDelete } from '../src/access/postWrites'
import { installCorvusAfterCommit } from '../src/hooks/corvusAfterCommit'
import { createFixturePost } from './fixtures/payload-fixtures'

/**
 * Where the guards around the adapter are installed (#489), and what a process
 * without them refuses, against real Postgres.
 *
 * @remarks Two processes in one file, told apart by Payload's instance key:
 * `guarded` connected on a retry, after a first connection that failed;
 * `bare`, the default instance that every route handler finds, has an adapter
 * on which nothing was installed. What the guards themselves do is pinned in
 * `agent-role-integration.test.ts`.
 */

const draft = vi.hoisted(() => ({ enabled: 0 }))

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
    disable: () => {},
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`redirected to ${path}`)
  },
}))

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-agent-guards'
const GUARDED = `${MARKER}-guarded`
/** An id no row has: what is under test refuses before it looks for one. */
const NO_ROW = 2_000_000_489

const draftPost = () => ({
  access: { visibility: 'public' },
  title: `${MARKER} ${randomUUID()}`,
  slug: `${MARKER}-${randomUUID()}`,
  _status: 'draft',
  content: {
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
              text: MARKER,
            },
          ],
        },
      ],
    },
  },
})

/** Each wrapped method, and how many guards wrap it. */
const WRAPPED_ONCE = {
  create: 2,
  createVersion: 1,
  deleteOne: 1,
  deleteVersions: 1,
  updateOne: 2,
  upsert: 1,
}

/** Count the wraps of an adapter's methods from here on. */
const countWraps = (adapter: object): typeof WRAPPED_ONCE => {
  const methods = adapter as Record<string, unknown>
  const counts = { ...WRAPPED_ONCE }
  for (const name of Object.keys(counts) as (keyof typeof counts)[]) {
    let method = methods[name]
    counts[name] = 0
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
type Role = 'agent' | 'none' | 'owner'
type Row = Record<string, unknown>

describe('agent role guards integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'the guards of the agent role (real Payload, real Postgres)',
  { timeout: 60_000 },
  () => {
    let config: Config
    let guarded: Payload
    let bare: Payload
    let handleEndpoints: typeof import('payload').handleEndpoints
    let attempts = 0
    /** The assignments to the retried adapter, and to the failed one. */
    const wraps: ReturnType<typeof countWraps>[] = []

    const password = randomUUID()
    const ids = {} as Record<Role, number>
    const tokens = {} as Record<Role, string>
    const keys = { agent: randomUUID(), none: randomUUID() }

    const adapterOf = (payload: Payload) =>
      payload.db as unknown as PostgresAdapter
    const rows = async (query: ReturnType<typeof sql>): Promise<Row[]> =>
      (await adapterOf(guarded).drizzle.execute(query)).rows as Row[]
    const emailOf = (role: Role) => `${MARKER}-${role}@example.test`
    const stored = async (role: Role) =>
      JSON.stringify([
        await rows(sql`SELECT * FROM users WHERE id = ${ids[role]}`),
        await rows(
          sql`SELECT * FROM users_sessions WHERE _parent_id = ${ids[role]} ORDER BY id`,
        ),
      ])
    const preferences = () =>
      rows(sql`SELECT id FROM payload_preferences WHERE key = ${MARKER}`)
    const posts = () =>
      rows(
        sql`SELECT id, title, updated_at FROM posts WHERE title LIKE ${`${MARKER}%`} ORDER BY id`,
      )
    const as = (role: Role): PayloadRequest['user'] =>
      ({
        id: ids[role],
        collection: 'users',
        role: role === 'none' ? null : role,
      }) as unknown as PayloadRequest['user']

    const call = async (
      process: 'bare' | 'guarded',
      method: string,
      path: string,
      headers: Record<string, string> = {},
      body?: unknown,
    ) => {
      const response = await handleEndpoints({
        config,
        path: `/api${path}`,
        ...(process === 'guarded' ? { payloadInstanceCacheKey: GUARDED } : {}),
        request: new Request(`http://localhost:3000/api${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', ...headers },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      })
      return { status: response.status, text: await response.text() }
    }
    const signedIn = (role: Role) => ({ Authorization: `JWT ${tokens[role]}` })
    /** Every way a request can carry a session. */
    const carriers = (role: Role): Record<string, string>[] => [
      signedIn(role),
      { Authorization: `Bearer ${tokens[role]}` },
      { Cookie: `payload-token=${tokens[role]}` },
    ]
    /** GraphQL is its own route, and asks the default instance: `bare`. */
    const graphql = async (
      query: string,
      headers: Record<string, string> = {},
    ) => {
      const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
      const response = await GRAPHQL_POST(Promise.resolve(config))(
        new Request('http://localhost:3000/api/graphql', {
          body: JSON.stringify({ query }),
          headers: { 'Content-Type': 'application/json', ...headers },
          method: 'POST',
        }),
      )
      return response.text()
    }
    const createPost = (
      process: 'bare' | 'guarded',
      headers: Record<string, string>,
    ) => call(process, 'POST', '/posts', headers, draftPost())
    const createPostOverMcp = (
      process: 'bare' | 'guarded',
      key: 'agent' | 'none',
      headers: Record<string, string> = {},
    ) =>
      call(
        process,
        'POST',
        '/mcp',
        {
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${keys[key]}`,
          ...headers,
        },
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            name: 'createPosts',
            arguments: draftPost(),
          },
        },
      )

    const cleanup = async () => {
      await guarded.delete({
        collection: 'posts',
        where: { title: { like: MARKER } },
        overrideAccess: true,
      })
      await rows(sql`DELETE FROM payload_preferences WHERE key = ${MARKER}`)
      await rows(
        sql`DELETE FROM payload_mcp_api_keys WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`${MARKER}%`})`,
      )
      await guarded.delete({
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
        key: GUARDED,
        config: {
          ...config,
          db: {
            ...config.db,
            init: (args: Parameters<typeof config.db.init>[0]) => {
              const adapter = config.db.init(args) as unknown as PostgresAdapter
              attempts += 1
              wraps.push(countWraps(adapter))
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
      await expect(core.getPayload(retrying as never)).rejects.toThrow(
        /cannot connect/,
      )
      guarded = await core.getPayload(retrying as never)

      const plain = postgresAdapter({ pool: { connectionString }, push: false })
      bare = await core.getPayload({
        config: {
          ...config,
          onInit: undefined,
          db: { ...config.db, init: plain.init },
        } as never,
      })
      // Every post write needs it, whoever makes it; it is not one of the guards.
      installCorvusAfterCommit(bare)

      await cleanup()
      for (const role of ['owner', 'agent', 'none'] as const) {
        const user = await guarded.create({
          collection: 'users',
          overrideAccess: true,
          data: {
            email: emailOf(role),
            name: MARKER,
            password,
            role: role === 'owner' ? 'owner' : 'agent',
          },
        })
        ids[role] = user.id
        const { token } = await guarded.login({
          collection: 'users',
          data: { email: user.email, password },
        })
        tokens[role] = token!
      }
      await rows(sql`UPDATE users SET role = NULL WHERE id = ${ids.none}`)
      for (const role of ['agent', 'none'] as const) {
        await guarded.create({
          collection: 'payload-mcp-api-keys',
          overrideAccess: true,
          data: {
            apiKey: keys[role],
            enableAPIKey: true,
            label: `${MARKER} ${role}`,
            user: ids[role],
            posts: { create: true, delete: true, find: true, update: true },
          } as never,
        })
      }
    }, 120_000)

    afterAll(async () => {
      try {
        if (guarded) await cleanup()
      } finally {
        await bare?.db?.destroy?.()
        await guarded?.db?.destroy?.()
      }
    }, 60_000)

    describe('after a first connection that failed', () => {
      it('has each guard once, on the adapter of the retry', () => {
        expect(attempts).toBe(2)
        expect(wraps[1]).toEqual(WRAPPED_ONCE)
        expect(Object.values(wraps[0])).toEqual([0, 0, 0, 0, 0, 0])
        expect(guardsInstalled(guarded)).toBe(true)
      })

      it('guards accounts', async () => {
        const before = await stored('agent')
        const account = await guarded.db.findOne<Row & { id: number }>({
          collection: 'users',
          where: { id: { equals: ids.agent } },
        })
        await expect(
          guarded.db.updateOne({
            collection: 'users',
            data: { ...account, hash: 'not the stored one' },
            id: ids.agent,
          }),
        ).rejects.toThrow(ACCOUNT_CHANGED_ERROR)
        expect(await stored('agent')).toBe(before)
      })

      it('guards what an agent writes', async () => {
        await expect(
          guarded.db.updateOne({
            collection: 'media',
            data: { alt: MARKER },
            id: NO_ROW,
            req: { user: as('agent') } as never,
          }),
        ).rejects.toThrow(UNCHECKED_WRITE_ERROR)
      })

      it('guards preferences', async () => {
        const reply = await call(
          'guarded',
          'POST',
          `/payload-preferences/${MARKER}`,
          signedIn('agent'),
          { value: 1 },
        )
        expect(reply.status, reply.text).toBe(403)
        expect(await preferences()).toEqual([])
      })

      it('guards the delete of a post', async () => {
        const { createLocalReq } = await import('payload')
        const req = await createLocalReq({}, guarded)
        req.transactionID = (await guarded.db.beginTransaction())!
        try {
          await markPostDelete({ id: NO_ROW, req } as never)
          await guarded.db.deleteVersions({
            collection: 'posts',
            req,
            where: { parent: { equals: NO_ROW } },
          })
          const { db } = adapterOf(guarded).sessions[String(req.transactionID)]
          const held = await db.execute(
            sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND classid = 490 AND objid = ${NO_ROW}`,
          )
          expect(held.rows).toHaveLength(1)
        } finally {
          await guarded.db.rollbackTransaction(req.transactionID!)
        }
      })

      it('guards the schedule of a post', async () => {
        await expect(
          guarded.db.create({
            collection: 'payload-jobs',
            data: {
              input: { doc: { relationTo: 'posts', value: NO_ROW } },
              taskSlug: 'schedulePublish',
            },
          }),
        ).rejects.toThrow(POST_GONE_ERROR)
      })
    })

    describe('on every connect', () => {
      it('a first connection has each guard once, and so after a reconnect', async () => {
        const { getPayload } = await import('payload')
        const { init } = config.db
        let counts: typeof WRAPPED_ONCE | undefined
        const first = await getPayload({
          config: {
            ...config,
            db: {
              ...config.db,
              init: (args: Parameters<typeof init>[0]) => {
                const adapter = init(args)
                counts = countWraps(adapter)
                return adapter
              },
            },
          } as never,
          key: `${MARKER}-first`,
        })
        try {
          expect(counts).toEqual(WRAPPED_ONCE)
          expect(guardsInstalled(first)).toBe(true)
          await first.db.connect!()
          expect(counts).toEqual(WRAPPED_ONCE)
          expect(guardsInstalled(first)).toBe(true)
        } finally {
          await first.db.destroy?.()
        }
      })

      it('a migration has them too', async () => {
        const { getPayload } = await import('payload')
        vi.stubEnv('PAYLOAD_MIGRATING', 'true')
        let migrating: Payload | undefined
        try {
          migrating = await getPayload({ config, key: `${MARKER}-migrating` })
          expect(guardsInstalled(migrating)).toBe(true)
        } finally {
          vi.unstubAllEnvs()
          await migrating?.db.destroy?.()
        }
      })

      it('an install that fails leaves no mark and fails the connection', async () => {
        const { getPayload } = await import('payload')
        const broken = {
          ...config,
          db: {
            ...config.db,
            init: (args: Parameters<typeof config.db.init>[0]) => {
              const adapter = config.db.init(args)
              // Two guards read `create`. The second, the last one to be
              // installed, fails.
              let reads = 0
              const { create } = adapter
              Object.defineProperty(adapter, 'create', {
                configurable: true,
                get: () => {
                  reads += 1
                  if (reads > 1) throw new Error('no create')
                  return create
                },
                set: () => {},
              })
              seen = adapter as unknown as Payload['db']
              return adapter
            },
          },
        }
        let seen: Payload['db'] | undefined
        await expect(
          getPayload({ config: broken as never, key: `${MARKER}-broken` }),
        ).rejects.toThrow('no create')
        expect(seen).toBeDefined()
        expect(guardsInstalled({ db: seen } as unknown as Payload)).toBe(false)
        await seen?.destroy?.()
      })
    })

    describe('without the guards', () => {
      it('is a process that connected and serves, with nothing installed', async () => {
        expect(guardsInstalled(bare)).toBe(false)
        expect(guardsInstalled(guarded)).toBe(true)
        expect((await call('bare', 'GET', '/posts')).status).toBe(200)
        // The refusals below depend on the process: the same requests pass in
        // the other one.
        const before = await posts()
        const rest = await createPost('guarded', signedIn('agent'))
        expect(rest.status, rest.text).toBe(201)
        const tool = await createPostOverMcp('guarded', 'agent')
        expect(tool.text).toContain('created successfully')
        // And a write that is allowed works here: what is refused below is not
        // refused for want of something else.
        const owners = await createPost('bare', signedIn('owner'))
        expect(owners.status, owners.text).toBe(201)
        expect(await posts()).toHaveLength(before.length + 3)
      })

      it.each(['agent', 'none'] as const)(
        'a session does not sign in (%s)',
        async (role) => {
          const before = [await stored(role), await posts()]
          const asked = []
          for (const headers of carriers(role)) {
            const { user } = await bare.auth({ headers: new Headers(headers) })
            expect(user).toBeNull()
            asked.push(
              await createPost('bare', headers),
              await call('bare', 'POST', '/users/refresh-token', headers),
              await call('bare', 'POST', '/users/logout', headers),
              await call(
                'bare',
                'POST',
                `/payload-preferences/${MARKER}`,
                headers,
                { value: 1 },
              ),
            )
            expect(
              JSON.parse(await graphql('{ meUser { user { id } } }', headers)),
            ).toMatchObject({ data: { meUser: { user: null } } })
            expect(await graphql('mutation { logoutUser }', headers)).toContain(
              'No User',
            )
          }
          for (const { status, text } of asked) {
            expect(status, text).toBeGreaterThanOrEqual(400)
            expect(status, text).toBeLessThan(500)
          }
          expect([await stored(role), await posts()]).toEqual(before)
          expect(await preferences()).toEqual([])
        },
      )

      it.each(['agent', 'none'] as const)(
        'an MCP key does not sign in (%s)',
        async (role) => {
          const before = await posts()
          const { status, text } = await createPostOverMcp('bare', role)
          expect(status, text).toBe(503)
          expect(text).toContain(UNGUARDED_ERROR)
          expect(await posts()).toEqual(before)
        },
      )

      it('a key of an agent writes nothing beside the session of an owner', async () => {
        const before = await posts()
        const { status, text } = await createPostOverMcp('bare', 'agent', {
          Cookie: `payload-token=${tokens.owner}`,
        })
        expect(status, text).toBe(503)
        expect(await posts()).toEqual(before)
      })

      const loginOverGraphql = (role: Role) =>
        graphql(
          `mutation { loginUser(email: "${emailOf(role)}", password: "${password}") { token } }`,
        )

      it.each(['agent', 'none'] as const)(
        'a login is refused and stores no session (%s)',
        async (role) => {
          const data = { email: emailOf(role), password }
          const before = await stored(role)
          const reply = await call('bare', 'POST', '/users/login', {}, data)
          expect(reply.status, reply.text).toBe(503)
          expect(reply.text).toContain(UNGUARDED_ERROR)
          expect(await loginOverGraphql(role)).toContain(UNGUARDED_ERROR)
          await expect(
            bare.login({ collection: 'users', data }),
          ).rejects.toThrow(UNGUARDED_ERROR)
          expect(await stored(role)).toBe(before)
        },
      )

      it('a login of an owner is not refused', async () => {
        const data = { email: emailOf('owner'), password }
        const reply = await call('bare', 'POST', '/users/login', {}, data)
        expect(reply.status, reply.text).toBe(200)
        expect(
          JSON.parse(await loginOverGraphql('owner')).data.loginUser.token,
        ).toEqual(expect.any(String))
        await expect(
          bare.login({ collection: 'users', data }),
        ).resolves.toMatchObject({ token: expect.any(String) })
      })

      it('a password reset is refused at both ends, for every address and token alike', async () => {
        const tokenOf = (role: Role) =>
          guarded.forgotPassword({
            collection: 'users',
            data: { email: emailOf(role) },
            disableEmail: true,
          })
        const addresses = [emailOf('agent'), emailOf('none')]
        const resets = [await tokenOf('agent'), await tokenOf('none')]
        addresses.push(emailOf('owner'), `${MARKER}-nobody@example.test`)
        resets.push(await tokenOf('owner'), randomUUID())
        const before = [
          await stored('agent'),
          await stored('none'),
          await stored('owner'),
        ]
        for (const email of addresses) {
          const body = { email }
          const reply = await call(
            'bare',
            'POST',
            '/users/forgot-password',
            {},
            body,
          )
          expect(reply.status, reply.text).toBe(503)
          expect(reply.text).toContain(UNGUARDED_ERROR)
          expect(
            await graphql(`mutation { forgotPasswordUser(email: "${email}") }`),
          ).toContain(UNGUARDED_ERROR)
          await expect(
            bare.forgotPassword({ collection: 'users', data: body }),
          ).rejects.toThrow(UNGUARDED_ERROR)
        }
        for (const token of resets) {
          const body = { password: randomUUID(), token }
          const reply = await call(
            'bare',
            'POST',
            '/users/reset-password',
            {},
            body,
          )
          expect(reply.status, reply.text).toBe(503)
          expect(reply.text).toContain(UNGUARDED_ERROR)
          expect(
            await graphql(
              `mutation { resetPasswordUser(token: "${token}", password: "${body.password}") { token } }`,
            ),
          ).toContain(UNGUARDED_ERROR)
          await expect(
            bare.resetPassword({
              collection: 'users',
              data: body,
              overrideAccess: true,
            }),
          ).rejects.toThrow(UNGUARDED_ERROR)
        }
        expect([
          await stored('agent'),
          await stored('none'),
          await stored('owner'),
        ]).toEqual(before)
      })

      it('the Local API acting for an agent writes nothing', async () => {
        const { id } = await createFixturePost(guarded, { data: draftPost() })
        const before = await posts()
        const write = (payload: Payload) =>
          payload.update({
            collection: 'posts',
            data: { title: `${MARKER} edited` },
            id,
            overrideAccess: false,
            user: as('agent'),
          })
        await expect(write(bare)).rejects.toThrow(/not allowed/)
        expect(await posts()).toEqual(before)
        await expect(write(guarded)).resolves.toMatchObject({
          _status: 'draft',
          title: `${MARKER} edited`,
        })
      })

      it('the preview stays shut to an agent', async () => {
        const { GET } = await import('../src/app/(frontend)/next/preview/route')
        const { NextRequest } = await import('next/server')
        const open = (role: Role) =>
          GET(
            new NextRequest('http://localhost:3000/next/preview?path=/', {
              headers: signedIn(role),
            }) as never,
          )
        const before = draft.enabled
        expect((await open('agent')).status).toBe(403)
        expect(draft.enabled).toBe(before)
        // The route did ask this process: an owner is let in.
        await expect(open('owner')).rejects.toThrow('redirected to /')
      })

      it('an owner keeps the API and stays out of the admin panel', async () => {
        const { canAccessAdmin, createLocalReq } = await import('payload')
        const me = await call('bare', 'GET', '/users/me', signedIn('owner'))
        expect(JSON.parse(me.text)).toMatchObject({ user: { id: ids.owner } })
        const list = await call(
          'bare',
          'GET',
          `/users/${ids.agent}`,
          signedIn('owner'),
        )
        expect(list.status, list.text).toBe(200)
        const admin = async (payload: Payload) =>
          canAccessAdmin({
            req: await createLocalReq({ user: as('owner') as never }, payload),
          })
        await expect(admin(bare)).rejects.toThrow()
        await expect(admin(guarded)).resolves.toBeUndefined()
      })
    })

    // Last, because the modules imported after it are new ones.
    it('the mark outlives a reload that evaluates the module again', async () => {
      vi.resetModules()
      const again = await import('../src/access/guards')
      expect(again.guardsInstalled).not.toBe(guardsInstalled)
      expect(again.guardsInstalled(guarded)).toBe(true)
      expect(again.guardsInstalled(bare)).toBe(false)
    })
  },
)
