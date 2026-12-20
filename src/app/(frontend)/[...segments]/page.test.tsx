import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ROUTE_RHYTHM_PROFILES } from '@/heros/routeRhythm'
import type { Page } from '@/payload-types'

/**
 * The `[...segments]` catch-all's rhythm behaviour (#42): a page whose hero opts
 * into the `homeParity` rhythm reproduces live Home's flush-hero spacing, and —
 * the invariant this suite exists to guard — every other page renders exactly
 * the DOM it did before the field existed. Under #148 it also pins that the
 * route resolves on the request PATH, not on a single slug.
 */

const getPageByPathDraftAware = vi.fn()
const reservedPagePaths = new Set<string>()

const getAncestorPages = vi.fn<
  (path: string) => Promise<Array<{ path: string; title: string }>>
>(async () => [])

vi.mock('@/lib/cms/pagesRepo', () => ({
  getAncestorPages: (path: string) => getAncestorPages(path),
  getPageByPathDraftAware: (path: string) => getPageByPathDraftAware(path),
  getPublishedPagePaths: vi.fn(async () => []),
  isReservedPagePath: (segments: string[]) =>
    segments.length === 1 && reservedPagePaths.has(segments[0]),
  pathSegments: (path: string) => path.split('/').filter(Boolean),
}))

// #153: the catch-all also resolves PLACED articles by path. Mocked here so
// the page-path suite stays a page-path suite; the placed-article branch has
// its own describe block at the bottom of this file.
const getArticleByPath = vi.fn(async (_path: string) => null as unknown)
vi.mock('@/lib/articles', () => ({
  getArticleByPath: (path: string) => getArticleByPath(path),
}))
vi.mock('@/lib/content/posts', () => ({
  getPublishedPostPaths: vi.fn(async () => []),
}))
const buildArticleMetadata = vi.fn((_article: unknown, _settings: unknown) => ({
  title: 'article',
}))
// #219: what the route resolved for the related section, reported back.
const articleRelatedArticles = vi.fn(
  async (_article: unknown) => [] as unknown[],
)
vi.mock('@/app/(frontend)/articles/[slug]/ArticleView', () => ({
  ArticleView: ({
    article,
    relatedArticles = [],
  }: {
    article: { title: string; path?: string }
    relatedArticles?: Array<{ slug: string }>
  }) => (
    <div
      data-testid="article-view"
      data-title={article.title}
      data-path={article.path}
      data-related={relatedArticles.map((item) => item.slug).join(',')}
    />
  ),
  articleAncestors: vi.fn(async () => []),
  articleRelatedArticles: (article: unknown) => articleRelatedArticles(article),
  buildArticleMetadata: (article: unknown, settings: unknown) =>
    buildArticleMetadata(article, settings),
}))

// The hero and blocks each own their pixels elsewhere; here they are probes
// that report where the route placed them.
vi.mock('@/heros/RenderHero', () => ({
  RenderHero: ({ page }: { page: Page }) => (
    <div data-testid="render-hero" data-title={page.title} />
  ),
}))
vi.mock('@/blocks/RenderBlocks', () => ({
  RenderBlocks: () => <div data-testid="render-blocks" />,
}))

const getCmsSiteSettings = vi.fn(async () => ({}) as Record<string, unknown>)
// Reached by generateMetadata (exercised by the #176 block at the bottom) —
// mocked so importing the route can't pull the whole Payload config into jsdom.
// The empty settings object means the canonical falls back to `getSiteUrl()`.
vi.mock('@/lib/cms/siteSettingsRepo', () => ({
  getCmsSiteSettings: () => getCmsSiteSettings(),
}))
vi.mock('@/lib/site', () => ({
  DEFAULT_SOCIAL_IMAGE: 'https://example.com/default-social.png',
  getSiteUrl: () => 'https://example.com',
}))
// #130: the not-found branch chooses between the two redirect APIs, so both
// have to be observable. They are stubbed as throwing sentinels because that
// is what they really do — each one terminates the render.
const getRedirectForPath = vi.fn()
vi.mock('@/lib/cms/redirectsRepo', () => ({
  getRedirectForPath: (path: string) => getRedirectForPath(path),
}))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound')
  },
  permanentRedirect: (destination: string) => {
    throw new Error(`permanentRedirect:${destination}`)
  },
  redirect: (destination: string) => {
    throw new Error(`redirect:${destination}`)
  },
}))

