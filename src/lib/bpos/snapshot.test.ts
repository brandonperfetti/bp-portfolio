import { beforeEach, describe, expect, it, vi } from 'vitest'

const { find, findGlobal, cacheTag } = vi.hoisted(() => ({
  find: vi.fn(),
  findGlobal: vi.fn(),
  cacheTag: vi.fn(),
}))

vi.mock('next/cache', () => ({ cacheTag, cacheLife: vi.fn() }))
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', () => ({
  getPayload: vi.fn(async () => ({ find, findGlobal })),
}))

import {
  getBposSnapshot,
  getSnapshotWithoutBodies,
  SNAPSHOT_CACHE_TAGS,
} from './snapshot'

const body = {
  root: { type: 'root', children: [{ type: 'text', text: 'Hi' }] },
}

// The depth-0 read keeps an upload's id; the depth-1 list read populates it.
const storedCaseStudy = {
  root: {
    type: 'root',
    children: [
      { type: 'text', text: 'Story' },
      { type: 'upload', value: 9 },
    ],
  },
}
const populatedCaseStudy = {
  root: {
    type: 'root',
    children: [
      { type: 'text', text: 'Story' },
      { type: 'upload', value: { id: 9, filename: 'internal.png' } },
    ],
  },
}

/**
 * The uncached per-request read: `access` and the two dates, nothing else.
 * The cached list read selects `access` too, but with the display fields.
 */
const isStateRead = (select?: Record<string, unknown>) =>
  Boolean(select) &&
  Object.keys(select ?? {})
    .sort()
    .join() === 'access,createdAt,publishedAt'

const post = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  slug: `post-${id}`,
  title: `Post ${id}`,
  publishedAt: '2026-11-01T00:00:00.000Z',
  access: { visibility: 'public' },
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  findGlobal.mockResolvedValue({ name: 'Brandon Perfetti' })
  find.mockImplementation(async ({ collection, select }) => {
    if (collection === 'posts' && select?.content) {
      return { docs: [{ content: body, access: { visibility: 'public' } }] }
    }
    if (collection === 'projects' && select?.caseStudy) {
      return { docs: [{ id: 21, caseStudy: storedCaseStudy }] }
    }
    if (collection === 'projects') {
      return { docs: [{ id: 21, title: 'P', caseStudy: populatedCaseStudy }] }
    }
    if (collection === 'posts') {
      return {
        docs: [
          post(1),
          post(2, { access: { visibility: 'gated' } }),
          post(3, { publishedAt: '2999-01-01T00:00:00.000Z' }),
          post(4, { slug: '' }),
        ],
      }
    }
    if (collection === 'certifications') {
      return {
        docs: [
          {
            id: 7,
            slug: 'aws',
            name: 'AWS',
            issuer: 'AWS',
            issuedDate: '2025-01-10T00:00:00.000Z',
            expiryDate: 0,
          },
          { id: 8, slug: '["bad"]', name: 'X', issuer: 'X', issuedDate: '' },
        ],
      }
    }
    return { docs: [] }
  })
})

