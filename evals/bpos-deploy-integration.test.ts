// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

import type { PostgresAdapter } from '@payloadcms/db-postgres'
import type { Payload } from 'payload'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest'

import {
  BPOS_DEPLOY_RETRIES,
  BPOS_DEPLOY_SETTLE_MS,
  BPOS_DEPLOY_TASK,
  BPOS_INTERRUPTED_MS,
  queueBposDeploy,
  runBposDeploy,
} from '../src/lib/jobs/bposDeploy'
import { migrations } from '../src/migrations'
import { createFixturePost } from './fixtures/payload-fixtures'

/**
 * The debounced bpOS deploy over real saves and real jobs (#569).
 *
 * @remarks The deploy run works every `deployBpos` job, and this file empties
 * the queue between cases, so it owns a scratch database on the same server,
 * as `scheduled-publishes-integration.test.ts` does, and drops it afterwards.
 * `fetch` is stubbed: no request leaves the machine.
 */

type Client = {
  connect(): Promise<void>
  end(): Promise<void>
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
}
/** A connection the adapter's pool hands out, as `pg` makes it. */
type PoolClient = {
  query: (query: unknown, ...rest: unknown[]) => unknown
}
const { Client: PgClient } = createRequire(
  createRequire(import.meta.url).resolve('@payloadcms/db-postgres'),
)('pg') as {
  Client: new (options: { connectionString: string }) => Client
}

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}))

const connectionString = process.env.DATABASE_URI
const scratch = `bp_569_bpos_${randomUUID().replaceAll('-', '')}`
const HOOK =
  'https://api.vercel.com/v1/integrations/deploy/prj_test/hook-secret'

const CONTENT = {
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [{ type: 'text', text: 'Body', version: 1 }],
        version: 1,
      },
    ],
    direction: null,
    format: '',
    indent: 0,
    version: 1,
  },
}