import CmsPage, {
  generateMetadata,
  instant,
} from '@/app/(frontend)/[...segments]/page'

const page = (hero: Partial<NonNullable<Page['hero']>> = {}) =>
  ({
    id: 1,
    title: 'Consulting',
    subtitle: 'How I can help',
    slug: 'consulting',
    hero: { type: 'shader', presentation: 'fullBleed', ...hero },
    layout: [],
  }) as unknown as Page

const renderRoute = async (doc: Page, segments?: string[]) => {
  getPageByPathDraftAware.mockResolvedValue(doc)
  return render(
    await CmsPage({
      params: Promise.resolve({ segments: segments ?? [doc.slug!] }),
    }),
  )
}

/** The route's outer container — the element that owns the stacking context. */
const outerContainer = (container: HTMLElement) =>
  container.querySelector('.isolate') as HTMLElement

describe('[...segments] route rhythm — default (standard) is byte-identical', () => {
  it('wraps hero and blocks in the historical isolate container', async () => {
    const { container } = await renderRoute(page())
    const outer = outerContainer(container)

    // Exactly the classes the route has always rendered (the profile is pinned
    // to these literals in routeRhythm.test.ts).
    expect(ROUTE_RHYTHM_PROFILES.standard.containerClass).toBe(
      'isolate mt-16 sm:mt-32',
    )
    expect(outer).toHaveClass('isolate', 'mt-16', 'sm:mt-32')
    expect(screen.getByTestId('render-hero')).toBeInTheDocument()
    expect(screen.getByTestId('render-blocks')).toBeInTheDocument()
  })

  it('renders the hero bare and the blocks under mt-8 — no extra wrappers', async () => {
    await renderRoute(page())

    // No home-parity padding wrapper around the hero.
    expect(screen.getByTestId('render-hero').closest('.pt-9')).toBeNull()
    // The blocks sit under the historical mt-8 div.
    const blocksWrapper = screen.getByTestId('render-blocks').parentElement
    expect(blocksWrapper).toHaveAttribute('class', 'mt-8')
  })

  it('takes the default branch for an unknown stored rhythm', async () => {
    const { container } = await renderRoute(
      page({ rhythm: 'flush' } as unknown as Partial<
        NonNullable<Page['hero']>
      >),
    )

    expect(outerContainer(container)).toHaveClass('mt-16', 'sm:mt-32')
    expect(screen.getByTestId('render-hero').closest('.pt-9')).toBeNull()
  })
})

describe('[...segments] route rhythm — home parity', () => {
  it('drops the container top margin and keeps the isolation', async () => {
    const { container } = await renderRoute(page({ rhythm: 'homeParity' }))
    const outer = outerContainer(container)

    expect(outer).toHaveClass('isolate')
    expect(outer.className).not.toContain('mt-16')
    expect(outer.className).not.toContain('mt-32')
  })

  it('pads the hero with the homepage’s pt-9 pb-16 sm:pb-20', async () => {
    await renderRoute(page({ rhythm: 'homeParity' }))

    const heroWrapper = screen.getByTestId('render-hero').parentElement
    expect(heroWrapper).toHaveAttribute('class', 'pt-9 pb-16 sm:pb-20')
    expect(heroWrapper?.className).toBe(
      ROUTE_RHYTHM_PROFILES.homeParity.heroWrapperClass,
    )
  })

  it('still wraps both hero and blocks inside the one isolate container', async () => {
    const { container } = await renderRoute(page({ rhythm: 'homeParity' }))
    const outer = outerContainer(container)

    expect(outer.querySelector('[data-testid="render-hero"]')).not.toBeNull()
    expect(outer.querySelector('[data-testid="render-blocks"]')).not.toBeNull()
  })
})

/**
 * Redirect permanence on the not-found branch (#130).
 *
 * Until #130 the collection had no permanence field and this branch called
 * `permanentRedirect` unconditionally, so a temporary move was served as a 308
 * and cached in browsers and search indexes effectively forever. The reader now
 * answers `permanent`, and these pin that the route acts on the answer instead
 * of ignoring it — including that a row with no stored type still gets the old
 * behaviour.
 */
