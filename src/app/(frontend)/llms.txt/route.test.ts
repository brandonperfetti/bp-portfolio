import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  connection: vi.fn(),
  getAllArticles: vi.fn(),
  getCmsSiteSettings: vi.fn(),
  getCmsProjectCaseStudies: vi.fn(),
  getSiteUrl: vi.fn(),
}))

vi.mock('next/server', () => ({
  connection: mocks.connection,
}))

vi.mock('@/lib/articles', () => ({
  getAllArticles: mocks.getAllArticles,
}))

vi.mock('@/lib/cms/siteSettingsRepo', () => ({
  getCmsSiteSettings: mocks.getCmsSiteSettings,
}))

vi.mock('@/lib/cms/projectsRepo', () => ({
  getCmsProjectCaseStudies: mocks.getCmsProjectCaseStudies,
}))

vi.mock('@/lib/site', () => ({
  getSiteUrl: mocks.getSiteUrl,
}))

import { GET } from './route'

describe('GET /llms.txt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getCmsProjectCaseStudies.mockResolvedValue([])
    mocks.getSiteUrl.mockReturnValue('https://example.com')
    mocks.getCmsSiteSettings.mockResolvedValue({
      siteName: 'Example Site',
      siteTitle: 'Example Site',
      siteDescription: 'A sample site for testing.',
      canonicalUrl: 'https://example.com',
      twitterCard: 'summary_large_image',
    })
  })

  it('returns plaintext with canonical links and public articles', async () => {
    mocks.getAllArticles.mockResolvedValue([
      {
        slug: 'visible-article',
        title: 'Visible Article',
        description: 'Public and indexable.',
        date: '2025-01-10',
        noindex: false,
      },
    ])

    const response = await GET()
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(mocks.connection).toHaveBeenCalledBefore(
      mocks.getCmsProjectCaseStudies,
    )
    expect(response.headers.get('cache-control')).toBe(
      's-maxage=3600, stale-while-revalidate=86400',
    )
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(body).toContain('# Example Site')
    expect(body).toContain('Sitemap: https://example.com/sitemap.xml')
    expect(body).toContain('Full Index: https://example.com/llms-full.txt')
    expect(body).toContain(
      '- [Visible Article](https://example.com/articles/visible-article) - Public and indexable.',
    )
  })

  it('keeps the newest articles by publish date when older ones were edited later (#492)', async () => {
    // 53 articles, oldest first. Every one but the three newest was edited
    // after the newest was published: the bulk edit that pushed new work out.
    const day = (n: number) =>
      new Date(Date.UTC(2025, 0, 1 + n)).toISOString().slice(0, 10)
    const articles = Array.from({ length: 53 }, (_, n) => ({
      slug: `article-${n}`,
      title: `Article ${n}`,
      description: 'Summary.',
      date: day(n),
      updatedAt: n < 50 ? '2025-06-01T00:00:00.000Z' : undefined,
      noindex: false,
    }))
    mocks.getAllArticles.mockResolvedValue(articles)

    const body = await (await GET()).text()
    const listed = [...body.matchAll(/\/articles\/article-(\d+)\)/g)].map(
      (match) => Number(match[1]),
    )

    expect(listed).toEqual(Array.from({ length: 50 }, (_, i) => 52 - i))
  })

  it('says the article list is capped and where the rest is (#492)', async () => {
    mocks.getAllArticles.mockResolvedValue([])

    const body = await (await GET()).text()

    expect(body).toContain(
      'This list is capped at the 50 most recently published articles. For more, see https://example.com/llms-full.txt.',
    )
  })

  it('serves the article index without caching it when case studies cannot be read', async () => {
    mocks.getAllArticles.mockResolvedValue([
      {
        slug: 'public-article',
        title: 'Public Article',
        description: 'Should remain.',
        date: '2025-01-10',
        noindex: false,
      },
    ])
    mocks.getCmsProjectCaseStudies.mockRejectedValueOnce(
      new Error('query failed'),
    )
    const logged = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    try {
      const response = await GET()
      const body = await response.text()

      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(mocks.connection).toHaveBeenCalledOnce()
      expect(body).toContain('https://example.com/articles/public-article')
      expect(body).not.toContain('## Project Case Studies')
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })

  it('excludes noindex and future-dated articles', async () => {
    mocks.getAllArticles.mockResolvedValue([
      {
        slug: 'public-article',
        title: 'Public Article',
        description: 'Should remain.',
        date: '2025-01-10',
        noindex: false,
      },
      {
        slug: 'noindex-article',
        title: 'Noindex Article',
        description: 'Should be hidden.',
        date: '2025-01-11',
        noindex: true,
      },
      {
        slug: 'future-article',
        title: 'Future Article',
        description: 'Should be hidden.',
        date: '2999-01-01',
        noindex: false,
      },
    ])

    const response = await GET()
    const body = await response.text()

    expect(body).toContain('Public Article')
    expect(body).not.toContain('Noindex Article')
    expect(body).not.toContain('Future Article')
  })

  it('uses settings.canonicalUrl as the output base when it differs from getSiteUrl', async () => {
    mocks.getSiteUrl.mockReturnValue('https://app.example.com')
    mocks.getCmsSiteSettings.mockResolvedValue({
      siteName: 'Example Site',
      siteTitle: 'Example Site',
      siteDescription: 'A sample site for testing.',
      canonicalUrl: 'https://canonical.example.com',
      twitterCard: 'summary_large_image',
    })
    mocks.getAllArticles.mockResolvedValue([
      {
        slug: 'canonical-article',
        title: 'Canonical Article',
        description: 'Canonical base test.',
        date: '2025-01-10',
        noindex: false,
      },
    ])

    const response = await GET()
    const body = await response.text()

    expect(body).toContain('Base: https://canonical.example.com')
    expect(body).toContain('Sitemap: https://canonical.example.com/sitemap.xml')
    expect(body).toContain(
      '- [Canonical Article](https://canonical.example.com/articles/canonical-article) - Canonical base test.',
    )
    expect(body).not.toContain(
      'https://app.example.com/articles/canonical-article',
    )
  })

  it('lists project case studies, and leaves the section off when none exist (#582)', async () => {
    mocks.getAllArticles.mockResolvedValue([])
    mocks.getCmsProjectCaseStudies.mockResolvedValue([
      {
        slug: 'corvus',
        title: 'Corvus',
        description: 'The assistant.',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ])

    const body = await (await GET()).text()
    const lines = body.split('\n')

    expect(lines).toContain('## Project Case Studies')
    expect(lines).toContain(
      '- [Corvus](https://example.com/projects/corvus) - The assistant.',
    )

    mocks.getCmsProjectCaseStudies.mockResolvedValue([])
    const empty = await (await GET()).text()
    expect(empty).not.toContain('## Project Case Studies')
  })
})