describe('the bpOS deploy requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'bpOS deploy (real Payload, scratch Postgres database)',
  { timeout: 60_000 },
  () => {
    let admin: Client
    let client: Client
    let payload: Payload
    const fetchMock = vi.fn<typeof fetch>()
    const url = new URL(connectionString ?? 'postgres://unset')
    url.pathname = `/${scratch}`

    const jobs = async () =>
      (
        await client.query(
          `SELECT id, has_error, processing, total_tried, error, completed_at
             FROM payload_jobs WHERE task_slug = $1 ORDER BY id`,
          [BPOS_DEPLOY_TASK],
        )
      ).rows

    const recordInterruptedSuccess = async () => {
      const [job] = await jobs()
      // Payload wrote the standalone task's success log before recovery.
      await client.query(
        `INSERT INTO payload_jobs_log
             (_order, _parent_id, id, executed_at, completed_at, task_slug,
              task_i_d, output, state)
         VALUES (1, $1, $2, now(), now(), $3, '1', '{"sent":true}', 'succeeded')`,
        [job.id, randomUUID(), BPOS_DEPLOY_TASK],
      )
    }

    /** Run as the clock would once the settle minute has passed. */
    const runDue = async () => {
      await client.query(
        `UPDATE payload_jobs SET wait_until = now() - interval '1 second'
          WHERE task_slug = $1 AND wait_until > now()`,
        [BPOS_DEPLOY_TASK],
      )
      return runBposDeploy(payload)
    }

    const project = async (status: 'draft' | 'published') =>
      (
        await payload.create({
          collection: 'projects',
          data: {
            title: 'bpOS deploy',
            slug: `zz-bpos-${randomUUID()}`,
            _status: status,
          } as never,
          overrideAccess: true,
        })
      ).id as number

    const post = async (status: 'draft' | 'published') =>
      (
        await createFixturePost(payload, {
          data: {
            title: 'bpOS deploy',
            slug: `zz-bpos-${randomUUID()}`,
            content: CONTENT,
            _status: status,
          },
        })
      ).id as number

    const certification = async (status: 'draft' | 'published') =>
      (
        await payload.create({
          collection: 'certifications',
          data: {
            name: 'bpOS deploy',
            issuer: 'Issuer',
            issuedDate: '2025-01-10T00:00:00.000Z',
            slug: `zz-bpos-${randomUUID()}`,
            _status: status,
          } as never,
          overrideAccess: true,
        })
      ).id as number

    beforeAll(async () => {
      admin = new PgClient({ connectionString: connectionString! })
      await admin.connect()
      await admin.query(`DROP DATABASE IF EXISTS ${scratch}`)
      await admin.query(`CREATE DATABASE ${scratch}`)

      // The config reads these when it is imported, below.
      vi.stubEnv('DATABASE_URI', url.href)
      vi.stubEnv('BLOB_READ_WRITE_TOKEN', '')
      vi.stubEnv('OPENAI_API_KEY', undefined)
      const [{ getPayload }, { default: config }] = await Promise.all([
        import('payload'),
        import('../src/payload.config'),
      ])
      payload = await getPayload({ config })
      await payload.db.migrate({ migrations: migrations as never })

      client = new PgClient({ connectionString: url.href })
      await client.connect()
    }, 240_000)

    beforeEach(async () => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
      fetchMock.mockReset()
      fetchMock.mockImplementation(
        async () => new Response('{}', { status: 201 }),
      )
      vi.stubGlobal('fetch', fetchMock)
      await client.query('DELETE FROM payload_jobs')
    })

    afterEach(() => {
      vi.unstubAllGlobals()
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
    })

    afterAll(async () => {
      vi.unstubAllEnvs()
      await client?.end()
      await (payload?.db as unknown as PostgresAdapter | undefined)?.pool.end()
      await admin?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`)
      await admin?.end()
    })

    it('works the scratch database and no other', async () => {
      const { rows } = await client.query('SELECT current_database() AS name')
      expect(rows[0].name).toBe(scratch)
    })

    it('queues nothing and sends nothing while the hook is unset', async () => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const id = await project('published')
      await payload.update({
        collection: 'projects',
        id,
        data: { title: 'Edited' },
        overrideAccess: true,
      })
      await payload.updateGlobal({
        slug: 'identity',
        data: { jobTitle: `Unset ${randomUUID()}` },
        overrideAccess: true,
      })

      expect(await jobs()).toEqual([])
      expect(await runDue()).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('queues nothing for drafts, draft saves or autosaves', async () => {
      await project('draft')
      await certification('draft')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const published = await post('published')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)

      await payload.update({
        collection: 'posts',
        id: published,
        data: { title: 'A draft over the live post' },
        draft: true,
        overrideAccess: true,
      })
      await payload.update({
        collection: 'posts',
        id: published,
        data: { title: 'An autosave' },
        draft: true,
        autosave: true,
        overrideAccess: true,
      } as never)

      expect(await jobs()).toEqual([])
    })

    it('queues one job for ten published changes, and sends one POST', async () => {
      const projectId = await project('draft')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const postId = await post('published')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)

      // 1: a publish.
      await payload.update({
        collection: 'projects',
        id: projectId,
        data: { _status: 'published' },
        overrideAccess: true,
      })
      // 2–6: edits to published content.
      for (let n = 0; n < 5; n += 1) {
        await payload.update({
          collection: 'posts',
          id: postId,
          data: { title: `Edit ${n}` },
          overrideAccess: true,
        })
      }
      // 7: a new published certification. 8: the Identity global.
      await certification('published')
      await payload.updateGlobal({
        slug: 'identity',
        data: { jobTitle: `Set ${randomUUID()}` },
        overrideAccess: true,
      })
      // 9: an unpublish. 10: a published project's delete.
      await payload.update({
        collection: 'projects',
        id: projectId,
        data: { _status: 'draft' },
        overrideAccess: true,
      })
      const doomed = await project('published')
      await payload.delete({
        collection: 'projects',
        id: doomed,
        overrideAccess: true,
      })

      expect(await jobs()).toHaveLength(1)

      expect(await runDue()).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(HOOK)
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' })
      expect(await jobs()).toEqual([])

      // Nothing waits now, so the run sends nothing more.
      expect(await runDue()).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['an unpublish', 'unpublish'],
      // The newest version is then a draft, so `previousDoc` reads as one.
      ['an unpublish over a newer draft', 'unpublish-over-draft'],
      ['a published delete', 'delete'],
      // `afterDelete` gets the caller's selection, with no `_status`.
      ['a published delete that selects only the title', 'delete-selected'],
    ] as const)('queues on %s alone', async (_, change) => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const id = await project('published')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
      if (change === 'unpublish-over-draft') {
        await payload.update({
          collection: 'projects',
          id,
          data: { title: 'A newer draft' },
          draft: true,
          overrideAccess: true,
        })
        expect(await jobs()).toEqual([])
      }

      if (change === 'delete-selected') {
        await payload.delete({
          collection: 'projects',
          id,
          overrideAccess: true,
          select: { title: true },
        })
      } else if (change !== 'delete') {
        await payload.update({
          collection: 'projects',
          id,
          data: { _status: 'draft' },
          overrideAccess: true,
        })
      } else {
        await payload.delete({
          collection: 'projects',
          id,
          overrideAccess: true,
        })
      }

      expect(await jobs()).toHaveLength(1)
    })

    it.each([
      [
        'a published post edit',
        async () => {
          vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
          const id = await post('published')
          vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
          await payload.update({
            collection: 'posts',
            id,
            data: { title: 'Edited published post' },
            overrideAccess: true,
          })
        },
      ],
      [
        'a certification publish',
        async () => {
          await certification('published')
        },
      ],
      [
        'an Identity save',
        async () => {
          await payload.updateGlobal({
            slug: 'identity',
            data: { jobTitle: `Role ${randomUUID()}` },
            overrideAccess: true,
          })
        },
      ],
    ] as const)('queues a job for %s alone', async (_name, change) => {
      expect(await jobs()).toEqual([])
      await change()
      expect(await jobs()).toHaveLength(1)
    })

    /**
     * The collections bpOS reads that have no drafts: every save and delete
     * is served at once, so each one queues.
     */
    /**
     * Each row creates with its collection written out: the fixture hygiene
     * guard (`scripts/eval-harness.test.ts`) reads every `payload.create` for
     * a literal slug, and refuses one it cannot classify.
     */
    const DRAFTLESS = [
      [
        'work-history',
        async () =>
          (
            await payload.create({
              collection: 'work-history',
              data: {
                company: 'bpOS deploy',
                title: 'Engineer',
                startDate: '2024-01-10T00:00:00.000Z',
                slug: `zz-bpos-${randomUUID()}`,
              },
              overrideAccess: true,
            })
          ).id,
        { title: 'Senior Engineer' },
      ],
      [
        'tech-stack',
        async () =>
          (
            await payload.create({
              collection: 'tech-stack',
              data: { name: `zz-bpos-${randomUUID()}`, category: 'tooling' },
              overrideAccess: true,
            })
          ).id,
        { notes: 'Edited' },
      ],
      [
        'uses',
        async () =>
          (
            await payload.create({
              collection: 'uses',
              data: {
                title: `zz-bpos-${randomUUID()}`,
                category: 'development',
              },
              overrideAccess: true,
            })
          ).id,
        { description: 'Edited' },
      ],
      [
        'tags',
        async () =>
          (
            await payload.create({
              collection: 'tags',
              data: {
                title: `zz-bpos-${randomUUID()}`,
                slug: `zz-bpos-${randomUUID()}`,
              },
              overrideAccess: true,
            })
          ).id,
        // A rename: the title is what bpOS shows on a post.
        { title: `zz-bpos-renamed-${randomUUID()}` },
      ],
    ] as const

    describe.each(DRAFTLESS)('%s, which has no drafts', (slug, make, edit) => {
      const collection = slug as 'tags'
      const create = async () => (await make()) as number

      /** A stored row, made while the hook is unset so it queues nothing. */
      const stored = async () => {
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
        const id = await create()
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
        expect(await jobs()).toEqual([])
        return id
      }

      it('queues a job for a create alone', async () => {
        await create()
        expect(await jobs()).toHaveLength(1)
      })

      it('queues a job for an edit alone', async () => {
        const id = await stored()
        await payload.update({
          collection,
          id,
          data: edit as never,
          overrideAccess: true,
        })
        expect(await jobs()).toHaveLength(1)
      })

      it('queues a job for a delete alone, whatever the caller selects', async () => {
        const id = await stored()
        await payload.delete({
          collection,
          id,
          overrideAccess: true,
          select: { createdAt: true },
        })
        expect(await jobs()).toHaveLength(1)
      })

      it('queues nothing and sends nothing while the hook is unset', async () => {
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
        const id = await create()
        await payload.update({
          collection,
          id,
          data: edit as never,
          overrideAccess: true,
        })
        await payload.delete({ collection, id, overrideAccess: true })

        expect(await jobs()).toEqual([])
        expect(await runDue()).toEqual({ failed: 0, succeeded: 0 })
        expect(fetchMock).not.toHaveBeenCalled()
      })
    })

    it.each(['update', 'delete'] as const)(
      'queues one job for a bulk %s, whose rows are saved at once on one transaction',
      async (operation) => {
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
        const ids: number[] = []
        for (let n = 0; n < 5; n += 1) {
          const { id } = await payload.create({
            collection: 'tags',
            data: {
              title: `zz-bpos-${randomUUID()}`,
              slug: `zz-bpos-${randomUUID()}`,
            },
            overrideAccess: true,
          })
          ids.push(id as number)
        }
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
        const where = { id: { in: ids } }

        const { docs, errors } =
          operation === 'delete'
            ? await payload.delete({
                collection: 'tags',
                overrideAccess: true,
                where,
              })
            : await payload.update({
                collection: 'tags',
                data: { slugLock: false },
                overrideAccess: true,
                where,
              })

        expect(errors).toEqual([])
        expect(docs).toHaveLength(5)
        expect(await jobs()).toHaveLength(1)
      },
    )

    it.each([
      ['update', 'first', 1],
      ['update', 'every', 0],
      ['delete', 'first', 1],
      ['delete', 'every', 0],
    ] as const)(
      'saves every row of a bulk %s when the %s queue statement fails, and queues what it can (#650)',
      async (operation, failing, queuedJobs) => {
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
        const ids: number[] = []
        for (let n = 0; n < 5; n += 1) {
          const { id } = await payload.create({
            collection: 'tags',
            data: {
              title: `zz-bpos-${randomUUID()}`,
              slug: `zz-bpos-${randomUUID()}`,
              slugLock: true,
            },
            overrideAccess: true,
          })
          ids.push(id as number)
        }
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
        const where = { id: { in: ids } }
        // A trigger fails the queue's own statement and nothing else. A
        // sequence counts the attempts: a rollback does not turn it back.
        await client.query('CREATE SEQUENCE zz_bpos_queue_attempts')
        await client.query(
          `CREATE FUNCTION zz_bpos_fail_queue() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF nextval('zz_bpos_queue_attempts') <= ${failing === 'first' ? 1 : 1000} THEN
                 RAISE EXCEPTION 'injected queue failure';
               END IF;
               RETURN NEW;
             END $$`,
        )
        await client.query(
          `CREATE TRIGGER zz_bpos_fail_queue BEFORE INSERT OR UPDATE ON payload_jobs
             FOR EACH ROW EXECUTE FUNCTION zz_bpos_fail_queue()`,
        )
        let attempts = 0
        try {
          const { docs, errors } =
            operation === 'delete'
              ? await payload.delete({
                  collection: 'tags',
                  overrideAccess: true,
                  where,
                })
              : await payload.update({
                  collection: 'tags',
                  data: { slugLock: false },
                  overrideAccess: true,
                  where,
                })
          // Queueing never fails a save, in a bulk operation either.
          expect(errors).toEqual([])
          expect(docs).toHaveLength(5)
        } finally {
          await client.query('DROP TRIGGER zz_bpos_fail_queue ON payload_jobs')
          await client.query('DROP FUNCTION zz_bpos_fail_queue')
          attempts = Number(
            (
              await client.query(
                'SELECT last_value FROM zz_bpos_queue_attempts',
              )
            ).rows[0].last_value,
          )
          await client.query('DROP SEQUENCE zz_bpos_queue_attempts')
        }

        const { rows } = await client.query(
          'SELECT slug_lock FROM tags WHERE id = ANY($1)',
          [ids],
        )
        expect(rows.filter((row) => row.slug_lock !== false)).toEqual([])
        expect(rows).toHaveLength(operation === 'delete' ? 0 : 5)
        // Each row's call had its own turn and reached the table. Opened
        // together, the first failure stopped the other four short of it.
        expect(attempts).toBe(5)
        expect(await jobs()).toHaveLength(queuedJobs)
      },
    )

    // `OTHERS` in PL/pgSQL does not match `query_canceled`, which a statement
    // timeout or a cancel request raises, so that case is named.
    it.each([
      ['an error', `RAISE EXCEPTION 'injected queue failure'`],
      [
        'a cancel',
        `RAISE EXCEPTION 'injected cancel' USING ERRCODE = 'query_canceled'`,
      ],
    ] as const)(
      "never undoes a sibling's write when its queue statement fails with %s (#654)",
      async (_, raise) => {
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
        const { id } = await payload.create({
          collection: 'tags',
          data: {
            title: `zz-bpos-${randomUUID()}`,
            slug: `zz-bpos-${randomUUID()}`,
            slugLock: true,
          },
          overrideAccess: true,
        })
        vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
        await client.query(
          `CREATE FUNCTION zz_bpos_fail_queue() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN ${raise}; END $$`,
        )
        await client.query(
          `CREATE TRIGGER zz_bpos_fail_queue BEFORE INSERT OR UPDATE ON payload_jobs
           FOR EACH ROW EXECUTE FUNCTION zz_bpos_fail_queue()`,
        )
        // Another session holds the queue's lock, so this queue write waits on
        // it while a sibling's write is sent behind it on the same connection,
        // as a bulk operation's rows are.
        const holder = new PgClient({ connectionString: url.href })
        await holder.connect()
        const db = payload.db as unknown as PostgresAdapter
        // The save's connection, as the pool checks it out for the
        // transaction: every query it is handed is recorded.
        let connection: PoolClient | undefined
        const onAcquire = (acquired: PoolClient) => {
          connection ??= acquired
        }
        db.pool.on('acquire', onAcquire)
        let key: number | string
        try {
          key = (await db.beginTransaction())!
        } finally {
          db.pool.off('acquire', onAcquire)
        }
        const siblingWrite = `UPDATE tags SET slug_lock = false WHERE id = ${Number(id)}`
        let connectionQuery: MockInstance<PoolClient['query']> | undefined
        const handedToDriver = (text: string) =>
          (connectionQuery?.mock.calls ?? []).some(
            ([query]) =>
              (typeof query === 'string'
                ? query
                : (query as { text?: unknown } | null)?.text) === text,
          )
        let queued: Promise<string> = Promise.resolve('unsent')
        let sibling: Promise<string> = Promise.resolve('unsent')
        let committed = false
        try {
          expect(
            connection,
            "the save's connection is checked out",
          ).toBeDefined()
          connectionQuery = vi.spyOn(connection!, 'query')
          const session = db.sessions[key].db
          const { rows: backend } = await session.execute(
            'SELECT pg_backend_pid() AS pid',
          )
          const pid = backend[0]!.pid
          // The spied connection is the save's: its own query went through it.
          expect(
            handedToDriver('SELECT pg_backend_pid() AS pid'),
            "the save's connection",
          ).toBe(true)
          // The queue write is blocked on the holder's lock: the save's
          // session waits, ungranted, on the queue's advisory key, (569, 0)
          // as `QUEUE_LOCK` in bposDeploy.ts takes it. Checked, not assumed,
          // so a slow runner cannot release the lock before the write reaches
          // it (#662).
          const waitsOnQueueLock = () =>
            vi.waitFor(
              async () => {
                const { rows } = await client.query(
                  `SELECT 1
                     FROM pg_locks AS lock
                     JOIN pg_stat_activity AS activity USING (pid)
                    WHERE lock.pid = $1
                      AND lock.locktype = 'advisory'
                      AND lock.classid = 569
                      AND lock.objid = 0
                      AND lock.objsubid = 2
                      AND NOT lock.granted
                      AND activity.wait_event_type = 'Lock'`,
                  [pid],
                )
                expect(
                  rows,
                  'the queue write waits on the queue lock',
                ).toHaveLength(1)
              },
              { interval: 10, timeout: 5_000 },
            )
          await holder.query('BEGIN')
          await holder.query('SELECT pg_advisory_xact_lock(569, 0)')
          queued = queueBposDeploy(payload, {
            transactionID: key,
          }).then(
            () => 'queued',
            () => 'failed',
          )
          await waitsOnQueueLock()
          // Drizzle sends a query only once it is awaited or `then`-ed.
          sibling = session.execute(siblingWrite).then(() => 'saved')
          // The sibling's write is with the driver, queued behind the queue
          // write on the save's connection, and the queue write still waits.
          await vi.waitFor(
            () =>
              expect(
                handedToDriver(siblingWrite),
                "the sibling's write is sent",
              ).toBe(true),
            { interval: 10, timeout: 5_000 },
          )
          await waitsOnQueueLock()
          await holder.query('COMMIT')
          expect(await queued).toBe('failed')
          expect(await sibling).toBe('saved')
          await db.commitTransaction(key)
          committed = true
        } finally {
          connectionQuery?.mockRestore()
          // Ending the holder frees the lock, so a waiting write can finish
          // and a failed run does not leave the save's transaction open.
          await holder.end()
          if (!committed) {
            await Promise.allSettled([queued, sibling])
            await db.rollbackTransaction(key)
          }
          await client.query('DROP TRIGGER zz_bpos_fail_queue ON payload_jobs')
          await client.query('DROP FUNCTION zz_bpos_fail_queue')
        }

        const { rows } = await client.query(
          'SELECT slug_lock FROM tags WHERE id = $1',
          [id],
        )
        expect(rows).toEqual([{ slug_lock: false }])
        expect(await jobs()).toEqual([])
      },
      // Room for the three bounded waits above, 5 s each, on a slow runner.
      20_000,
    )

    it('queues one job for a bulk publish of drafted documents', async () => {
      const ids = [
        await project('draft'),
        await project('draft'),
        await project('draft'),
      ]
      expect(await jobs()).toEqual([])

      const { docs, errors } = await payload.update({
        collection: 'projects',
        data: { _status: 'published' },
        overrideAccess: true,
        where: { id: { in: ids } },
      })

      expect(errors).toEqual([])
      expect(docs).toHaveLength(3)
      expect(await jobs()).toHaveLength(1)
    })

    it('queues one job for a batch across the draftless collections, and sends one POST', async () => {
      for (const [slug, make, edit] of DRAFTLESS) {
        const collection = slug as 'tags'
        const id = await make()
        await payload.update({
          collection,
          id,
          data: edit as never,
          overrideAccess: true,
        })
        await payload.delete({ collection, id, overrideAccess: true })
      }

      expect(await jobs()).toHaveLength(1)
      expect(await runDue()).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(HOOK)
    })

    it('queues one job for a Site Settings save, which feeds the bpOS summary', async () => {
      await payload.updateGlobal({
        slug: 'site-settings',
        data: { defaultSeo: { description: `Summary ${randomUUID()}` } },
        overrideAccess: true,
      })

      expect(await jobs()).toHaveLength(1)
    })

    it('runs no job until the settle minute is up', async () => {
      await project('published')

      expect(await runBposDeploy(payload)).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('holds a waiting job back for a change it absorbs', async () => {
      await project('published')
      await client.query(
        `UPDATE payload_jobs SET wait_until = now() - interval '1 second'
          WHERE task_slug = $1`,
        [BPOS_DEPLOY_TASK],
      )

      await project('published')

      expect(await jobs()).toHaveLength(1)
      expect(await runBposDeploy(payload)).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    // A save a failed assertion left open would hold its row locks, and the
    // next case's cleanup would wait on them: every open save is rolled back.
    const openSaves = new Set<() => Promise<unknown>>()
    afterEach(async () => {
      for (const rollBack of openSaves) await rollBack().catch(() => undefined)
      openSaves.clear()
    })

    // The save's transaction is held open past any deadline, as a slow save
    // would hold it, and the job must still wait for its commit.
    const holdSave = async (id: number) => {
      const { createLocalReq } = await import('payload')
      const db = payload.db as unknown as PostgresAdapter
      const req = await createLocalReq({}, payload)
      const key = (await db.beginTransaction())!
      req.transactionID = key
      await payload.update({
        collection: 'projects',
        id,
        data: { title: `Held open ${randomUUID()}` },
        overrideAccess: true,
        req,
      })
      const rollBack = () => db.rollbackTransaction(key)
      openSaves.add(rollBack)
      return {
        commit: async () => {
          await db.commitTransaction(key)
          openSaves.delete(rollBack)
        },
        async settleDelay() {
          const { rows } = await db.sessions[key].db.execute(
            `SELECT extract(epoch FROM wait_until - now()::timestamptz(3)) * 1000 AS ms
               FROM payload_jobs WHERE task_slug = '${BPOS_DEPLOY_TASK}'`,
          )
          return Number(rows[0]?.ms)
        },
        // The save's own deadline passes while the save is still open: the
        // job is made due inside the save's transaction, where it was written.
        makeDue: () =>
          db.sessions[key].db.execute(
            `UPDATE payload_jobs SET wait_until = now() - interval '1 second'
              WHERE task_slug = '${BPOS_DEPLOY_TASK}'`,
          ),
        rollBack: async () => {
          await rollBack()
          openSaves.delete(rollBack)
        },
      }
    }

    it('measures the settle interval from the save transaction start', async () => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const id = await project('published')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
      const save = await holdSave(id)

      expect(await save.settleDelay()).toBe(BPOS_DEPLOY_SETTLE_MS)
      await save.rollBack()
    })

    it('lets no run see a new job until the save behind it commits', async () => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const id = await project('published')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
      const save = await holdSave(id)
      await save.makeDue()

      expect(await jobs()).toEqual([])
      expect(await runBposDeploy(payload)).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).not.toHaveBeenCalled()

      await save.commit()
      expect(await jobs()).toHaveLength(1)
      expect(await runBposDeploy(payload)).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('leaves no job behind a save that is rolled back', async () => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const id = await project('published')
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)
      const save = await holdSave(id)

      await save.rollBack()
      expect(await jobs()).toEqual([])
    })

    it('runs a waiting job that an open save found only after that save commits', async () => {
      const id = await project('published')
      // Due already, so only the open save can hold it back.
      await client.query(
        `UPDATE payload_jobs SET wait_until = now() - interval '1 second'
          WHERE task_slug = $1`,
        [BPOS_DEPLOY_TASK],
      )
      const save = await holdSave(id)
      await save.makeDue()

      const running = runBposDeploy(payload)
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(fetchMock).not.toHaveBeenCalled()

      await save.commit()
      await running
      await runDue()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await jobs()).toEqual([])
    })

    it('holds a waiting job an open save found out of reach until it commits', async () => {
      const id = await project('published')
      await client.query(
        `UPDATE payload_jobs SET wait_until = now() - interval '1 second'
          WHERE task_slug = $1`,
        [BPOS_DEPLOY_TASK],
      )
      const save = await holdSave(id)
      // Outside the save, its deadline is moved into the past. The row the
      // save holds is skipped, so only a job the save left alone would move.
      await client.query(
        `UPDATE payload_jobs SET wait_until = now() - interval '1 second'
          WHERE id IN (SELECT id FROM payload_jobs WHERE task_slug = $1
                        FOR UPDATE SKIP LOCKED)`,
        [BPOS_DEPLOY_TASK],
      )

      const running = runBposDeploy(payload)
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(fetchMock).not.toHaveBeenCalled()

      await save.commit()
      expect(await running).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await runDue()).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await jobs()).toEqual([])
    })

    it('queues one job for a restore of a published version', async () => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
      const id = await project('published')
      await payload.update({
        collection: 'projects',
        id,
        data: { title: 'A later published title' },
        overrideAccess: true,
      })
      const { docs } = await payload.findVersions({
        collection: 'projects',
        where: { parent: { equals: id } },
        sort: 'createdAt',
        limit: 1,
        overrideAccess: true,
      })
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', HOOK)

      await payload.restoreVersion({
        collection: 'projects',
        id: docs[0].id,
        overrideAccess: true,
      })

      expect(await jobs()).toHaveLength(1)
    })

    it('queues one job when ten changes race', async () => {
      const queued = await Promise.all(
        Array.from({ length: 10 }, () => queueBposDeploy(payload)),
      )

      expect(queued.filter(Boolean)).toHaveLength(1)
      expect(await jobs()).toHaveLength(1)
    })

    it('records a failed POST on the job, retries it a bounded number of times, and names no URL', async () => {
      fetchMock.mockImplementation(
        async () => new Response('', { status: 500 }),
      )
      await project('published')

      for (let run = 0; run < BPOS_DEPLOY_RETRIES + 3; run += 1) {
        await runDue()
      }

      expect(fetchMock).toHaveBeenCalledTimes(BPOS_DEPLOY_RETRIES + 1)
      const [job] = await jobs()
      expect(job).toMatchObject({ has_error: true, completed_at: null })
      expect(JSON.stringify(job.error)).toContain('answered 500')
      const { rows } = await client.query(
        `SELECT payload_jobs::text AS row FROM payload_jobs
          UNION ALL SELECT payload_jobs_log::text FROM payload_jobs_log`,
      )
      expect(JSON.stringify(rows)).not.toContain('hook-secret')
      expect(JSON.stringify(rows)).not.toContain('vercel.com')

      // A job failed for good no longer debounces: the next change queues.
      await project('published')
      expect(await jobs()).toHaveLength(2)
    })

    it('releases a claim whose run died, and calls bpOS for it', async () => {
      await project('published')
      // As a run that died after claiming it leaves it.
      await client.query(
        `UPDATE payload_jobs SET processing = true,
                updated_at = now() - interval '31 minutes'
          WHERE task_slug = $1`,
        [BPOS_DEPLOY_TASK],
      )

      expect(await runDue()).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await jobs()).toEqual([])
    })

    it('deploys a change that joins a recovered job with a saved success log', async () => {
      await project('published')
      await recordInterruptedSuccess()

      await project('published')
      expect(await jobs()).toHaveLength(1)

      expect(await runDue()).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await jobs()).toEqual([])
    })

    it.each([false, true])(
      'stops retrying after recovery when the deploy keeps failing (expired claim: %s)',
      async (processing) => {
        await project('published')
        await recordInterruptedSuccess()
        await client.query(
          `UPDATE payload_jobs
              SET processing = $2, updated_at = now() - interval '31 minutes'
            WHERE task_slug = $1`,
          [BPOS_DEPLOY_TASK, processing],
        )
        fetchMock.mockImplementation(
          async () => new Response('', { status: 500 }),
        )

        for (let run = 0; run < BPOS_DEPLOY_RETRIES + 3; run += 1) {
          await runDue()
        }

        expect(fetchMock).toHaveBeenCalledTimes(BPOS_DEPLOY_RETRIES + 1)
        expect(await jobs()).toMatchObject([{ has_error: true }])
        const { rows } = await client.query(
          `SELECT task_i_d, output FROM payload_jobs_log WHERE state = 'succeeded'`,
        )
        expect(rows).toEqual([
          { task_i_d: 'interrupted:1', output: { sent: true } },
        ])
        await project('published')
        expect(await jobs()).toHaveLength(2)
      },
    )

    it('leaves a claim younger than the interrupted mark alone', async () => {
      await project('published')
      await recordInterruptedSuccess()
      await client.query(
        `UPDATE payload_jobs SET processing = true,
                updated_at = now() - make_interval(secs => $2::double precision / 1000)
          WHERE task_slug = $1`,
        [BPOS_DEPLOY_TASK, BPOS_INTERRUPTED_MS - 60_000],
      )

      expect(await runDue()).toEqual({ failed: 0, succeeded: 0 })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await jobs()).toMatchObject([{ processing: true }])
      const { rows } = await client.query(
        `SELECT task_i_d FROM payload_jobs_log WHERE state = 'succeeded'`,
      )
      expect(rows).toEqual([{ task_i_d: '1' }])
    })

    it('waits for a job between retries instead of queueing another', async () => {
      fetchMock.mockImplementationOnce(
        async () => new Response('', { status: 502 }),
      )
      await project('published')
      expect(await runDue()).toEqual({ failed: 1, succeeded: 0 })
      expect(await jobs()).toMatchObject([
        { has_error: false, processing: false },
      ])

      await project('published')
      expect(await jobs()).toHaveLength(1)

      expect(await runDue()).toEqual({ failed: 0, succeeded: 1 })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  },
)