describe('[...segments] redirect permanence (#130)', () => {
  beforeEach(() => {
    getRedirectForPath.mockReset()
  })

  const renderMissing = async (segments: string[] = ['gone']) => {
    getPageByPathDraftAware.mockResolvedValue(null)
    return CmsPage({ params: Promise.resolve({ segments }) })
  }

  it('serves a permanent row through permanentRedirect (308)', async () => {
    getRedirectForPath.mockResolvedValue({
      destination: '/moved-here',
      permanent: true,
    })

    await expect(renderMissing()).rejects.toThrow(
      'permanentRedirect:/moved-here',
    )
    expect(getRedirectForPath).toHaveBeenCalledWith('/gone')
  })

  it('serves a temporary row through redirect (307)', async () => {
    getRedirectForPath.mockResolvedValue({
      destination: '/promo',
      permanent: false,
    })

    await expect(renderMissing()).rejects.toThrow('redirect:/promo')
  })

  it('404s when no row matches', async () => {
    getRedirectForPath.mockResolvedValue(null)

    await expect(renderMissing()).rejects.toThrow('notFound')
  })

  it('keys the redirect lookup on the full nested REQUEST path', async () => {
    // The row `createPathRedirect` writes is keyed by the document's public
    // path, which for a placed page is the whole thing — a lookup on the last
    // segment alone would never find it.
    getRedirectForPath.mockResolvedValue(null)

    await expect(renderMissing(['work', 'old-name'])).rejects.toThrow(
      'notFound',
    )
    expect(getRedirectForPath).toHaveBeenCalledWith('/work/old-name')
  })
})

/**
 * Nested resolution and the reserved-first-segment rule (#148).
 */
describe('[...segments] hierarchy resolution', () => {
  beforeEach(() => {
    getPageByPathDraftAware.mockReset()
    getAncestorPages.mockReset()
    getAncestorPages.mockResolvedValue([])
    reservedPagePaths.clear()
  })

  it('resolves a nested page by its full stored path', async () => {
    await renderRoute(
      { ...page(), slug: 'northwind', path: 'work/northwind' } as Page,
      ['work', 'northwind'],
    )

    expect(getPageByPathDraftAware).toHaveBeenCalledWith('work/northwind')
    expect(screen.getByTestId('render-hero')).toBeInTheDocument()
  })

  it('404s a one-segment reserved path — /tech stays the dedicated route', async () => {
    reservedPagePaths.add('tech')

    await expect(
      CmsPage({ params: Promise.resolve({ segments: ['tech'] }) }),
    ).rejects.toThrow('notFound')
    expect(getPageByPathDraftAware).not.toHaveBeenCalled()
  })

  it('emits a BreadcrumbList reflecting the real ancestor chain', async () => {
    getAncestorPages.mockResolvedValue([{ path: 'work', title: 'Work' }])

    const { container } = await renderRoute(
      {
        ...page(),
        title: 'Northwind',
        slug: 'northwind',
        path: 'work/northwind',
      } as Page,
      ['work', 'northwind'],
    )

    const jsonLd = container.querySelector(
      'script[type="application/ld+json"]',
    )?.innerHTML
    expect(jsonLd).toBeTruthy()
    const schema = JSON.parse(jsonLd as string)
    expect(schema['@type']).toBe('BreadcrumbList')
    expect(
      schema.itemListElement.map((entry: { name: string; item: string }) => [
        entry.name,
        entry.item,
      ]),
    ).toEqual([
      ['Home', 'https://example.com'],
      ['Work', 'https://example.com/work'],
      ['Northwind', 'https://example.com/work/northwind'],
    ])
    expect(getAncestorPages).toHaveBeenCalledWith('work/northwind')
  })

  it('emits Home → itself for a top-level page', async () => {
    getAncestorPages.mockResolvedValue([])

    const { container } = await renderRoute(
      {
        ...page(),
        title: 'Consulting',
        slug: 'consulting',
        path: 'consulting',
      } as Page,
      ['consulting'],
    )

    const schema = JSON.parse(
      container.querySelector('script[type="application/ld+json"]')
        ?.innerHTML as string,
    )
    expect(schema.itemListElement).toHaveLength(2)
  })

  it('resolves /tech/ai even though tech is reserved (Brandon, D1)', async () => {
    reservedPagePaths.add('tech')

    await renderRoute({ ...page(), slug: 'ai', path: 'tech/ai' } as Page, [
      'tech',
      'ai',
    ])

    expect(getPageByPathDraftAware).toHaveBeenCalledWith('tech/ai')
    expect(screen.getByTestId('render-hero')).toBeInTheDocument()
  })
})

