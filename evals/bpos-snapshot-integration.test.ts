// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createFixturePost } from './fixtures/payload-fixtures'

/**
 * The bpOS snapshot (#568) on real Postgres through Payload's real access
 * rules.
 *
 * @remarks **Why this tier.** The unit tests feed the projection hand-made
 * documents, so they cannot prove what an anonymous read actually returns:
 * that a draft never arrives, that a gated post's body is withheld by its
 * field rule before the projection's own check, or that a tab-only case study
 * survives the save-time hook (by design) and is nulled here. Each body is a
 * unique sentinel, so "absent" is checked over the whole serialized response.
 *
 * `next/cache` is stubbed: the readers' `'use cache'` scopes run as plain
 * functions, and the collection hooks' purges need no Next request scope.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))
vi.mock('next/headers', () => ({
  draftMode: async () => ({ isEnabled: false }),
}))

const connectionString = process.env.DATABASE_URI
// Per run, so no fixture can share a slug with an existing row; teardown
// deletes these exact slugs only.
const MARKER = `zz-bpos-snapshot-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`
const SLUGS = {
  public: `${MARKER}-public`,
  gated: `${MARKER}-gated`,
  draft: `${MARKER}-draft`,
  cert: `${MARKER}-cert`,
  draftCert: `${MARKER}-cert-draft`,
  project: `${MARKER}-project`,
  draftProject: `${MARKER}-project-draft`,
}
const BODY = {
  public: `${MARKER} PUBLIC BODY`,
  gated: `${MARKER} GATED BODY`,
  draft: `${MARKER} DRAFT BODY`,
}

/** What the admin editor stores for a paragraph holding one pasted tab. */
const tabOnly = {
  root: {
    type: 'root',
    format: '',
    indent: 0,
    version: 1,
    direction: null,
    children: [
      {
        type: 'paragraph',
        format: '',
        indent: 0,
        version: 1,
        direction: null,
        textFormat: 0,
        children: [
          {
            type: 'tab',
            text: '\t',
            format: 0,
            style: '',
            mode: 'normal',
            detail: 2,
            version: 1,
          },
        ],
      },
    ],
  },
}

const lexical = (text: string) => ({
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
            text,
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
})

describe('bpOS snapshot integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'bpOS snapshot (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let snapshot: Awaited<
      ReturnType<typeof import('../src/lib/bpos/snapshot').getBposSnapshot>
    >
    let setup: Promise<unknown> | undefined

    const cleanup = async () => {
      await setup?.catch(() => undefined)
      if (!payload) return
      await payload.delete({
        collection: 'posts',
        where: { slug: { in: [SLUGS.public, SLUGS.gated, SLUGS.draft] } },
        overrideAccess: true,
      })
      await payload.delete({
        collection: 'certifications',
        where: { slug: { in: [SLUGS.cert, SLUGS.draftCert] } },
        overrideAccess: true,
      })
      await payload.delete({
        collection: 'projects',
        where: { slug: { in: [SLUGS.project, SLUGS.draftProject] } },
        overrideAccess: true,
      })
    }

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      const create = async () => {
        await createFixturePost(payload, {
          data: {
            title: 'Public',
            slug: SLUGS.public,
            _status: 'published',
            content: lexical(BODY.public),
          },
        })
        await createFixturePost(payload, {
          data: {
            title: 'Gated',
            slug: SLUGS.gated,
            _status: 'published',
            access: { visibility: 'gated' },
            content: lexical(BODY.gated),
          },
        })
        await createFixturePost(payload, {
          data: {
            title: 'Draft',
            slug: SLUGS.draft,
            _status: 'draft',
            content: lexical(BODY.draft),
          },
        })
        for (const [slug, status] of [
          [SLUGS.cert, 'published'],
          [SLUGS.draftCert, 'draft'],
        ] as const) {
          await payload.create({
            collection: 'certifications',
            overrideAccess: true,
            data: {
              name: slug,
              issuer: 'Issuer',
              issuedDate: '2025-01-10T00:00:00.000Z',
              slug,
              _status: status,
            } as never,
          })
        }
        await payload.create({
          collection: 'projects',
          overrideAccess: true,
          data: {
            title: SLUGS.project,
            slug: SLUGS.project,
            // Projects have drafts since #581; a new one is a draft.
            _status: 'published',
            // A pasted tab is a Lexical `tab` node, which #567's save-time
            // rule keeps by design (Brandon's option A; it nulls whitespace
            // `text` nodes only). The projection must null it.
            caseStudy: tabOnly,
          } as never,
        })
        // #581: an unpublished project stays out of the snapshot.
        await payload.create({
          collection: 'projects',
          overrideAccess: true,
          draft: true,
          data: {
            title: SLUGS.draftProject,
            slug: SLUGS.draftProject,
          } as never,
        })
      }
      setup = create()
      await setup
      const { getBposSnapshot } = await import('../src/lib/bpos/snapshot')
      snapshot = await getBposSnapshot()
    }, 180_000)

    afterAll(cleanup, 60_000)

    it('serves a published public post with its body', () => {
      const post = snapshot.posts.find((p) => p.slug === SLUGS.public)
      expect(post?.visibility).toBe('public')
      expect(JSON.stringify(post?.content)).toContain(BODY.public)
      expect(post?.url).toMatch(new RegExp(`/articles/${SLUGS.public}$`))
    })

    it('serves a gated post with a null body, and the body nowhere', () => {
      const post = snapshot.posts.find((p) => p.slug === SLUGS.gated)
      expect(post?.visibility).toBe('gated')
      expect(post?.content).toBeNull()
      expect(JSON.stringify(snapshot)).not.toContain(BODY.gated)
    })

    it('never reads a gated body, even when asked for it by id', async () => {
      const { readPublicPostContent } = await import('../src/lib/bpos/snapshot')
      const gated = await payload.find({
        collection: 'posts',
        where: { slug: { equals: SLUGS.gated } },
        overrideAccess: true,
        depth: 0,
      })
      const id = gated.docs[0]?.id as number
      // Control: a content-only select hides the visibility from the body's
      // field rule, which then reads the row as public. This is why the
      // reader selects `access` too; if Payload ever stops doing this, the
      // control fails and the comment in snapshot.ts can be revisited.
      const contentOnly = await payload.find({
        collection: 'posts',
        where: { id: { equals: id } },
        overrideAccess: false,
        depth: 0,
        select: { content: true },
      })
      expect(JSON.stringify(contentOnly.docs[0]?.content)).toContain(BODY.gated)
      expect(await readPublicPostContent(payload, id)).toBeNull()
    })

    it('leaves drafts out entirely', () => {
      const serialized = JSON.stringify(snapshot)
      expect(serialized).not.toContain(SLUGS.draft)
      expect(serialized).not.toContain(BODY.draft)
      expect(serialized).not.toContain(SLUGS.draftCert)
      expect(serialized).not.toContain(SLUGS.draftProject)
      expect(snapshot.certifications.some((c) => c.slug === SLUGS.cert)).toBe(
        true,
      )
    })

    it('nulls a stored tab-only case study', async () => {
      const stored = await payload.find({
        collection: 'projects',
        where: { slug: { equals: SLUGS.project } },
        overrideAccess: true,
        depth: 0,
      })
      // Control: the tab really is stored, so the null below is the
      // projection's doing, not the save-time hook's.
      expect(stored.docs[0]?.caseStudy).not.toBeNull()
      const project = snapshot.projects.find((p) => p.slug === SLUGS.project)
      expect(project).toBeDefined()
      expect(project?.caseStudy).toBeNull()
    })
  },
)
