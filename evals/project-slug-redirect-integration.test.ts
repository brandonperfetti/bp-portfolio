// @vitest-environment node
import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * A published project's moves leave redirects, through Payload's real save
 * pipeline on real Postgres (#582).
 *
 * @remarks **Why this tier.** The unit tests pin each hook on its own:
 * `capturePublishedSlug` stashes the served slug, `trackLastPublishedSlug`
 * keeps it across an unpublish, `createPathRedirect` writes the row. Only a
 * real save shows them working in order, on the migrated schema: the
 * `last_published_slug` column, and the `redirects_rels.projects_id` column the
 * reference join needs. And only the site's own reader (`getCmsRedirects` →
 * `resolveRedirect`) shows an old `/projects/<slug>` actually resolving to the
 * current one.
 *
 * The acceptance cases are #582's comment: a rename, and an
 * unpublish → republish under a new slug, both leave a redirect, and a URL
 * moved twice reaches the current one in one hop. Two more come from the
 * branch's review: a rename made with `select` (Payload projects the document
 * before `afterChange`), and a restore of an old version as a draft, whose
 * `beforeChange` sees that version's `published` status.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

/**
 * The real config for the redirect reader, which reaches Payload through the
 * `@payload-config` alias (stubbed for unit tests in `evals/vitest.config.ts`);
 * see `slug-redirect-integration.test.ts`.
 */
vi.mock('@payload-config', async () => ({
  default: (await import('../src/payload.config')).default,
}))

const connectionString = process.env.DATABASE_URI

/** Per run, so a reused development database can never collide. */
const MARKER = `zz-project-redirect-${Date.now().toString(36)}`
const FIRST = `${MARKER}-first`
const SECOND = `${MARKER}-second`
const THIRD = `${MARKER}-third`
const FOURTH = `${MARKER}-fourth`
const FIFTH = `${MARKER}-fifth`

const caseStudy = {
  root: {
    type: 'root',
    format: '',
    indent: 0,
    version: 1,
    direction: 'ltr',
    children: [
      {
        type: 'paragraph',
        format: '',
        indent: 0,
        version: 1,
        direction: 'ltr',
        textFormat: 0,
        children: [
          {
            type: 'text',
            text: 'What shipped.',
            format: 0,
            style: '',
            mode: 'normal',
            detail: 0,
            version: 1,
          },
        ],
      },
    ],
  },
}