/**
 * Placed-article resolution (#153).
 *
 * The catch-all consults Posts by path when no page matches, so a placed
 * article renders at `/work/northwind` — its real URL — rather than falling
 * through to the redirect lookup and 404ing. Pages are asked first; the save-
 * time cross-collection guard is what makes that tie-break safe.
 */
describe('CmsPage · placed articles (#153)', () => {
  beforeEach(() => {
    getPageByPathDraftAware.mockReset()
    getArticleByPath.mockReset()
    getRedirectForPath.mockReset()
    getRedirectForPath.mockResolvedValue(null)
    reservedPagePaths.clear()
  })

  it('renders a placed article when no page serves the path', async () => {
    getPageByPathDraftAware.mockResolvedValue(null)
    getArticleByPath.mockResolvedValue({
      slug: 'northwind',
      path: 'work/northwind',
      title: 'Northwind',
    })

    render(
      await CmsPage({
        params: Promise.resolve({ segments: ['work', 'northwind'] }),
      }),
    )

    expect(getArticleByPath).toHaveBeenCalledWith('work/northwind')
    const view = screen.getByTestId('article-view')
    expect(view).toHaveAttribute('data-title', 'Northwind')
    expect(view).toHaveAttribute('data-path', 'work/northwind')
  })

  it('hands a placed article its related articles, as the archive route does (#219)', async () => {
    getPageByPathDraftAware.mockResolvedValue(null)
    const placed = {
      slug: 'northwind',
      path: 'work/northwind',
      title: 'Northwind',
      relatedPostIds: [4],
    }
    getArticleByPath.mockResolvedValue(placed)
    articleRelatedArticles.mockResolvedValueOnce([{ slug: 'next-read' }])

    render(
      await CmsPage({
        params: Promise.resolve({ segments: ['work', 'northwind'] }),
      }),
    )

    expect(articleRelatedArticles).toHaveBeenCalledWith(placed)
    expect(screen.getByTestId('article-view')).toHaveAttribute(
      'data-related',
      'next-read',
    )
  })

  it('never consults posts when a page serves the path — pages win the tie', async () => {
    await renderRoute({ ...page(), slug: 'work', path: 'work' } as Page, [
      'work',
    ])
    expect(getArticleByPath).not.toHaveBeenCalled()
  })

  it('falls through to the #120 redirect lookup when neither serves the path', async () => {
    getPageByPathDraftAware.mockResolvedValue(null)
    getArticleByPath.mockResolvedValue(null)
    getRedirectForPath.mockResolvedValue({
      destination: '/work',
      permanent: true,
    })

    await expect(
      CmsPage({ params: Promise.resolve({ segments: ['work', 'gone'] }) }),
    ).rejects.toThrow('permanentRedirect:/work')
  })

  it('404s when neither a page, a placed article, nor a redirect answers', async () => {
    getPageByPathDraftAware.mockResolvedValue(null)
    getArticleByPath.mockResolvedValue(null)
    getRedirectForPath.mockResolvedValue(null)

    await expect(
      CmsPage({ params: Promise.resolve({ segments: ['work', 'gone'] }) }),
    ).rejects.toThrow('notFound')
  })
})

/**
 * The catch-all's `<title>` under the root layout's `%s - <siteName>` template
 * (#176). This route composed its own metadata instead of calling
 * `buildPageMetadata`, so the ticket's first pass fixed the dedicated routes
 * and left every CMS-composed page — the #137 `/work/<slug>` set included —
 * still shipping the site name twice. It calls that builder since #491.
 */
