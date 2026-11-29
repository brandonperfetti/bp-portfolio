import { describe, expect, it } from 'vitest'

import { normalizePath, toCmsPageContent } from '@/lib/cms/pageContent'
import type { Page } from '@/payload-types'

const doc = (over: Record<string, unknown> = {}) =>
  ({
    id: 7,
    title: 'Brytecore',
    slug: 'brytecore',
    path: 'work/brytecore',
    updatedAt: '2026-11-28T00:00:00.000Z',
    ...over,
  }) as unknown as Page

describe('toCmsPageContent', () => {
  it('projects the document the dedicated routes and the catch-all describe', () => {
    expect(
      toCmsPageContent(
        doc({
          subtitle: 'Sub',
          meta: { title: 'SEO', description: 'Desc', image: { url: '/m.png' } },
          ogImageMode: 'bespoke',
          disableSharing: true,
          shareTargetsAdd: ['x'],
          shareTargetsRemove: ['email'],
        }),
        'work/brytecore',
      ),
    ).toEqual({
      pageId: '7',
      routeKey: '/work/brytecore',
      slug: 'brytecore',
      path: 'work/brytecore',
      title: 'Brytecore',
      subtitle: 'Sub',
      seoTitle: 'SEO',
      seoDescription: 'Desc',
      heroImage: undefined,
      ogImage: '/m.png',
      ogImageMode: 'bespoke',
      updatedAt: '2026-11-28T00:00:00.000Z',
      disableSharing: true,
      shareTargetsAdd: ['x'],
      shareTargetsRemove: ['email'],
    })
  })

  it('falls back to the meta description, and reads blanks as absent', () => {
    const content = toCmsPageContent(
      doc({ subtitle: '', meta: { title: '', description: 'Desc' } }),
      '/work/brytecore',
    )
    expect(content.subtitle).toBe('Desc')
    expect(content.seoTitle).toBeUndefined()
  })

  it.each([
    ['/', 'home'],
    ['/about', 'about'],
  ])('names a slugless document at %s by its stored path', (path, slug) => {
    expect(toCmsPageContent(doc({ slug: null }), path).slug).toBe(slug)
  })
})

describe('normalizePath', () => {
  it.each([
    ['', '/'],
    ['/', '/'],
    ['now', '/now'],
    ['/work/', '/work'],
  ])('%j → %s', (input, expected) => {
    expect(normalizePath(input)).toBe(expected)
  })
})
