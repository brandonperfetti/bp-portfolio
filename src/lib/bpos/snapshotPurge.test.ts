import { describe, expect, it, vi } from 'vitest'

/**
 * The other half of "a CMS change reaches the next snapshot" (#568): every
 * collection and global the snapshot projects, or populates a relation from,
 * registers a purge hook for a tag the snapshot caches under.
 * `revalidateCollection.test.ts` and `revalidateGlobal.test.ts` prove those
 * hooks call `revalidateTag(tag, { expire: 0 })`; this pins the wiring.
 */
const { purged } = vi.hoisted(() => ({ purged: [] as [string, string][] }))

vi.mock('@/hooks/revalidateCollection', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/hooks/revalidateCollection')>()
  const record =
    (kind: string) =>
    (tag: string, ...rest: unknown[]) => {
      purged.push([kind, tag])
      return kind === 'change'
        ? actual.revalidateCollectionTag(tag, ...(rest as []))
        : actual.revalidateCollectionTagDelete(tag, ...(rest as []))
    }
  return {
    ...actual,
    revalidateCollectionTag: vi.fn(record('change')),
    revalidateCollectionTagDelete: vi.fn(record('delete')),
  }
})

vi.mock('@/hooks/revalidateGlobal', () => ({
  revalidateGlobal: vi.fn((slug: string) => {
    purged.push(['global', `global_${slug}`])
    return () => undefined
  }),
}))

vi.mock('@/lib/bpos/snapshot', async () => {
  // The tag list only; importing the reader pulls in the Payload config.
  const { CMS_TAGS } = await import('@/lib/cms/cache')
  return {
    SNAPSHOT_CACHE_TAGS: [
      CMS_TAGS.identity,
      CMS_TAGS.projects,
      CMS_TAGS.workHistory,
      CMS_TAGS.tech,
      CMS_TAGS.uses,
      CMS_TAGS.articles,
      CMS_TAGS.certifications,
      CMS_TAGS.pages,
    ],
  }
})

describe('snapshot purge wiring (#568)', () => {
  it.each([
    ['Certifications', () => import('@/collections/Certifications')],
    ['Projects', () => import('@/collections/Projects')],
    ['TechStack', () => import('@/collections/TechStack')],
    ['Uses', () => import('@/collections/Uses')],
    ['WorkHistory', () => import('@/collections/WorkHistory')],
    ['Media (images in every list)', () => import('@/collections/Media')],
    ['Tags (post tag titles)', () => import('@/collections/Tags')],
  ])(
    '%s purges a snapshot tag on change and on delete',
    async (_name, load) => {
      const { SNAPSHOT_CACHE_TAGS } = await import('@/lib/bpos/snapshot')
      const tags = new Set<string>(SNAPSHOT_CACHE_TAGS)
      purged.length = 0
      vi.resetModules()
      await load()
      const change = purged.filter(([k, t]) => k === 'change' && tags.has(t))
      const remove = purged.filter(([k, t]) => k === 'delete' && tags.has(t))
      expect(change.length).toBeGreaterThan(0)
      expect(remove.length).toBeGreaterThan(0)
    },
  )

  it('the Identity global purges global_identity', async () => {
    purged.length = 0
    vi.resetModules()
    await import('@/globals/Identity')
    expect(purged).toContainEqual(['global', 'global_identity'])
  })
})