describe('[...segments] generateMetadata — title vs the layout template (#176)', () => {
  beforeEach(() => {
    getPageByPathDraftAware.mockReset()
    getArticleByPath.mockReset()
    getArticleByPath.mockResolvedValue(null)
    reservedPagePaths.clear()
  })

  /** A published `/work/northwind` doc, optionally carrying an SEO title. */
  const workPage = (meta?: { title?: string }) =>
    ({
      id: 1,
      title: 'Northwind',
      subtitle: 'Senior Frontend Engineer',
      slug: 'northwind',
      path: 'work/northwind',
      ...(meta ? { meta } : {}),
    }) as unknown as Page

  it('marks an authored meta.title absolute, so the site name is not appended', async () => {
    getPageByPathDraftAware.mockResolvedValue(
      workPage({
        title: 'Northwind — Senior Frontend Engineer | Brandon Perfetti',
      }),
    )

    const meta = await generateMetadata({
      params: Promise.resolve({ segments: ['work', 'northwind'] }),
    })

    expect(meta.title).toEqual({
      absolute: 'Northwind — Senior Frontend Engineer | Brandon Perfetti',
    })
  })

  it("leaves the document's own title a plain string, so the template still suffixes it", async () => {
    getPageByPathDraftAware.mockResolvedValue(workPage())

    const meta = await generateMetadata({
      params: Promise.resolve({ segments: ['work', 'northwind'] }),
    })

    expect(meta.title).toBe('Northwind')
  })

  it('treats an empty meta.title as absent and falls back to the plain string', async () => {
    getPageByPathDraftAware.mockResolvedValue(workPage({ title: '' }))

    const meta = await generateMetadata({
      params: Promise.resolve({ segments: ['work', 'northwind'] }),
    })

    expect(meta.title).toBe('Northwind')
  })

  it('leaves the description and canonical untouched', async () => {
    getPageByPathDraftAware.mockResolvedValue(
      workPage({ title: 'Northwind — Brandon Perfetti' }),
    )

    const meta = await generateMetadata({
      params: Promise.resolve({ segments: ['work', 'northwind'] }),
    })

    expect(meta.description).toBe('Senior Frontend Engineer')
    expect(meta.alternates?.canonical).toBe(
      'https://example.com/work/northwind',
    )
  })

  it('leaves the placed-article branch alone — it already emits its own title', async () => {
    getPageByPathDraftAware.mockResolvedValue(null)
    getArticleByPath.mockResolvedValue({
      slug: 'northwind',
      path: 'work/northwind',
      title: 'Northwind',
    })

    const meta = await generateMetadata({
      params: Promise.resolve({ segments: ['work', 'northwind'] }),
    })

    expect(meta).toEqual({ title: 'article' })
  })
})

/**
 * A CMS-composed page shares as ITSELF (#491). The route used to return no Open
 * Graph or Twitter fields, so every page it served inherited the root layout's
 * and previewed as the homepage: its title, description and URL.
 */
