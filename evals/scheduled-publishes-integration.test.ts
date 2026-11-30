// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { revalidatePath, revalidateTag } from 'next/cache'
import type { Payload } from 'payload'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import {
  GRACE_MS,
  INTERRUPTED_MS,
  LOCK_IDLE_MS,
  REFUSALS,
  type RunSummary,
  runScheduledPublishes,
} from '../src/lib/jobs/scheduledPublishes'
import { migrations } from '../src/migrations'
import {
  createFixturePage,
  createFixturePost,
} from './fixtures/payload-fixtures'

/**
 * The schedule runner over real jobs (#510).
 *
 * @remarks The runner works the whole queue, and the tier's files share one
 * database: here it would take the job `slug-redirect-integration.test.ts`
 * queues, and that file's own drain would take these. So this file owns a
 * scratch database on the same server, and drops it afterwards.
 */

type Client = {
  connect(): Promise<void>
  end(): Promise<void>
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
}
const { Client: PgClient } = createRequire(
  createRequire(import.meta.url).resolve('@payloadcms/db-postgres'),
)('pg') as { Client: new (options: { connectionString: string }) => Client }

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}))

const connectionString = process.env.DATABASE_URI
const scratch = `bp_510_schedules_${randomUUID().replaceAll('-', '')}`
const MINUTE = 60_000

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

/** A run in which nothing was due. */
const NOTHING: RunSummary = {
  busy: false,
  failed: 0,
  interrupted: 0,
  invalid: 0,
  missed: 0,
  more: false,
  succeeded: 0,
}

