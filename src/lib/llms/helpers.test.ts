import { describe, expect, it } from 'vitest'

import {
  getPublicSortedArticles,
  getRecentlyPublishedArticles,
} from '@/lib/llms/helpers'

const articles = [
  { slug: 'old-edited', date: '2025-01-01', updatedAt: '2025-06-01' },
  { slug: 'newest', date: '2025-05-01', updatedAt: undefined },
  { slug: 'middle', date: '2025-03-01', updatedAt: '2025-03-02' },
  { slug: 'hidden', date: '2025-07-01', noindex: true },
  { slug: 'future', date: '2999-01-01' },
]
const slugs = (list: Array<{ slug: string }>) => list.map(({ slug }) => slug)

describe('llms article selection', () => {
  it('lists the short index by publish date, public articles only', () => {
    expect(slugs(getRecentlyPublishedArticles(articles, 2))).toEqual([
      'newest',
      'middle',
    ])
  })

  it('keeps the full index ordered by last change', () => {
    expect(slugs(getPublicSortedArticles(articles, 2))).toEqual([
      'old-edited',
      'newest',
    ])
  })

  it('sorts an unreadable publish date last instead of throwing', () => {
    expect(
      slugs(
        getRecentlyPublishedArticles(
          [{ slug: 'undated', date: 'n/a' }, ...articles],
          10,
        ),
      ),
    ).toEqual(['newest', 'middle', 'old-edited', 'undated'])
  })
})
