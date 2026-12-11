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

describe('GET /llms-full.txt', () => {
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

  it('returns expanded corpus entries and references primary llms index', async () => {
    mocks.getAllArticles.mockResolvedValue([
      {
        slug: 'public-article',
        title: 'Public Article',
        description: 'Expanded listing entry.',
        date: '2025-01-10',
        updatedAt: '2025-01-12T00:00:00.000Z',
        topics: ['Web Development'],
        keywords: ['Next.js'],
        tech: ['TypeScript'],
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
    expect(body).toContain('Primary index: https://example.com/llms.txt')
    expect(body).toContain('## Public Article')
    expect(body).toContain('URL: https://example.com/articles/public-article')
    expect(body).toContain('Topics: Web Development')
    expect(body).toContain('Keywords: Next.js')
    expect(body).toContain('Tech: TypeScript')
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

  it('excludes noindex and future-dated articles from full corpus', async () => {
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

  it('prefers canonicalUrl from settings when getSiteUrl differs', async () => {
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
        slug: 'public-article',
        title: 'Public Article',
        description: 'Expanded listing entry.',
        date: '2025-01-10',
        noindex: false,
      },
    ])

    const response = await GET()
    const body = await response.text()

    expect(body).toContain('Base: https://canonical.example.com')
    expect(body).toContain(
      'Primary index: https://canonical.example.com/llms.txt',
    )
    expect(body).toContain(
      'URL: https://canonical.example.com/articles/public-article',
    )
    expect(body).not.toContain(
      'https://app.example.com/articles/public-article',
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
    expect(lines).toContain('### Corvus')
    expect(lines).toContain('- URL: https://example.com/projects/corvus')

    mocks.getCmsProjectCaseStudies.mockResolvedValue([])
    const empty = await (await GET()).text()
    expect(empty).not.toContain('## Project Case Studies')
  })
})
