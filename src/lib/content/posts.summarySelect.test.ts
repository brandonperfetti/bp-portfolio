import { describe, expect, it, vi } from 'vitest'

// #219 renders `relatedPosts`, and the issue's own acceptance says the list
// allowlist must not grow to do it: that allowlist sizes the whole-corpus
// `posts` cache entry (#76 Phase 0). This pins the exact key set, so widening
// it is a deliberate edit to this test rather than a side effect.
vi.mock('payload', () => ({ getPayload: vi.fn() }))
vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn() }))
vi.mock('next/headers', () => ({
  draftMode: async () => ({ isEnabled: false }),
}))

import { PUBLISHED_POST_SUMMARY_SELECT } from '@/lib/content/posts'

describe('PUBLISHED_POST_SUMMARY_SELECT (#76 Phase 0, #219)', () => {
  it('is exactly the list-card fields, with no body, layout or relations', () => {
    expect(Object.keys(PUBLISHED_POST_SUMMARY_SELECT).sort()).toEqual(
      [
        'authors',
        'categories',
        'createdAt',
        'excerpt',
        'heroImage',
        'meta',
        'ogImageMode',
        'path',
        'populatedAuthors',
        'publishedAt',
        'slug',
        'tags',
        'title',
        'updatedAt',
      ].sort(),
    )
    expect(PUBLISHED_POST_SUMMARY_SELECT).not.toHaveProperty('relatedPosts')
    expect(PUBLISHED_POST_SUMMARY_SELECT).not.toHaveProperty('content')
    expect(PUBLISHED_POST_SUMMARY_SELECT).not.toHaveProperty('layout')
  })
})