describe('the schedule runner requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'scheduled publishes (real Payload, scratch Postgres database)',
  { timeout: 60_000 },
  () => {
    let admin: Client
    let client: Client
    let payload: Payload
    let owner: number
    let agent: number
    const url = new URL(connectionString ?? 'postgres://unset')
    url.pathname = `/${scratch}`

    const account = async (role: 'agent' | 'owner') =>
      (
        await payload.create({
          collection: 'users',
          data: {
            email: `${randomUUID()}@example.test`,
            name: role,
            password: randomUUID(),
            role,
          },
          overrideAccess: true,
        })
      ).id as number

    const post = async (status: 'draft' | 'published') =>
      (
        await createFixturePost(payload, {
          data: {
            title: 'Scheduled',
            slug: `zz-schedules-${randomUUID()}`,
            content: CONTENT,
            _status: status,
          },
        })
      ).id as number

    const page = async (status: 'draft' | 'published') =>
      (
        await createFixturePage(payload, {
          data: {
            title: 'Scheduled',
            slug: `zz-schedules-${randomUUID()}`,
            _status: status,
            hero: { type: 'none' },
            layout: [{ blockType: 'content', columns: [{ size: 'full' }] }],
          },
        })
      ).id as number

    const statusOf = async (collection: 'pages' | 'posts', id: number) =>
      (
        await payload.findByID({
          collection,
          id,
          depth: 0,
          overrideAccess: true,
        })
      )._status

    /** Queue what `/admin` queues, `late` milliseconds overdue. */
    const schedule = async (
      value: number,
      {
        late = MINUTE,
        relationTo = 'posts',
        type = 'publish',
        user = { relationTo: 'users', value: owner } as unknown,
      }: {
        late?: number
        relationTo?: 'pages' | 'posts'
        type?: 'publish' | 'unpublish'
        user?: unknown
      } = {},
    ) =>
      (
        await payload.jobs.queue({
          task: 'schedulePublish',
          input: {
            type,
            // `/admin` stores the id as a string.
            doc: { relationTo, value: String(value) },
            user,
          } as never,
          waitUntil: new Date(Date.now() - late),
        })
      ).id as number

    /** The stored job, or nothing once it has succeeded. */
    const job = async (id: number) =>
      (
        await client.query(
          'SELECT has_error, processing, error, completed_at FROM payload_jobs WHERE id = $1',
          [id],
        )
      ).rows[0]

    const refused = (reason: keyof typeof REFUSALS) => ({
      completed_at: null,
      error: { message: REFUSALS[reason], name: reason },
      has_error: true,
      processing: false,
    })

    const runOnce = () => runScheduledPublishes(payload)
    /** Call as the workflow does, until nothing more is due. */
    const run = async () => {
      const total = { ...NOTHING }
      for (let calls = 0; calls < 20; calls += 1) {
        const { more, ...counts } = await runOnce()
        if (counts.busy) return { ...total, busy: true }
        for (const [name, count] of Object.entries(counts)) {
          if (typeof count === 'number') {
            total[name as 'succeeded'] += count
          }
        }
        if (!more) return total
      }
      throw new Error('the runs never ended')
    }

    beforeAll(async () => {
      admin = new PgClient({ connectionString: connectionString! })
      await admin.connect()
      await admin.query(`DROP DATABASE IF EXISTS ${scratch}`)
      await admin.query(`CREATE DATABASE ${scratch}`)

      // The config reads these when it is imported, below.
      vi.stubEnv('DATABASE_URI', url.href)
      vi.stubEnv('BLOB_READ_WRITE_TOKEN', '')
      // Unset, not empty: the provider would send an empty key.
      vi.stubEnv('OPENAI_API_KEY', undefined)
      const [{ getPayload }, { default: config }] = await Promise.all([
        import('payload'),
        import('../src/payload.config'),
      ])
      payload = await getPayload({ config })
      await payload.db.migrate({ migrations: migrations as never })

      client = new PgClient({ connectionString: url.href })
      await client.connect()
      owner = await account('owner')
      agent = await account('agent')
    }, 240_000)

    beforeEach(async () => {
      await client.query('DELETE FROM payload_jobs')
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
      expect(
        (payload.db as unknown as PostgresAdapter).poolOptions.connectionString,
      ).toBe(url.href)
    })

    it('does nothing when nothing is scheduled', async () => {
      expect(await run()).toEqual(NOTHING)
    })

    it.each([
      ['posts', 'publish'],
      ['posts', 'unpublish'],
      ['pages', 'publish'],
      ['pages', 'unpublish'],
    ] as const)(
      '%s: %ses one that is due, purges its page and clears the job',
      async (relationTo, type) => {
        const make = relationTo === 'posts' ? post : page
        const id = await make(type === 'publish' ? 'draft' : 'published')
        const { slug } = await payload.findByID({
          collection: relationTo,
          id,
          depth: 0,
          overrideAccess: true,
        })
        const due = await schedule(id, { relationTo, type })
        vi.mocked(revalidatePath).mockClear()
        vi.mocked(revalidateTag).mockClear()

        expect(await runOnce()).toEqual({ ...NOTHING, succeeded: 1 })
        expect(await statusOf(relationTo, id)).toBe(
          type === 'publish' ? 'published' : 'draft',
        )
        expect(vi.mocked(revalidatePath).mock.calls.flat()).toContain(
          relationTo === 'posts' ? `/articles/${slug}` : `/${slug}`,
        )
        expect(revalidateTag).toHaveBeenCalledWith(relationTo, { expire: 0 })
        expect(await job(due)).toBeUndefined()
      },
    )

    it('takes one per call, the earliest first, whatever order they were scheduled in', async () => {
      const id = await post('draft')
      await schedule(id, { late: MINUTE, type: 'unpublish' })
      await schedule(id, { late: 2 * MINUTE })

      expect(await runOnce()).toEqual({ ...NOTHING, more: true, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('published')
      expect(await runOnce()).toEqual({ ...NOTHING, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('draft')
    })

    it('runs one of any queue: it would be due for ever otherwise', async () => {
      const id = await post('draft')
      const due = await schedule(id)
      await client.query(
        `UPDATE payload_jobs SET queue = 'nightly' WHERE id = $1`,
        [due],
      )

      expect(await run()).toEqual({ ...NOTHING, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('published')
    })

    it('leaves what is not due yet', async () => {
      const id = await post('draft')
      const later = await schedule(id, { late: -5 * MINUTE })

      expect(await run()).toEqual(NOTHING)
      expect(await statusOf('posts', id)).toBe('draft')
      expect(await job(later)).toMatchObject({
        error: null,
        has_error: false,
        processing: false,
      })
    })

    it('never fires an overdue schedule: it is refused, and says so', async () => {
      const id = await post('draft')
      const live = await post('published')
      const missed = await schedule(id, { late: GRACE_MS + MINUTE })
      const months = await schedule(live, {
        late: 100 * GRACE_MS,
        type: 'unpublish',
      })
      const inside = await schedule(await post('draft'), {
        late: GRACE_MS - 5 * MINUTE,
      })

      expect(await run()).toEqual({ ...NOTHING, missed: 2, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('draft')
      expect(await statusOf('posts', live)).toBe('published')
      expect(await job(missed)).toEqual(refused('missed'))
      expect(await job(months)).toEqual(refused('missed'))
      expect(await job(inside)).toBeUndefined()
      // Reported once, and never run later either.
      expect(await run()).toEqual(NOTHING)
      expect(await statusOf('posts', id)).toBe('draft')
    })

    it('runs each as the account that scheduled it, and a failure blocks nothing', async () => {
      const [byAgent, byDeleted, byOwner, live] = [
        await post('draft'),
        await post('draft'),
        await post('draft'),
        await post('published'),
      ]
      const gone = await account('owner')
      const jobs = {
        agent: await schedule(byAgent, {
          late: 5 * MINUTE,
          user: { relationTo: 'users', value: agent },
        }),
        agentDown: await schedule(live, {
          late: 4 * MINUTE,
          type: 'unpublish',
          user: { relationTo: 'users', value: agent },
        }),
        deleted: await schedule(byDeleted, {
          late: 3 * MINUTE,
          user: { relationTo: 'users', value: gone },
        }),
        noPost: await schedule(byOwner, { late: 2 * MINUTE }),
        owner: await schedule(byOwner),
      }
      await client.query(
        `UPDATE payload_jobs SET input = jsonb_set(input, '{doc,value}', '"2000000000"') WHERE id = $1`,
        [jobs.noPost],
      )
      await payload.delete({
        collection: 'users',
        id: gone,
        overrideAccess: true,
      })

      expect(await run()).toEqual({ ...NOTHING, failed: 4, succeeded: 1 })
      expect(await statusOf('posts', byAgent)).toBe('draft')
      expect(await statusOf('posts', live)).toBe('published')
      expect(await statusOf('posts', byDeleted)).toBe('draft')
      expect(await statusOf('posts', byOwner)).toBe('published')
      for (const id of [
        jobs.agent,
        jobs.agentDown,
        jobs.deleted,
        jobs.noPost,
      ]) {
        expect(await job(id)).toMatchObject({
          error: expect.anything(),
          has_error: true,
          processing: false,
        })
      }
      expect(await job(jobs.owner)).toBeUndefined()
      // Not retried.
      expect(await run()).toEqual(NOTHING)
    })

    it('judges the account as it is now, not as it was', async () => {
      const demoted = await account('owner')
      const id = await post('draft')
      await schedule(id, { user: { relationTo: 'users', value: demoted } })
      await payload.update({
        collection: 'users',
        id: demoted,
        data: { role: 'agent' },
        overrideAccess: true,
      })

      expect(await run()).toEqual({ ...NOTHING, failed: 1 })
      expect(await statusOf('posts', id)).toBe('draft')
    })

    it.each([
      ['no account', `input - 'user'`],
      ['an empty account', `jsonb_set(input, '{user}', 'null')`],
      ['an account by bare id', `jsonb_set(input, '{user}', '1')`],
      ['a list of accounts', `jsonb_set(input, '{user}', '[{}]')`],
      ['no document', `input - 'doc'`],
      [
        'an id in another notation',
        `jsonb_set(input, '{doc,value}', '"0x10"')`,
      ],
      ['a padded id', `jsonb_set(input, '{doc,value}', '" 16"')`],
      [
        'a list of one id',
        `jsonb_set(input, '{doc,value}', jsonb_build_array(input#>'{doc,value}'))`,
      ],
      ['an unknown type', `jsonb_set(input, '{type}', '"Publish"')`],
      ['an empty type', `jsonb_set(input, '{type}', 'null')`],
      [
        'a global as well as a document',
        `jsonb_set(input, '{global}', '"footer"')`,
      ],
      [
        'a document of another collection',
        `jsonb_set(input, '{doc,relationTo}', '"media"')`,
      ],
      ['no input', 'NULL'],
    ])('refuses a job with %s instead of running it', async (_, input) => {
      const id = await post('draft')
      const other = await post('draft')
      const refusedJob = await schedule(id, { late: 2 * MINUTE })
      await schedule(other)
      await client.query(
        `UPDATE payload_jobs SET input = ${input} WHERE id = $1`,
        [refusedJob],
      )
      const ran = vi.spyOn(payload.jobs, 'run')

      expect(await runOnce()).toEqual({ ...NOTHING, invalid: 1, more: true })
      expect(ran).not.toHaveBeenCalled()
      ran.mockRestore()
      expect(await job(refusedJob)).toEqual(refused('invalid'))
      // And it holds up nothing.
      expect(await run()).toEqual({ ...NOTHING, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('draft')
      expect(await statusOf('posts', other)).toBe('published')
    })

    /** Save a draft of a post, as autosave does or as a version of its own. */
    const unfinished = (id: number, title: string, autosave = true) =>
      payload.update({
        collection: 'posts',
        id,
        autosave,
        data: { title },
        draft: true,
        overrideAccess: true,
      })

    it.each([
      ['a draft', 'draft', 'publish'],
      ['a live post with a newer draft', 'published', 'publish'],
      ['a live post', 'published', 'unpublish'],
    ] as const)('reports a lost commit on %s', async (name, status, type) => {
      const id = await post(status)
      if (name.includes('newer')) await unfinished(id, 'Newer')
      const lost = await schedule(id, { type })
      // What a lost commit looks like: the job is deleted, nothing is stored.
      vi.spyOn(payload.jobs, 'run').mockImplementationOnce(async () => {
        await client.query('DELETE FROM payload_jobs WHERE id = $1', [lost])
        // Nor do a save of it or another document's publish pass for it.
        await unfinished(id, 'Saved meanwhile', false)
        await post(type === 'publish' ? 'published' : 'draft')
        return { jobStatus: { [lost]: { status: 'success' } } } as never
      })

      expect(await runOnce()).toEqual({ ...NOTHING, failed: 1 })
      const { rows } = await client.query(
        `SELECT id, input#>>'{doc,value}' AS doc, wait_until <= now() AS due FROM payload_jobs`,
      )
      expect(rows).toEqual([
        { id: expect.any(Number), doc: String(id), due: true },
      ])
      expect(await job(rows[0].id as number)).toEqual(refused('unconfirmed'))
      // Reported once, and never run.
      expect(await run()).toEqual(NOTHING)
      expect(await statusOf('posts', id)).toBe(status)
    })

    it('publishes the newer draft of a live post, and an editor who saves at that moment raises no alarm', async () => {
      const id = await post('published')
      await unfinished(id, 'Newer')
      await schedule(id)
      const run = payload.jobs.run.bind(payload.jobs)
      vi.spyOn(payload.jobs, 'run').mockImplementationOnce((async (
        args: never,
      ) => {
        const result = await run(args)
        await unfinished(id, 'Newer still')
        return result
      }) as never)

      expect(await runOnce()).toEqual({ ...NOTHING, succeeded: 1 })
      const { rows } = await client.query(
        'SELECT title, _status FROM posts WHERE id = $1',
        [id],
      )
      expect(rows).toEqual([{ _status: 'published', title: 'Newer' }])
    })

    it('does not wait for an owner who has the document open', async () => {
      const id = await post('draft')
      const other = await account('owner')
      await payload.create({
        collection: 'payload-locked-documents',
        data: {
          document: { relationTo: 'posts', value: id },
          user: { relationTo: 'users', value: other },
        },
        overrideAccess: true,
      })
      await schedule(id)

      const locks = async () =>
        (
          await payload.count({
            collection: 'payload-locked-documents',
            overrideAccess: true,
            where: {
              and: [
                { 'document.relationTo': { equals: 'posts' } },
                { 'document.value': { equals: id } },
              ],
            },
          })
        ).totalDocs
      expect(await locks()).toBe(1)

      expect(await run()).toEqual({ ...NOTHING, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('published')
      expect(await locks()).toBe(0)
    })

    it('names the document in the server log before it runs the job', async () => {
      const id = await post('draft')
      const jobID = await schedule(id)
      const logged = vi.spyOn(payload.logger, 'info')
      vi.spyOn(payload.jobs, 'run').mockImplementationOnce(async () => {
        expect(logged).toHaveBeenCalledWith({
          doc: `posts/${id}`,
          jobID,
          msg: '[schedules] running a schedule',
          wanted: 'published',
        })
        throw new Error('the run died')
      })

      await expect(runOnce()).rejects.toThrow('the run died')
      logged.mockRestore()
    })

    it('says so when a job that is due cannot be claimed, and does not take it for ever', async () => {
      const id = await post('draft')
      const other = await post('draft')
      const stuck = await schedule(id, { late: 2 * MINUTE })
      await schedule(other)
      vi.spyOn(payload.jobs, 'run').mockImplementationOnce(
        async () => ({ noJobsRemaining: true }) as never,
      )
      await expect(runOnce()).rejects.toThrow('could not be claimed')

      // What Payload does not claim is not due, so it holds nothing up.
      await client.query(
        'UPDATE payload_jobs SET processing = NULL WHERE id = $1',
        [stuck],
      )
      expect(await run()).toEqual({ ...NOTHING, succeeded: 1 })
      expect(await statusOf('posts', other)).toBe('published')
      await client.query(
        `UPDATE payload_jobs SET wait_until = now() - interval '7 hours' WHERE id = $1`,
        [stuck],
      )
      expect(await run()).toEqual({ ...NOTHING, missed: 1 })
      expect(await job(stuck)).toEqual(refused('missed'))
    })

    it('counts nothing for a job that was cancelled before it could be claimed', async () => {
      const id = await post('draft')
      const cancelled = await schedule(id, { late: 2 * MINUTE })
      await schedule(id)
      vi.spyOn(payload.jobs, 'run').mockImplementationOnce(async () => {
        await client.query('DELETE FROM payload_jobs WHERE id = $1', [
          cancelled,
        ])
        return { noJobsRemaining: true } as never
      })

      expect(await runOnce()).toEqual({ ...NOTHING, more: true })
    })

    it('lets Postgres end a lock that nobody is working under', async () => {
      const { drizzle } = payload.db as unknown as PostgresAdapter
      const begin = drizzle.transaction.bind(drizzle)
      let shown: unknown
      const spy = vi.spyOn(drizzle, 'transaction').mockImplementationOnce(((
        work: (tx: never) => Promise<unknown>,
      ) =>
        begin(async (tx) => {
          const result = await work(tx as never)
          shown = (
            await tx.execute(
              sql`SELECT setting FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'`,
            )
          ).rows[0].setting
          return result
        })) as never)

      expect(await runOnce()).toEqual(NOTHING)
      spy.mockRestore()
      expect(shown).toBe(String(LOCK_IDLE_MS))
      // The transaction's own: the connection goes back to the pool without it.
      expect(
        (
          await drizzle.execute(
            sql`SELECT setting FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'`,
          )
        ).rows[0].setting,
      ).toBe('0')
    })

    it('reports a job an earlier run left half done, and does not repeat it', async () => {
      const id = await post('draft')
      const [dead, running] = [await schedule(id), await schedule(id)]
      await client.query(
        `UPDATE payload_jobs SET processing = true, updated_at = now() - $2::interval WHERE id = $1`,
        [dead, `${INTERRUPTED_MS + MINUTE} milliseconds`],
      )
      await client.query(
        `UPDATE payload_jobs SET processing = true, updated_at = now() - $2::interval WHERE id = $1`,
        [running, `${INTERRUPTED_MS - 5 * MINUTE} milliseconds`],
      )

      expect(await run()).toEqual({ ...NOTHING, interrupted: 1 })
      expect(await job(dead)).toEqual(refused('interrupted'))
      expect(await job(running)).toMatchObject({
        has_error: false,
        processing: true,
      })
      expect(await statusOf('posts', id)).toBe('draft')
    })

    it('leaves a job of any other task, however late, and one without a date', async () => {
      const id = await post('draft')
      const others = [
        await schedule(id),
        await schedule(id, { late: GRACE_MS + MINUTE }),
        await schedule(id, { user: 1 }),
        await schedule(id),
      ]
      const dateless = await schedule(id)
      await client.query(
        `UPDATE payload_jobs SET task_slug = 'inline' WHERE id = ANY($1)`,
        [others],
      )
      await client.query(
        `UPDATE payload_jobs SET processing = true, updated_at = now() - interval '1 day' WHERE id = $1`,
        [others[3]],
      )
      await client.query(
        `UPDATE payload_jobs SET wait_until = NULL WHERE id = $1`,
        [dateless],
      )
      const state = () => Promise.all([...others, dateless].map(job))
      const before = await state()

      expect(await run()).toEqual(NOTHING)
      expect(await state()).toEqual(before)
      expect(await statusOf('posts', id)).toBe('draft')
    })

    it('leaves what is not due by its own clock', async () => {
      const id = await post('draft')
      await schedule(id)
      const started = new Date(Date.now() - 10 * MINUTE)

      expect(await runScheduledPublishes(payload, started)).toEqual(NOTHING)
      expect(await statusOf('posts', id)).toBe('draft')
    })

    it('does nothing while another run is under way, and works again after it', async () => {
      const id = await post('draft')
      const missed = await schedule(id, { late: GRACE_MS + MINUTE })
      const due = await schedule(id)
      const before = [await job(missed), await job(due)]
      await client.query('BEGIN')
      try {
        await client.query('SELECT pg_advisory_xact_lock(510, 0)')
        expect(await run()).toEqual({ ...NOTHING, busy: true })
      } finally {
        await client.query('ROLLBACK')
      }
      expect([await job(missed), await job(due)]).toEqual(before)

      expect(await run()).toEqual({ ...NOTHING, missed: 1, succeeded: 1 })
      expect(await statusOf('posts', id)).toBe('published')
    })

    it('runs each job once when calls overlap', async () => {
      const ids = [
        await post('draft'),
        await post('draft'),
        await post('draft'),
      ]
      for (const id of ids) await schedule(id)
      const versions = async () =>
        Number(
          (
            await client.query(
              `SELECT count(*) AS n FROM _posts_v WHERE parent_id = ANY($1) AND version__status = 'published'`,
              [ids],
            )
          ).rows[0].n,
        )

      // The first holds the lock until the other two have tried it.
      let letGo = () => {}
      const others = new Promise<void>((resolve) => (letGo = resolve))
      const run1 = payload.jobs.run.bind(payload.jobs)
      let started = () => {}
      const holding = new Promise<void>((resolve) => (started = resolve))
      vi.spyOn(payload.jobs, 'run').mockImplementationOnce((async (
        args: never,
      ) => {
        started()
        await others
        return run1(args)
      }) as never)
      const first = runOnce()
      await holding
      try {
        expect(await Promise.all([runOnce(), runOnce()])).toEqual([
          { ...NOTHING, busy: true },
          { ...NOTHING, busy: true },
        ])
      } finally {
        letGo()
      }
      expect(await first).toEqual({ ...NOTHING, more: true, succeeded: 1 })
      expect(await versions()).toBe(1)
      await Promise.all([run(), run(), run()])
      await run()
      expect(await versions()).toBe(3)
    })

    it('keeps its refusals and lets go of the queue when the run itself fails', async () => {
      const id = await post('draft')
      const missed = await schedule(id, { late: GRACE_MS + MINUTE })
      await schedule(id)
      const broken = vi
        .spyOn(payload.jobs, 'run')
        .mockRejectedValueOnce(new Error('queue unavailable'))

      await expect(run()).rejects.toThrow('queue unavailable')
      broken.mockRestore()
      expect(await job(missed)).toEqual(refused('missed'))
      expect(await run()).toEqual({ ...NOTHING, succeeded: 1 })
    })
  },
)
