import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `/projects/<slug>` (#582): a published project's case study, a 404 for any
 * other slug, and a rename's old URL redirecting before the 404.
 */
const getCmsProjectBySlug = vi.fn()
const getCmsProjectCaseStudies = vi.fn()
vi.mock('@/lib/cms/projectsRepo', () => ({
  getCmsProjectBySlug: (slug: string) => getCmsProjectBySlug(slug),
  getCmsProjectCaseStudies: () => getCmsProjectCaseStudies(),
}))
vi.mock('@/components/cms/ArticleBody', () => ({
  ArticleBody: ({ blocks }: { blocks: unknown[] }) => (
    <div data-testid="case-study-body" data-count={blocks.length} />
  ),
}))
vi.mock('@/components/ArticleLayout', () => ({
  ArticleLayout: ({
    article,
    children,
  }: {
    article: { title: string; image?: string; imageAlt?: string }
    children: React.ReactNode
  }) => (
    <article
      data-image={article.image ?? ''}
      data-image-alt={article.imageAlt ?? ''}
    >
      <h1>{article.title}</h1>
      {children}
    </article>
  ),
}))
const settings = {
  canonicalUrl: 'https://example.com',
  siteName: 'Site',
  generatedOgEnabled: true,
  openGraphImage: undefined,
}
vi.mock('@/lib/cms/siteSettingsRepo', () => ({
  getCmsSiteSettings: vi.fn(async () => settings),
}))
vi.mock('@/lib/site', () => ({
  DEFAULT_SOCIAL_IMAGE: '/og.png',
  getSiteUrl: () => 'https://example.com',
}))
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

import ProjectCaseStudyPage, {
  generateMetadata,
  generateStaticParams,
  instant,
} from '@/app/(frontend)/projects/[slug]/page'

const caseStudy = {
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [{ type: 'text', text: 'How Corvus was built.' }],
      },
    ],
  },
}

