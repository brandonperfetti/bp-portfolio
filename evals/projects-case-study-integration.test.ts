// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * The Projects case-study fields through Payload's real save pipeline on real
 * Postgres (#567).
 *
 * @remarks **Why this tier.** The unit tests prove the two `beforeValidate`
 * hooks return `null` and are bound to their fields. They cannot prove Payload
 * still applies a field hook's return value on create and on a partial update:
 * a Payload upgrade that kept the binding and dropped the returned `null`
 * would leave them green while a cleared field stored `""` or a blank Lexical
 * document again, which bpOS would read as a repository or a case study.
 *
 * What is real: Postgres, the migrated schema, Payload's create and update
 * operations, the field hooks and validators, and an anonymous read with
 * `overrideAccess: false`. `next/cache` is stubbed because the collection's
 * revalidation hook needs a Next request scope; Corvus's embedding refresh
 * fails without a provider key and keeps the write, as it does everywhere in
 * this tier.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const connectionString = process.env.DATABASE_URI
// Per run, so the fixture can never share a slug with a project that already
// exists on a reused development database; cleanup deletes by id only.
const MARKER = `zz-projects-case-study-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`
const REPOSITORY = 'https://github.com/brandonperfetti/bp-portfolio'

const lexical = (...children: unknown[]) => ({
  root: {
    type: 'root',
    format: '',
    indent: 0,
    version: 1,
    direction: 'ltr',
    children,
  },
})
const paragraph = (text?: string) => ({
  type: 'paragraph',
  format: '',
  indent: 0,
  version: 1,
  direction: 'ltr',
  textFormat: 0,
  children:
    text === undefined
      ? []
      : [
          {
            type: 'text',
            text,
            format: 0,
            style: '',
            mode: 'normal',
            detail: 0,
            version: 1,
          },
        ],
})

describe('projects case-study integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'Projects case-study fields (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let id: number | undefined
    let setup: Promise<unknown> | undefined

    // Deletes by this run's exact slug, never a pattern: the slug is unique to
    // the run, so it can match only a row this run created. It does not rely
    // on `id`, which is unknown when the insert commits but its
    // acknowledgement is lost, or when a timeout starts teardown while the
    // create is still in flight; teardown waits for setup to settle first.
    const cleanup = async () => {
      await setup?.catch(() => undefined)
      await payload?.delete({
        collection: 'projects',
        where: { slug: { equals: MARKER } },
        overrideAccess: true,
      })
    }

    const anonymousRead = () =>
      payload.findByID({
        collection: 'projects',
        id: id as number,
        depth: 0,
        overrideAccess: false,
      })

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      const create = payload.create({
        collection: 'projects',
        data: {
          title: MARKER,
          slug: MARKER,
          repository: REPOSITORY,
          caseStudy: lexical(paragraph('What shipped.')),
          // Projects have drafts since #581; the anonymous reads below need
          // a published project.
          _status: 'published',
        } as never,
        overrideAccess: true,
      })
      setup = create
      id = (await create).id
    }, 120_000)

    afterAll(async () => {
      await cleanup()
    }, 60_000)

    it('serves both fields to an anonymous reader once set', async () => {
      const read = await anonymousRead()
      expect(read.repository).toBe(REPOSITORY)
      expect(JSON.stringify(read.caseStudy)).toContain('What shipped.')
    })

    it('keeps both fields through a partial update that omits them', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        data: { description: `${MARKER} edited` },
        overrideAccess: true,
      })
      const read = await anonymousRead()
      expect(read.repository).toBe(REPOSITORY)
      expect(JSON.stringify(read.caseStudy)).toContain('What shipped.')
    })

    it('stores a cleared repository and an emptied case study as null', async () => {
      await payload.update({
        collection: 'projects',
        id: id as number,
        data: {
          repository: '',
          // What the admin editor saves after its last paragraph is deleted.
          caseStudy: lexical(paragraph()),
        } as never,
        overrideAccess: true,
      })
      const read = await anonymousRead()
      expect(read.repository).toBeNull()
      expect(read.caseStudy).toBeNull()
    })

    it('still refuses a repository address of the wrong shape', async () => {
      await expect(
        payload.update({
          collection: 'projects',
          id: id as number,
          data: { repository: 'https://github.com/owner/repo.git' },
          overrideAccess: true,
        }),
      ).rejects.toThrow(/Repository/)
    })

    it('refuses a second project with the same slug, as a field error on slug (#581)', async () => {
      // /projects/<slug> (#582) and bpOS resolve a project by its slug. If
      // this create ever succeeds, cleanup deletes both by the shared slug.
      const second = payload.create({
        collection: 'projects',
        data: { title: `${MARKER} twin`, slug: MARKER, _status: 'published' },
        overrideAccess: true,
      })
      await expect(second).rejects.toMatchObject({
        name: 'ValidationError',
        data: {
          errors: [expect.objectContaining({ path: 'slug' })],
        },
      })
    })
  },
)