describe('getBposSnapshot (#568)', () => {
  it('has exactly the top-level keys of v1, in order', async () => {
    const snapshot = await getBposSnapshot()
    expect(Object.keys(snapshot)).toEqual([
      'version',
      'generatedAt',
      'identity',
      'projects',
      'workHistory',
      'techStack',
      'uses',
      'posts',
      'certifications',
    ])
    expect(snapshot.version).toBe(1)
    expect(Number.isNaN(Date.parse(snapshot.generatedAt))).toBe(false)
  })

  it('projects the CMS identity and site description without changing the v1 fields', async () => {
    findGlobal.mockImplementation(async ({ slug }) =>
      slug === 'identity'
        ? { name: 'Brandon Perfetti', jobTitle: 'Senior Software Engineer' }
        : {
            defaultSeo: { description: 'The description from Site Settings.' },
          },
    )

    const { identity } = await getBposSnapshot()

    expect(identity).toMatchObject({
      name: 'Brandon Perfetti',
      jobTitle: 'Senior Software Engineer',
      summary: 'The description from Site Settings.',
    })
    expect(findGlobal).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'site-settings', overrideAccess: false }),
    )
  })

  it('reads every collection anonymously, unpaged, published only, in the agreed order', async () => {
    await getBposSnapshot()
    const reads = find.mock.calls.map(([args]) => args)
    for (const args of reads) {
      expect(args.overrideAccess).toBe(false)
      expect(args.pagination).toBe(false)
    }
    const sortOf = (collection: string) =>
      reads.find((r) => r.collection === collection && !r.select?.content)?.sort
    expect(sortOf('projects')).toBe('sortOrder')
    expect(sortOf('work-history')).toBe('sortOrder')
    expect(sortOf('tech-stack')).toBe('sortOrder')
    expect(sortOf('uses')).toBe('sortOrder')
    expect(sortOf('certifications')).toBe('sortOrder')
    expect(sortOf('posts')).toBe('-publishedAt')
    // Posts and, since #581, projects have drafts: each of their reads says
    // published, though access already limits an anonymous read to it.
    for (const args of reads.filter(
      (r) => r.collection === 'posts' || r.collection === 'projects',
    )) {
      expect(args.where._status).toEqual({ equals: 'published' })
    }
    expect(reads.filter((r) => r.collection === 'projects')).toHaveLength(2)
    expect(findGlobal).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'identity', overrideAccess: false }),
    )
  })

  it('reads current visibility and dates for every published post, unbounded', async () => {
    await getBposSnapshot()
    const visibilityRead = find.mock.calls
      .map(([args]) => args)
      .find((r) => r.collection === 'posts' && isStateRead(r.select))
    // A positive limit would silently drop posts past the cap.
    expect(visibilityRead).toEqual({
      collection: 'posts',
      depth: 0,
      limit: 0,
      overrideAccess: false,
      pagination: false,
      select: { access: true, publishedAt: true, createdAt: true },
      where: { _status: { equals: 'published' } },
    })
  })

  it('never lists a post body in the list read', async () => {
    await getBposSnapshot()
    const list = find.mock.calls
      .map(([args]) => args)
      .find((r) => r.collection === 'posts' && !r.select?.content)
    expect(list.select).not.toHaveProperty('content')
  })

  it('sends public bodies, nulls gated ones and skips scheduled or slugless posts', async () => {
    const { posts } = await getBposSnapshot()
    expect(posts.map((p) => [p.id, p.visibility, p.content])).toEqual([
      [1, 'public', body],
      [2, 'gated', null],
    ])
    const bodyReads = find.mock.calls.filter(
      ([args]) => args.collection === 'posts' && args.select?.content,
    )
    // Only the public post's body is read; the gated one is never asked for.
    expect(bodyReads.map(([args]) => args.where.id)).toEqual([{ equals: 1 }])
  })

  it('reads rich text at depth 0, so it reaches bpOS as stored', async () => {
    const { projects } = await getBposSnapshot()
    expect(projects[0]?.caseStudy).toEqual(storedCaseStudy)
    const richTextReads = find.mock.calls
      .map(([args]) => args)
      .filter((r) => r.select?.content || r.select?.caseStudy)
    expect(richTextReads.length).toBeGreaterThan(0)
    for (const args of richTextReads) expect(args.depth).toBe(0)
  })

  it('reads a body with its visibility, and drops it if the post turned gated', async () => {
    find.mockImplementation(async ({ collection, select }) => {
      if (collection === 'posts' && select?.content) {
        // The list said public; by the body read, the post is gated.
        return { docs: [{ content: body, access: { visibility: 'gated' } }] }
      }
      if (collection === 'posts') return { docs: [post(1)] }
      return { docs: [] }
    })
    const { posts } = await getBposSnapshot()
    expect(posts[0]?.content).toBeNull()
    const bodyRead = find.mock.calls
      .map(([args]) => args)
      .find((r) => r.select?.content)
    // Without `access` in the select, the field rule reads a missing
    // visibility as public and would return a gated body.
    expect(bodyRead.select).toEqual({ content: true, access: true })
  })

  it('withholds a warm cached body once the post is gated now', async () => {
    // The list and body entries still say public (the purge has not landed);
    // the uncached visibility read says gated.
    find.mockImplementation(async ({ collection, select }) => {
      if (collection !== 'posts') return { docs: [] }
      if (select?.content) {
        return { docs: [{ content: body, access: { visibility: 'public' } }] }
      }
      if (isStateRead(select)) {
        return { docs: [{ id: 1, access: { visibility: 'gated' } }] }
      }
      return { docs: [post(1)] }
    })
    const { posts } = await getBposSnapshot()
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ visibility: 'gated', content: null })
    expect(JSON.stringify(posts)).not.toContain('Hi')
  })

  it('leaves out a post unpublished since the list was cached', async () => {
    find.mockImplementation(async ({ collection, select }) => {
      if (collection !== 'posts') return { docs: [] }
      if (isStateRead(select)) {
        return { docs: [] }
      }
      return { docs: [post(1)] }
    })
    const { posts } = await getBposSnapshot()
    expect(posts).toEqual([])
  })

  it('filters scheduled posts by the clock at request time, outside the cache', async () => {
    vi.useFakeTimers()
    try {
      find.mockImplementation(async ({ collection }) =>
        collection === 'posts'
          ? { docs: [post(1, { publishedAt: '2026-12-05T00:00:00.000Z' })] }
          : { docs: [] },
      )
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'))
      // The cached part keeps the scheduled post; only the request filters it.
      const cached = await getSnapshotWithoutBodies()
      expect(cached.posts.map(({ post: p }) => p.id)).toEqual([1])
      expect((await getBposSnapshot()).posts).toEqual([])
      vi.setSystemTime(new Date('2026-12-06T00:00:00.000Z'))
      expect((await getBposSnapshot()).posts.map((p) => p.id)).toEqual([1])
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a post re-dated into the future, though the cached date says it is out', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'))
      find.mockImplementation(async ({ collection, select }) => {
        if (collection !== 'posts') return { docs: [] }
        if (isStateRead(select)) {
          // Moved from December 8 to December 10; the purge has not landed.
          return {
            docs: [
              {
                id: 1,
                access: { visibility: 'public' },
                publishedAt: '2026-12-10T00:00:00.000Z',
              },
            ],
          }
        }
        if (select?.content) {
          return { docs: [{ content: body, access: { visibility: 'public' } }] }
        }
        return { docs: [post(1, { publishedAt: '2026-12-08T00:00:00.000Z' })] }
      })
      const { posts } = await getBposSnapshot()
      expect(posts).toEqual([])
      expect(find.mock.calls.some(([args]) => args.select?.content)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to the current createdAt when a post has no publishedAt', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'))
      find.mockImplementation(async ({ collection, select }) => {
        if (collection !== 'posts') return { docs: [] }
        if (isStateRead(select)) {
          return {
            docs: [
              {
                id: 1,
                access: { visibility: 'gated' },
                publishedAt: null,
                createdAt: '2026-12-11T00:00:00.000Z',
              },
              {
                id: 2,
                access: { visibility: 'gated' },
                publishedAt: null,
                createdAt: '2026-12-01T00:00:00.000Z',
              },
            ],
          }
        }
        return {
          docs: [
            post(1, { publishedAt: null, access: { visibility: 'gated' } }),
            post(2, { publishedAt: null, access: { visibility: 'gated' } }),
          ],
        }
      })
      const { posts } = await getBposSnapshot()
      expect(posts.map((p) => p.id)).toEqual([2])
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies the certification contract at read time', async () => {
    const { certifications } = await getBposSnapshot()
    expect(certifications).toHaveLength(1)
    expect(certifications[0]).toMatchObject({ slug: 'aws', expiryDate: null })
  })

  it('caches under every projected collection’s tag, so a CMS change purges it', async () => {
    await getBposSnapshot()
    expect(cacheTag).toHaveBeenCalledWith(...SNAPSHOT_CACHE_TAGS)
    // Post bodies are cached per post, under posts and pages.
    expect(cacheTag).toHaveBeenCalledWith('posts', 'pages')
    expect([...SNAPSHOT_CACHE_TAGS].sort()).toEqual(
      [
        'certifications',
        'global_identity',
        'global_site-settings',
        'pages',
        'posts',
        'projects',
        'tech-stack',
        'uses',
        'work-history',
      ].sort(),
    )
  })
})
