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
const MARKER = 'zz-projects-case-study'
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
    let id: number

    const cleanup = async () => {
      await payload?.delete({
        collection: 'projects',
        where: { slug: { like: `%${MARKER}%` } },
        overrideAccess: true,
      })
    }

    const anonymousRead = () =>
      payload.findByID({
        collection: 'projects',
        id,
        depth: 0,
        overrideAccess: false,
      })

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      await cleanup()
      const created = await payload.create({
        collection: 'projects',
        data: {
          title: MARKER,
          slug: MARKER,
          repository: REPOSITORY,
          caseStudy: lexical(paragraph('What shipped.')),
        } as never,
        overrideAccess: true,
      })
      id = created.id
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
        id,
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
        id,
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
          id,
          data: { repository: 'https://github.com/owner/repo.git' },
          overrideAccess: true,
        }),
      ).rejects.toThrow(/Repository/)
    })
  },
)