const project = (over: Record<string, unknown> = {}) => ({
  slug: 'corvus',
  title: 'Corvus',
  description: 'The site’s assistant.',
  caseStudy,
  link: { href: 'https://corvus.example', label: 'corvus.example' },
  repository: 'https://github.com/brandonperfetti/corvus',
  techLabels: ['TypeScript', 'pgvector'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
})

const params = (slug: string) => ({ params: Promise.resolve({ slug }) })

const renderPage = async (slug: string) =>
  render(await ProjectCaseStudyPage(params(slug)))

beforeEach(() => {
  getCmsProjectBySlug.mockReset()
  getCmsProjectCaseStudies.mockReset()
  getRedirectForPath.mockReset()
})

describe('ProjectCaseStudyPage', () => {
  it('blocks instant navigation, as the article route does', () => {
    expect(instant).toBe(false)
  })

  it('renders a published project’s case study', async () => {
    getCmsProjectBySlug.mockResolvedValue(project())

    await renderPage('corvus')

    expect(getCmsProjectBySlug).toHaveBeenCalledWith('corvus')
    expect(screen.getByRole('heading', { name: 'Corvus' })).toBeInTheDocument()
    expect(screen.getByText('The site’s assistant.')).toBeInTheDocument()
    expect(screen.getByTestId('case-study-body')).toHaveAttribute(
      'data-count',
      '1',
    )
    expect(
      screen.getByRole('link', { name: 'corvus.example' }),
    ).toHaveAttribute('href', 'https://corvus.example')
    expect(
      screen.getByRole('link', { name: 'brandonperfetti/corvus' }),
    ).toHaveAttribute('href', 'https://github.com/brandonperfetti/corvus')
    const stack = screen.getByRole('list', { name: 'Technology stack' })
    expect(within(stack).getByText('pgvector')).toBeInTheDocument()
  })

  it('passes the cover and its alt text to the layout', async () => {
    getCmsProjectBySlug.mockResolvedValue(
      project({
        coverImage: { url: 'https://cdn.example/c.png', alt: 'A raven' },
      }),
    )

    const { container } = await renderPage('corvus')

    const article = container.querySelector('article')
    expect(article).toHaveAttribute('data-image', 'https://cdn.example/c.png')
    expect(article).toHaveAttribute('data-image-alt', 'A raven')
  })

  it('emits CreativeWork and breadcrumb JSON-LD with the canonical URL', async () => {
    getCmsProjectBySlug.mockResolvedValue(project())

    const { container } = await renderPage('corvus')

    const schemas = [
      ...container.querySelectorAll('script[type="application/ld+json"]'),
    ].map((node) => JSON.parse(node.textContent ?? '{}'))
    const work = schemas.find((schema) => schema['@type'] === 'CreativeWork')
    expect(work).toMatchObject({
      name: 'Corvus',
      url: 'https://example.com/projects/corvus',
      sameAs: [
        'https://corvus.example',
        'https://github.com/brandonperfetti/corvus',
      ],
    })
    const crumbs = schemas.find(
      (schema) => schema['@type'] === 'BreadcrumbList',
    )
    expect(crumbs.itemListElement[2]).toMatchObject({
      name: 'Corvus',
      item: 'https://example.com/projects/corvus',
    })
  })

  it.each(['/demo', 'https://'])(
    'keeps a CMS link out of sameAs when it is not an absolute HTTP URL (%s)',
    async (href) => {
      getCmsProjectBySlug.mockResolvedValue(
        project({ link: { href, label: 'Demo' } }),
      )

      const { container } = await renderPage('corvus')

      const work = JSON.parse(
        container.querySelector('script[type="application/ld+json"]')
          ?.textContent ?? '{}',
      )
      expect(work.sameAs).toEqual(['https://github.com/brandonperfetti/corvus'])
      expect(screen.getByRole('link', { name: 'Demo' })).toHaveAttribute(
        'href',
        href,
      )
    },
  )

  it('404s for a draft, a project with no case study, or an unknown slug', async () => {
    // The repo returns null for all three: it reads anonymously and drops a
    // project whose case study holds no visible text.
    getCmsProjectBySlug.mockResolvedValue(null)
    getRedirectForPath.mockResolvedValue(null)

    await expect(renderPage('nope')).rejects.toThrow('notFound')
    expect(getRedirectForPath).toHaveBeenCalledWith('/projects/nope')
  })

  it('follows a permanent rename redirect before the 404', async () => {
    getCmsProjectBySlug.mockResolvedValue(null)
    getRedirectForPath.mockResolvedValue({
      destination: '/projects/corvus-ai',
      permanent: true,
    })

    await expect(renderPage('corvus')).rejects.toThrow(
      'permanentRedirect:/projects/corvus-ai',
    )
  })

  it('follows a temporary redirect with a temporary status', async () => {
    getCmsProjectBySlug.mockResolvedValue(null)
    getRedirectForPath.mockResolvedValue({
      destination: '/projects/elsewhere',
      permanent: false,
    })

    await expect(renderPage('corvus')).rejects.toThrow(
      'redirect:/projects/elsewhere',
    )
  })
})

describe('generateStaticParams', () => {
  it('prerenders every project with a case study', async () => {
    getCmsProjectCaseStudies.mockResolvedValue([
      { slug: 'corvus', title: 'Corvus', description: '' },
      { slug: 'build', title: 'Build', description: '' },
    ])

    await expect(generateStaticParams()).resolves.toEqual([
      { slug: 'corvus' },
      { slug: 'build' },
    ])
  })

  it('returns the sentinel on an empty CMS, so the build does not fail', async () => {
    getCmsProjectCaseStudies.mockResolvedValue([])

    const result = await generateStaticParams()
    expect(result).toHaveLength(1)
    expect(result[0].slug).toBeTruthy()
  })
})

describe('generateMetadata', () => {
  it('sets the canonical URL and the generated share card without a cover', async () => {
    getCmsProjectBySlug.mockResolvedValue(project())

    const metadata = await generateMetadata(params('corvus'))

    expect(metadata.title).toBe('Corvus')
    expect(metadata.description).toBe('The site’s assistant.')
    expect(metadata.alternates?.canonical).toBe(
      'https://example.com/projects/corvus',
    )
    expect(metadata.openGraph?.images).toEqual([
      { url: 'https://example.com/api/og/project/corvus' },
    ])
  })

  it('shares the cover when the project has one', async () => {
    getCmsProjectBySlug.mockResolvedValue(
      project({
        coverImage: { url: 'https://cdn.example/c.png', alt: 'A raven' },
      }),
    )

    const metadata = await generateMetadata(params('corvus'))

    expect(metadata.openGraph?.images).toEqual([
      { url: 'https://cdn.example/c.png' },
    ])
  })

  it('marks an unknown project noindex', async () => {
    getCmsProjectBySlug.mockResolvedValue(null)

    const metadata = await generateMetadata(params('nope'))

    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
