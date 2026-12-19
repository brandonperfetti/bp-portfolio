import { render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// #76 B2 signed-out shell: ArticlePage prerenders from a signed-out article
// (getArticleBySlug with { isAuthenticated: false }) — no page-level getViewer —
// so the shell + published body (or the gated teaser) are cacheable. The real
// GatedArticleBody runs; ArticleBody/SyncErrorState are probes.
const getArticleBySlug = vi.fn()
const getViewer = vi.fn()
vi.mock('@/lib/articles', () => ({
  getAllArticles: vi.fn(async () => []),
  getArticleBySlug: (...args: unknown[]) => getArticleBySlug(...args),
}))
// #153: a placed article's breadcrumb trail walks its ancestor pages.
const getAncestorPages = vi.fn(async (_path: string) => [
  { path: 'work', title: 'Work' },
])
vi.mock('@/lib/cms/pagesRepo', () => ({
  getAncestorPages: (path: string) => getAncestorPages(path),
}))
vi.mock('@/lib/auth/getViewer', () => ({ getViewer: () => getViewer() }))
vi.mock('@/components/cms/ArticleBody', () => ({
  ArticleBody: ({ blocks }: { blocks: unknown[] }) => (
    <div data-testid="article-body" data-count={blocks.length} />
  ),
}))
vi.mock('@/components/cms/SyncErrorState', () => ({
  SyncErrorState: () => <div data-testid="sync-error" />,
}))
vi.mock('@/components/ArticleLayout', () => ({
  ArticleLayout: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))
// The repo's next/link stub (see `PostRollup/Component.test.tsx`): outside a
// Next router the real Link appends a trailing slash. The e2e spec reads the
// real component's href from a production build instead.
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))
// #219: the related section renders the archive's cards, whose GSAP wrappers
// need matchMedia (absent in jsdom); render their children directly.
vi.mock('@/components/motion/ScrollReveal', () => ({
  ScrollReveal: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}))
