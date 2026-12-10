// @vitest-environment node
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
 * moved twice reaches the current one in one hop.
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

    it('ignores a lastPublishedSlug sent in the request', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        overrideAccess: true,
        data: { lastPublishedSlug: 'forged', _status: 'published' } as never,
      })
      expect((await stored()).lastPublishedSlug).toBe(THIRD)
    }, 120_000)
  },
)