describe('[...segments] generateMetadata — social preview (#491)', () => {
  beforeEach(() => {
    getPageByPathDraftAware.mockReset()
    getArticleByPath.mockReset()
    getArticleByPath.mockResolvedValue(null)
    buildArticleMetadata.mockClear()
    getCmsSiteSettings.mockResolvedValue({
      canonicalUrl: 'https://example.com',
      siteName: 'Brandon Perfetti',
      generatedOgEnabled: false,
    })
  })

  afterEach(() => {
    getCmsSiteSettings.mockResolvedValue({})
  })

  const metaFor = (doc: Record<string, unknown>) => {
    getPageByPathDraftAware.mockResolvedValue(doc as unknown as Page)
    return generateMetadata({
      params: Promise.resolve({ segments: String(doc.path).split('/') }),
    })
  }

  it.each([
    ['top-level', 'now', 'https://example.com/now'],
    ['nested', 'work/northwind', 'https://example.com/work/northwind'],
  ])('describes a %s page, not the homepage', async (_kind, path, url) => {
    const meta = await metaFor({
      id: 1,
      title: 'Page',
      slug: path.split('/').pop(),
      path,
      meta: { title: 'Authored title', description: 'Authored description.' },
    })

    expect(meta.alternates?.canonical).toBe(url)
    expect(meta.openGraph).toMatchObject({
      url,
      title: 'Authored title',
      description: 'Authored description.',
    })
    expect(meta.twitter).toMatchObject({
      title: 'Authored title',
      description: 'Authored description.',
    })
  })

  it('shares the bare document title when no SEO title is authored: no site-name template', async () => {
    const meta = await metaFor({
      id: 1,
      title: 'Now',
      subtitle: 'What I am doing now.',
      slug: 'now',
      path: 'now',
    })

    expect(meta.title).toBe('Now')
    expect(meta.openGraph).toMatchObject({
      title: 'Now',
      description: 'What I am doing now.',
    })
    expect(meta.twitter).toMatchObject({
      title: 'Now',
      description: 'What I am doing now.',
    })
  })

  it('leaves a page with no description without one, rather than inventing it', async () => {
    const meta = await metaFor({
      id: 1,
      title: 'Now',
      slug: 'now',
      path: 'now',
    })

    expect(meta.description).toBeUndefined()
    expect(meta.openGraph?.description).toBeUndefined()
    expect(meta.twitter?.description).toBeUndefined()
  })

  it('normalises a trailing slash on the configured origin, so og:url equals the canonical', async () => {
    getCmsSiteSettings.mockResolvedValue({
      canonicalUrl: 'https://example.com/',
      generatedOgEnabled: true,
    })
    const meta = await metaFor({
      id: 1,
      title: 'Now',
      slug: 'now',
      path: 'now',
    })

    expect(meta.alternates?.canonical).toBe('https://example.com/now')
    expect(meta.openGraph?.url).toBe('https://example.com/now')
  })

  it('takes the social image from the same rules as the dedicated routes', async () => {
    getCmsSiteSettings.mockResolvedValue({
      canonicalUrl: 'https://example.com',
      openGraphImage: 'https://example.com/site.png',
      generatedOgEnabled: true,
    })
    const generated = await metaFor({
      id: 1,
      title: 'Northwind',
      slug: 'northwind',
      path: 'work/northwind',
    })
    const authored = await metaFor({
      id: 1,
      title: 'Northwind',
      slug: 'northwind',
      path: 'work/northwind',
      meta: { image: { url: '/media/own.png' } },
    })

    expect(generated.openGraph?.images).toEqual([
      { url: 'https://example.com/api/og/page/work/northwind' },
    ])
    expect(generated.twitter?.images).toEqual([
      'https://example.com/api/og/page/work/northwind',
    ])
    expect(authored.twitter?.images).toEqual([
      'https://example.com/media/own.png',
    ])
  })

  it('hands a placed article to the article builder and returns its metadata whole', async () => {
    const article = {
      slug: 'northwind',
      path: 'work/northwind',
      title: 'Northwind',
    }
    const built = {
      title: 'article',
      openGraph: { type: 'article', title: 'Northwind' },
    }
    getPageByPathDraftAware.mockResolvedValue(null)
    getArticleByPath.mockResolvedValue(article)
    buildArticleMetadata.mockReturnValueOnce(built)

    const meta = await generateMetadata({
      params: Promise.resolve({ segments: ['work', 'northwind'] }),
    })

    expect(buildArticleMetadata).toHaveBeenCalledWith(
      article,
      expect.objectContaining({ siteName: 'Brandon Perfetti' }),
    )
    expect(meta).toEqual(built)
  })

  it('emits nothing for a path neither a page nor an article serves', async () => {
    getPageByPathDraftAware.mockResolvedValue(null)

    expect(
      await generateMetadata({
        params: Promise.resolve({ segments: ['nope'] }),
      }),
    ).toEqual({})
  })
})

describe('[...segments] render mode (#172)', () => {
  it('is [block]: a path outside the prerender set may block, so 404/redirect keep real statuses', () => {
    // [stream] would move `await params` under `<Suspense>` and commit a 200
    // before `notFound()` / `permanentRedirect()` could run (see the export's
    // TSDoc). `instant = false` is what keeps the dev log quiet instead.
    expect(instant).toBe(false)
  })
})
