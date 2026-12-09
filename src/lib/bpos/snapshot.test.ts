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

import { getBposSnapshot, SNAPSHOT_CACHE_TAGS } from './snapshot'

const body = {
  root: { type: 'root', children: [{ type: 'text', text: 'Hi' }] },
}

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
      return { docs: [{ content: body }] }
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
          { id: 8, slug: ['bad'], name: 'X', issuer: 'X', issuedDate: '' },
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
    for (const args of reads.filter((r) => r.collection === 'posts')) {
      expect(args.where._status).toEqual({ equals: 'published' })
    }
    expect(findGlobal).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'identity', overrideAccess: false }),
    )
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
