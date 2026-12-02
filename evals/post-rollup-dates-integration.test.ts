// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  createFixturePage,
  createFixturePost,
} from './fixtures/payload-fixtures'

/**
 * A Post Rollup leaves out a published post until its date (#511), on REAL
 * Postgres: the date rule is a `where`, so only a query shows that it combines
 * with the source and comes before the limit.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-rollup-dates'
const DAY = 86_400_000

const content = {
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
        children: [
          {
            type: 'text',
            text: 'body',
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

describe('post rollup dates integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'post rollups and the publish date (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let repo: typeof import('../src/lib/cms/articlesRepo')
    let pageId: number
    let categoryId: number

    const cleanup = async () => {
      for (const collection of ['posts', 'pages', 'categories'] as const) {
        await payload?.delete({
          collection,
          where: { slug: { like: `%${MARKER}%` } },
          overrideAccess: true,
        })
      }
    }

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      await cleanup()
      repo = await import('../src/lib/cms/articlesRepo')

      const category = await payload.create({
        collection: 'categories',
        data: { title: MARKER, slug: MARKER } as never,
        overrideAccess: true,
      })
      categoryId = category.id
      const page = await createFixturePage(payload, {
        data: {
          title: MARKER,
          slug: MARKER,
          layout: [{ blockType: 'spacer', size: 'md' }],
          _status: 'published',
        },
      })
      pageId = page.id as number
      for (const [name, offset] of [
        ['past', -DAY],
        ['future', DAY],
      ] as const) {
        await createFixturePost(payload, {
          data: {
            title: `${MARKER}-${name}`,
            slug: `${MARKER}-${name}`,
            content,
            _status: 'published',
            publishedAt: new Date(Date.now() + offset).toISOString(),
            categories: [categoryId],
            parent: pageId,
          },
        })
      }
    }, 120_000)

    afterAll(async () => {
      vi.useRealTimers()
      await cleanup()
    }, 60_000)

    it.each([
      ['by category', () => repo.getPostRollupByCategory(categoryId, 'newest')],
      ['by placement', () => repo.getPostRollupByPlacement(pageId, 'newest')],
      // Newest first, so a limit applied before the rule would return nothing.
      [
        'limited to one',
        () => repo.getPostRollupByPlacement(pageId, 'newest', 1),
      ],
    ])('hides the future-dated post until its date, %s', async (name, read) => {
      const slugs = async () => (await read()).map((row) => row.slug)
      expect(await slugs()).toEqual([`${MARKER}-past`])

      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * DAY })
      try {
        expect(await slugs()).toEqual(
          name === 'limited to one'
            ? [`${MARKER}-future`]
            : [`${MARKER}-future`, `${MARKER}-past`],
        )
      } finally {
        vi.useRealTimers()
      }
    })
  },
)
