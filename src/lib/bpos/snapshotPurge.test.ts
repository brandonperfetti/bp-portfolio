import { describe, expect, it, vi } from 'vitest'

import type { CollectionConfig, GlobalConfig } from 'payload'

/**
 * The other half of "a CMS change reaches the next snapshot" (#568): every
 * collection and global the snapshot projects, or reads a relation from,
 * has a purge hook **attached** for a tag the snapshot caches under.
 *
 * @remarks Each purge factory is replaced by one that marks the hook it
 * returns with its tag, and the test reads the hooks off the config itself.
 * A hook built but left out of `hooks.afterChange` fails here (the container
 * check in `docs/TESTING.md`). `revalidateCollection.test.ts` and
 * `revalidateGlobal.test.ts` prove the real hooks call
 * `revalidateTag(tag, { expire: 0 })`; the Posts collection's own
 * `revalidatePost` purges `posts` and is pinned in its own test.
 */

type Tagged = { purgeTag?: string }

vi.mock('@/hooks/revalidateCollection', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/hooks/revalidateCollection')>()
  const tagged = (tag: string) =>
    Object.assign(() => undefined, { purgeTag: tag })
  return {
    ...actual,
    revalidateCollectionTag: vi.fn(tagged),
    revalidateCollectionTagDelete: vi.fn(tagged),
  }
})
vi.mock('@/hooks/revalidateGlobal', () => ({
  revalidateGlobal: vi.fn((slug: string) =>
    Object.assign(() => undefined, { purgeTag: `global_${slug}` }),
  ),
}))
vi.mock('next/cache', () => ({
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}))
vi.mock('@payload-config', () => ({ default: {} }))

const attachedTags = (hooks: unknown[] | undefined) =>
  (hooks ?? []).flatMap((hook) => {
    const tag = (hook as Tagged).purgeTag
    return tag ? [tag] : []
  })

describe('snapshot purge wiring (#568)', () => {
  it.each([
    [
      'Certifications',
      async () => (await import('@/collections/Certifications')).Certifications,
    ],
    ['Projects', async () => (await import('@/collections/Projects')).Projects],
    [
      'TechStack',
      async () => (await import('@/collections/TechStack')).TechStack,
    ],
    ['Uses', async () => (await import('@/collections/Uses')).Uses],
    [
      'WorkHistory',
      async () => (await import('@/collections/WorkHistory')).WorkHistory,
    ],
    [
      'Media (images in every list)',
      async () => (await import('@/collections/Media')).Media,
    ],
    [
      'Tags (post tag titles)',
      async () => (await import('@/collections/Tags')).Tags,
    ],
  ] as [string, () => Promise<CollectionConfig>][])(
    '%s has a snapshot purge attached on change and on delete',
    async (_name, load) => {
      const { SNAPSHOT_CACHE_TAGS } = await import('@/lib/bpos/snapshot')
      const tags = new Set<string>(SNAPSHOT_CACHE_TAGS)
      const config = await load()
      const onChange = attachedTags(config.hooks?.afterChange)
      const onDelete = attachedTags(config.hooks?.afterDelete)
      expect(onChange.some((tag) => tags.has(tag))).toBe(true)
      expect(onDelete.some((tag) => tags.has(tag))).toBe(true)
    },
  )

  it.each([
    [
      'global_identity',
      async () => (await import('@/globals/Identity')).Identity,
    ],
    [
      'global_site-settings',
      async () => (await import('@/globals/SiteSettings')).SiteSettings,
    ],
  ] as [string, () => Promise<GlobalConfig>][])(
    '%s has the snapshot purge attached',
    async (tag, load) => {
      const { SNAPSHOT_CACHE_TAGS } = await import('@/lib/bpos/snapshot')
      const config = await load()
      expect(attachedTags(config.hooks?.afterChange)).toContain(tag)
      expect(SNAPSHOT_CACHE_TAGS).toContain(tag)
    },
  )
})
