import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `ArticleView` is the render both article URLs share (#153): `/articles/[slug]`
 * for an unplaced article and the `[...segments]` catch-all for a placed one.
 * These cases pin the one thing that differs between them — the
 * `BreadcrumbList` trail and the canonical — so a placed article can never be
 * described to a crawler as living in the archive it left.
 */

vi.mock('@/components/cms/ArticleBody', () => ({
  ArticleBody: () => <div data-testid="article-body" />,
}))
vi.mock('@/components/cms/SyncErrorState', () => ({
  SyncErrorState: () => null,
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
vi.mock('@/lib/auth/getViewer', () => ({
  getViewer: vi.fn(async () => ({ isAuthenticated: false, userId: null })),
}))
const getRelatedArticleSummaries = vi.fn(async () => [] as unknown[])
vi.mock('@/lib/cms/articlesRepo', () => ({
  resolveArticleShareTargetIds: () => [],
  getRelatedArticleSummaries: () => getRelatedArticleSummaries(),
}))
vi.mock('@/lib/cms/pageMetadata', () => ({
  resolveArticleSocialImage: () => undefined,
}))
const getAncestorPages = vi.fn(async (_path: string) => [
  { path: 'work', title: 'Work' },
])
vi.mock('@/lib/cms/pagesRepo', () => ({
  getAncestorPages: (path: string) => getAncestorPages(path),
}))
vi.mock('@/lib/site', () => ({ getSiteUrl: () => 'https://example.com' }))

import {
  ArticleView,
  articleAncestors,
  articleRelatedArticles,
  buildArticleMetadata,
} from './ArticleView'

const settings = {
  canonicalUrl: 'https://example.com',
  siteName: 'Site',
  copyPageEnabled: false,
  copyPageLabel: 'Copy',
  shareTargets: [],
  generatedOgEnabled: false,
  openGraphImage: undefined,
} as never

const article = (over: Record<string, unknown> = {}) =>
  ({
    slug: 'northwind',
    title: 'Northwind',
    description: 'desc',
    date: '2025-01-01',
    author: 'Brandon',
    bodyBlocks: [{}],
    gated: false,
    ...over,
  }) as never

const breadcrumbOf = (container: HTMLElement) => {
  const json = Array.from(
    container.querySelectorAll('script[type="application/ld+json"]'),
  )
    .map((node) => node.innerHTML)
    .find((text) => text.includes('BreadcrumbList'))
  return JSON.parse(json as string) as {
    itemListElement: Array<{ position: number; name: string; item: string }>
  }
}

beforeEach(() => {
  getAncestorPages.mockClear()
})

describe('ArticleView · BreadcrumbList (#153)', () => {
  it('emits Home → Articles → title for an unplaced article', () => {
    const { container } = render(
      ArticleView({ article: article(), settings, ancestors: [] }),
    )
    const crumbs = breadcrumbOf(container).itemListElement
    expect(crumbs.map((c) => c.name)).toEqual(['Home', 'Articles', 'Northwind'])
    expect(crumbs[1].item).toBe('https://example.com/articles')
    expect(crumbs[2].item).toBe('https://example.com/articles/northwind')
  })

  it('emits the real ancestor chain for a placed article', () => {
    const { container } = render(
      ArticleView({
        article: article({ path: 'work/northwind' }),
        settings,
        ancestors: [{ path: 'work', title: 'Work' }],
      }),
    )
    const crumbs = breadcrumbOf(container).itemListElement
    expect(crumbs.map((c) => c.name)).toEqual(['Home', 'Work', 'Northwind'])
    expect(crumbs[1].item).toBe('https://example.com/work')
    // The placed path, exactly once — never both URLs.
    expect(crumbs[2].item).toBe('https://example.com/work/northwind')
    expect(JSON.stringify(crumbs)).not.toContain('/articles/northwind')
  })

  it('emits a deeper chain when the article sits two levels down', () => {
    const { container } = render(
      ArticleView({
        article: article({ path: 'work/northwind/launch', slug: 'launch' }),
        settings,
        ancestors: [
          { path: 'work', title: 'Work' },
          { path: 'work/northwind', title: 'Northwind' },
        ],
      }),
    )
    const crumbs = breadcrumbOf(container).itemListElement
    expect(crumbs.map((c) => c.position)).toEqual([1, 2, 3, 4])
    expect(crumbs[3].item).toBe('https://example.com/work/northwind/launch')
  })
})

describe('articleAncestors', () => {
  it('reads the ancestor chain only for a placed article', async () => {
    await expect(articleAncestors(article())).resolves.toEqual([])
    expect(getAncestorPages).not.toHaveBeenCalled()

    await expect(
      articleAncestors(article({ path: 'work/northwind' })),
    ).resolves.toEqual([{ path: 'work', title: 'Work' }])
    expect(getAncestorPages).toHaveBeenCalledWith('work/northwind')
  })
})

describe('buildArticleMetadata', () => {
  it('canonicalises a placed article at its placed path', () => {
    const meta = buildArticleMetadata(
      article({ path: 'work/northwind' }),
      settings,
    )
    expect(meta.alternates?.canonical).toBe(
      'https://example.com/work/northwind',
    )
    expect(meta.openGraph?.url).toBe('https://example.com/work/northwind')
  })

  it("describes a placed article in its own words on both social cards (#491's control)", () => {
    const meta = buildArticleMetadata(
      article({ path: 'work/northwind' }),
      settings,
    )
    expect(meta.openGraph).toMatchObject({
      type: 'article',
      title: 'Northwind',
      description: 'desc',
      url: 'https://example.com/work/northwind',
    })
    expect(meta.twitter).toMatchObject({
      title: 'Northwind',
      description: 'desc',
    })
  })

  it('canonicalises an unplaced article at /articles/<slug>', () => {
    const meta = buildArticleMetadata(article(), settings)
    expect(meta.alternates?.canonical).toBe(
      'https://example.com/articles/northwind',
    )
  })
})

describe('ArticleView · related articles (#219)', () => {
  beforeEach(() => {
    getRelatedArticleSummaries.mockReset()
    getRelatedArticleSummaries.mockResolvedValue([])
  })

  it('reduces each related summary to the card fields, nothing more', async () => {
    getRelatedArticleSummaries.mockResolvedValue([
      {
        slug: 'next-read',
        path: 'work/next-read',
        title: 'Next read',
        date: '2025-02-01',
        description: 'desc',
        author: 'Brandon',
        topics: ['Engineering'],
        sourceType: 'local',
      },
    ])

    await expect(
      articleRelatedArticles(article({ relatedPostIds: [4] })),
    ).resolves.toEqual([
      {
        slug: 'next-read',
        path: 'work/next-read',
        title: 'Next read',
        date: '2025-02-01',
        description: 'desc',
      },
    ])
  })

  it('does not read when the field is empty', async () => {
    await expect(articleRelatedArticles(article())).resolves.toEqual([])
    await expect(
      articleRelatedArticles(article({ relatedPostIds: [] })),
    ).resolves.toEqual([])
    expect(getRelatedArticleSummaries).not.toHaveBeenCalled()
  })

  it('renders the section after the article body', () => {
    const { container } = render(
      <ArticleView
        article={article()}
        settings={settings}
        relatedArticles={[
          {
            slug: 'next-read',
            title: 'Next read',
            date: '2025-02-01',
            description: 'desc',
          },
        ]}
      />,
    )
    const body = container.querySelector('[data-testid="article-body"]')
    const section = container.querySelector('[data-related-articles]')
    expect(body).not.toBeNull()
    expect(section).not.toBeNull()
    expect(
      body!.compareDocumentPosition(section!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(section!.querySelector('a')?.getAttribute('href')).toBe(
      '/articles/next-read',
    )
  })

  it('renders no section when there are no related articles', () => {
    const { container } = render(
      <ArticleView article={article()} settings={settings} />,
    )
    expect(container.querySelector('[data-related-articles]')).toBeNull()
    expect(container.textContent).not.toContain('Related articles')
  })
})