vi.mock('@/components/motion/HoverMotionCard', () => ({
  HoverMotionCard: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))
vi.mock('@/components/cms/ArticleMeta', () => ({ ArticleMeta: () => null }))
vi.mock('@/components/cms/CmsPostBlocks', () => ({ CmsPostBlocks: () => null }))
vi.mock('@/components/cms/CopyPageButton', () => ({
  CopyPageButton: () => null,
}))
vi.mock('@/components/cms/ShareButton', () => ({ ShareButton: () => null }))
// #219: the related-articles read. A spy, so a test can say which picks the
// repo let through and what the route asked it for.
const getRelatedArticleSummaries = vi.fn(
  async (_ids: number[], _viewer: { isAuthenticated: boolean }) =>
    [] as unknown[],
)
vi.mock('@/lib/cms/articlesRepo', () => ({
  resolveArticleShareTargetIds: () => [],
  getRelatedArticleSummaries: (
    ids: number[],
    viewer: { isAuthenticated: boolean },
  ) => getRelatedArticleSummaries(ids, viewer),
}))
vi.mock('@/lib/cms/pageMetadata', () => ({
  resolveArticleSocialImage: () => undefined,
}))
vi.mock('@/lib/cms/siteSettingsRepo', () => ({
  getCmsSiteSettings: vi.fn(async () => ({
    canonicalUrl: 'https://example.com',
    siteName: 'Site',
    copyPageEnabled: false,
    copyPageLabel: 'Copy',
    shareTargets: [],
    generatedOgEnabled: false,
    openGraphImage: undefined,
  })),
}))
vi.mock('@/lib/site', () => ({ getSiteUrl: () => 'https://example.com' }))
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

import ArticlePage, { instant } from '@/app/(frontend)/articles/[slug]/page'

const article = (over: Record<string, unknown> = {}) => ({
  slug: 'a-post',
  title: 'A Post',
  description: 'desc',
  date: '2025-01-01',
  author: 'Brandon',
  bodyBlocks: [],
  gated: false,
  ...over,
})

const renderPage = async () =>
  render(await ArticlePage({ params: Promise.resolve({ slug: 'a-post' }) }))

beforeEach(() => {
  getArticleBySlug.mockReset()
  getViewer.mockReset()
})

describe('ArticlePage signed-out shell (#76 B2)', () => {
  it('fetches the signed-out article and renders the published body — no page-level getViewer', async () => {
    getArticleBySlug.mockResolvedValue(
      article({ gated: false, bodyBlocks: [{}, {}] }),
    )
    await renderPage()
    // The shell read is signed-out (cacheable → prerenderable), not auth-scoped.
    expect(getArticleBySlug).toHaveBeenCalledWith('a-post', {
      isAuthenticated: false,
    })
    expect(getViewer).not.toHaveBeenCalled()
    expect(screen.getByTestId('article-body')).toHaveAttribute(
      'data-count',
      '2',
    )
  })

  it('renders the members teaser for a gated article (the Suspense fallback shell)', async () => {
    getArticleBySlug.mockResolvedValue(article({ gated: true, bodyBlocks: [] }))
    getViewer.mockResolvedValue({ isAuthenticated: false, userId: null })
    await renderPage()
    expect(screen.getByText('This article is for members.')).toBeInTheDocument()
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
describe('articles/[slug] redirect permanence (#130)', () => {
  beforeEach(() => {
    getRedirectForPath.mockReset()
  })

  const renderMissing = async () => {
    getArticleBySlug.mockResolvedValue(null)
    return ArticlePage({ params: Promise.resolve({ slug: 'gone' }) })
  }

  it('serves a permanent row through permanentRedirect (308)', async () => {
    getRedirectForPath.mockResolvedValue({
      destination: '/moved-here',
      permanent: true,
    })

    await expect(renderMissing()).rejects.toThrow(
      'permanentRedirect:/moved-here',
    )
    expect(getRedirectForPath).toHaveBeenCalledWith('/articles/gone')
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
})

/**
 * Placed-article redirect (#153).
 *
 * `/articles/<slug>` is this route's only possible URL. When the article's own
 * `publicPathFor` disagrees — because an editor placed it under a section page —
 * the route must 308 to the placed path rather than serve a second copy of the
 * article at the archive URL.
 */
describe('ArticlePage · placed articles (#153)', () => {
  beforeEach(() => {
    getArticleBySlug.mockReset()
    getViewer.mockReset()
    getAncestorPages.mockClear()
  })

  it('permanently redirects a placed article to its placed path', async () => {
    getArticleBySlug.mockResolvedValue(
      article({ slug: 'a-post', path: 'work/a-post' }),
    )
    await expect(renderPage()).rejects.toThrow('permanentRedirect:/work/a-post')
  })

  it('does not redirect an unplaced article — every existing URL is untouched', async () => {
    getArticleBySlug.mockResolvedValue(article({ slug: 'a-post' }))
    await expect(renderPage()).resolves.toBeDefined()
  })

  it('emits the archive breadcrumb trail for an unplaced article', async () => {
    getArticleBySlug.mockResolvedValue(
      article({ slug: 'a-post', bodyBlocks: [{}] }),
    )
    const { container } = await renderPage()
    const scripts = Array.from(
      container.querySelectorAll('script[type="application/ld+json"]'),
    ).map((node) => node.innerHTML)
    const breadcrumb = scripts.find((json) => json.includes('BreadcrumbList'))
    expect(breadcrumb).toContain('"Articles"')
    expect(breadcrumb).toContain('https://example.com/articles')
    // An unplaced article never pays for an ancestor read.
    expect(getAncestorPages).not.toHaveBeenCalled()
  })
})

describe('articles/[slug] render mode (#172)', () => {
  it('is [block]: an unlisted slug may block, so 404/redirect keep real statuses', () => {
    expect(instant).toBe(false)
  })
})

describe('ArticlePage · related articles (#219)', () => {
  const related = (over: Record<string, unknown> = {}) => ({
    slug: 'next-read',
    title: 'The next read',
    description: 'Where to go after this one.',
    date: '2025-02-01',
    ...over,
  })

  /** The page as server HTML: what a crawler that runs no JavaScript gets. */
  const serverHtml = async () =>
    renderToStaticMarkup(
      await ArticlePage({ params: Promise.resolve({ slug: 'a-post' }) }),
    )

  beforeEach(() => {
    getRelatedArticleSummaries.mockReset()
    getRelatedArticleSummaries.mockResolvedValue([])
  })

  it('puts each related article in the server HTML as a real anchor', async () => {
    getArticleBySlug.mockResolvedValue(article({ relatedPostIds: [4, 2] }))
    getRelatedArticleSummaries.mockResolvedValue([
      related(),
      related({ slug: 'second-read', title: 'A second read' }),
    ])

    const html = await serverHtml()

    expect(html).toContain('Related articles')
    expect(html).toContain('href="/articles/next-read"')
    expect(html).toContain('href="/articles/second-read"')
    expect(html.indexOf('next-read')).toBeLessThan(html.indexOf('second-read'))
  })

  it('links a placed related article at its placed path, not the 308', async () => {
    getArticleBySlug.mockResolvedValue(article({ relatedPostIds: [4] }))
    getRelatedArticleSummaries.mockResolvedValue([
      related({ slug: 'northwind', path: 'work/northwind' }),
    ])

    const html = await serverHtml()

    expect(html).toContain('href="/work/northwind"')
    expect(html).not.toContain('href="/articles/northwind"')
  })

  it('asks for the picks as the signed-out viewer the shell is built for', async () => {
    getArticleBySlug.mockResolvedValue(article({ relatedPostIds: [4, 2] }))

    await serverHtml()

    expect(getRelatedArticleSummaries).toHaveBeenCalledWith([4, 2], {
      isAuthenticated: false,
    })
    expect(getViewer).not.toHaveBeenCalled()
  })

  it('renders nothing, and reads nothing, when no related post is picked', async () => {
    getArticleBySlug.mockResolvedValue(article())

    const html = await serverHtml()

    expect(html).not.toContain('Related articles')
    expect(html).not.toContain('data-related-articles')
    expect(getRelatedArticleSummaries).not.toHaveBeenCalled()
  })

  it('renders no heading and no empty list when every pick is filtered out', async () => {
    // The repo dropped them all: unpublished, scheduled or gated.
    getArticleBySlug.mockResolvedValue(article({ relatedPostIds: [4, 2] }))
    getRelatedArticleSummaries.mockResolvedValue([])

    const html = await serverHtml()

    expect(html).not.toContain('Related articles')
    expect(html).not.toContain('data-related-articles')
  })
})