describe('project slug redirect integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'a published project’s moves leave redirects (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let id: number | undefined

    // Exact-marker deletes only: every slug and redirect path this file
    // writes carries this run's MARKER.
    const cleanup = async () => {
      if (!payload) return
      await payload.delete({
        collection: 'redirects',
        where: { from: { like: `%${MARKER}%` } },
        overrideAccess: true,
      })
      await payload.delete({
        collection: 'projects',
        where: { title: { equals: MARKER } },
        overrideAccess: true,
      })
    }

    const redirectsFrom = (from: string) =>
      payload.find({
        collection: 'redirects',
        depth: 0,
        overrideAccess: true,
        pagination: false,
        where: { from: { equals: from } },
      })

    const resolve = async (from: string) => {
      const { getCmsRedirects, resolveRedirect } =
        await import('../src/lib/cms/redirectsRepo')
      return resolveRedirect(await getCmsRedirects(), from)
    }

    const stored = () =>
      payload.findByID({
        collection: 'projects',
        id: id as number,
        depth: 0,
        overrideAccess: true,
      })

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      const created = await payload.create({
        collection: 'projects',
        data: {
          title: MARKER,
          slug: FIRST,
          slugLock: true,
          caseStudy,
          _status: 'published',
        } as never,
        overrideAccess: true,
      })
      id = created.id
    }, 120_000)

    afterAll(async () => {
      try {
        await cleanup()
      } finally {
        await payload?.db?.destroy?.()
      }
    }, 60_000)

    it('records the published slug, and never shows it to an anonymous reader', async () => {
      expect((await stored()).lastPublishedSlug).toBe(FIRST)

      const anonymous = await payload.findByID({
        collection: 'projects',
        id: id as number,
        depth: 0,
        overrideAccess: false,
      })
      expect(anonymous.slug).toBe(FIRST)
      expect(anonymous).not.toHaveProperty('lastPublishedSlug')
    }, 60_000)

    it('redirects the old path to the project after a published rename', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { slug: SECOND, slugLock: false, _status: 'published' } as never,
      })

      const rows = await redirectsFrom(`/projects/${FIRST}`)
      expect(rows.totalDocs).toBe(1)
      expect(rows.docs[0].to).toMatchObject({
        type: 'reference',
        reference: { relationTo: 'projects', value: id },
      })
      expect(await resolve(`/projects/${FIRST}`)).toEqual({
        destination: `/projects/${SECOND}`,
        permanent: true,
      })
      expect((await stored()).lastPublishedSlug).toBe(SECOND)
    }, 120_000)

    it('keeps the last published slug through an unpublish, and writes no redirect for it', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { _status: 'draft' } as never,
      })

      const after = await stored()
      expect(after._status).toBe('draft')
      expect(after.lastPublishedSlug).toBe(SECOND)
      expect((await redirectsFrom(`/projects/${SECOND}`)).totalDocs).toBe(0)
    }, 120_000)

    it('redirects the last published path when the project is republished under a new slug', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { slug: THIRD, slugLock: false, _status: 'published' } as never,
      })

      const rows = await redirectsFrom(`/projects/${SECOND}`)
      expect(rows.totalDocs).toBe(1)
      expect(rows.docs[0].to).toMatchObject({
        type: 'reference',
        reference: { relationTo: 'projects', value: id },
      })
      // Both old URLs reach the current one in one hop: the rows follow the
      // project by reference, not by a stored path.
      expect(await resolve(`/projects/${SECOND}`)).toEqual({
        destination: `/projects/${THIRD}`,
        permanent: true,
      })
      expect(await resolve(`/projects/${FIRST}`)).toEqual({
        destination: `/projects/${THIRD}`,
        permanent: true,
      })
      expect((await stored()).lastPublishedSlug).toBe(THIRD)
    }, 120_000)

    it('redirects a rename made with select, whose afterChange document is projected', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        select: { title: true },
        data: { slug: FOURTH, slugLock: false } as never,
      })

      expect((await stored()).slug).toBe(FOURTH)
      expect((await redirectsFrom(`/projects/${THIRD}`)).totalDocs).toBe(1)
      expect(await resolve(`/projects/${THIRD}`)).toEqual({
        destination: `/projects/${FOURTH}`,
        permanent: true,
      })
    }, 120_000)

    it('keeps the last live slug when an old version is restored as a draft', async () => {
      // Unpublished while live at FOURTH, then the FIRST version is restored
      // as a draft and published as FIFTH: the redirect must come from
      // FOURTH, the URL readers last had, not FIRST.
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { _status: 'draft' } as never,
      })
      const { docs: versions } = await payload.findVersions({
        collection: 'projects',
        depth: 0,
        limit: 1,
        overrideAccess: true,
        sort: 'createdAt',
        where: {
          and: [
            { parent: { equals: id } },
            { 'version.slug': { equals: FIRST } },
            { 'version._status': { equals: 'published' } },
          ],
        },
      })
      expect(versions).toHaveLength(1)

      const { createLocalReq, restoreVersionOperation } =
        await import('payload')
      // The Local API wrapper does not forward `draft`; the operation does,
      // as the admin's "Restore as draft" does.
      await restoreVersionOperation({
        id: versions[0].id,
        collection: payload.collections.projects,
        draft: true,
        overrideAccess: true,
        req: await createLocalReq({}, payload),
      } as never)
      expect((await stored()).lastPublishedSlug).toBe(FOURTH)

      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { slug: FIFTH, slugLock: false, _status: 'published' } as never,
      })

      expect((await redirectsFrom(`/projects/${FOURTH}`)).totalDocs).toBe(1)
      expect(await resolve(`/projects/${FOURTH}`)).toEqual({
        destination: `/projects/${FIFTH}`,
        permanent: true,
      })
      expect(await resolve(`/projects/${FIRST}`)).toEqual({
        destination: `/projects/${FIFTH}`,
        permanent: true,
      })
      expect((await stored()).lastPublishedSlug).toBe(FIFTH)
    }, 120_000)

    it('ignores a lastPublishedSlug sent in the request', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { lastPublishedSlug: 'forged', _status: 'published' } as never,
      })
      expect((await stored()).lastPublishedSlug).toBe(FIFTH)
    }, 120_000)
    it('keeps the latest published slug when an unpublish overlaps a rename', async () => {
      const {
        commitTransaction,
        createLocalReq,
        initTransaction,
        killTransaction,
      } = await import('payload')
      const { transactionDb } = await import('../src/access/transactionDb')
      const adapter = payload.db as unknown as PostgresAdapter
      const req = await createLocalReq({}, payload)
      await initTransaction(req)
      const renamed = `${MARKER}-concurrent`
      const republished = `${MARKER}-republished`
      let pending: Promise<unknown> | undefined
      let open = true
      try {
        await payload.update({
          collection: 'projects',
          id: id as number,
          req,
          overrideAccess: true,
          data: { slug: renamed, slugLock: false, _status: 'published' },
        })
        const tx = await transactionDb(req)
        const holder = await tx.execute(sql`SELECT pg_backend_pid() AS pid`)
        const pid = Number(holder.rows[0].pid)

        pending = payload.update({
          collection: 'projects',
          id: id as number,
          overrideAccess: true,
          data: { _status: 'draft' },
        })
        // Wait for the actual row contention before letting the rename commit.
        await vi.waitFor(
          async () => {
            const waiting = await adapter.drizzle.execute(
              sql`SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`,
            )
            expect(waiting.rows).not.toHaveLength(0)
          },
          { timeout: 10_000, interval: 50 },
        )
        await commitTransaction(req)
        open = false
        await pending

        expect(await stored()).toMatchObject({
          _status: 'draft',
          lastPublishedSlug: renamed,
        })
        await payload.update({
          collection: 'projects',
          id: id as number,
          overrideAccess: true,
          data: { slug: republished, slugLock: false, _status: 'published' },
        })
        expect(await resolve(`/projects/${renamed}`)).toEqual({
          destination: `/projects/${republished}`,
          permanent: true,
        })
      } finally {
        if (open) await killTransaction(req)
        await pending?.catch(() => undefined)
      }
    }, 120_000)
  },
)
