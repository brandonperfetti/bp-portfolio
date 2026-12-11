import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getCmsProjectBySlug,
  getCmsProjectCaseStudies,
  getCmsProjects,
  hasCaseStudy,
} from '@/lib/cms/projectsRepo'

const { find } = vi.hoisted(() => ({ find: vi.fn() }))

vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn() }))
vi.mock('payload', () => ({ getPayload: vi.fn(async () => ({ find })) }))

describe('getCmsProjects', () => {
  it('preserves technology order and skips unresolved or duplicate labels', async () => {
    find.mockResolvedValueOnce({
      docs: [
        {
          id: 1,
          title: 'Recipe Search',
          tech: [
            { id: 3, name: 'PostgreSQL' },
            4,
            { id: 5, name: 'pgvector' },
            { id: 6, name: 'PostgreSQL' },
          ],
        },
        { id: 2, title: 'Recipe Journal' },
      ],
    })

    const projects = await getCmsProjects()

    expect(projects?.map((project) => project.techLabels)).toEqual([
      ['PostgreSQL', 'pgvector'],
      [],
    ])
  })
})

/** A Lexical document holding `text`, trimmed to what the rule reads. */
const lexical = (text: string): never =>
  ({
    root: {
      type: 'root',
      children: [{ type: 'paragraph', children: [{ type: 'text', text }] }],
    },
  }) as never

describe('hasCaseStudy (#582)', () => {
  it('needs a slug and visible text', () => {
    expect(hasCaseStudy({ slug: 'a', caseStudy: lexical('Body.') })).toBe(true)
    expect(hasCaseStudy({ slug: 'a', caseStudy: null })).toBe(false)
    expect(hasCaseStudy({ slug: '', caseStudy: lexical('Body.') })).toBe(false)
    expect(
      hasCaseStudy({ slug: null as never, caseStudy: lexical('Body.') }),
    ).toBe(false)
  })

  it('treats a body of only invisible characters as no case study, as bpOS does', () => {
    expect(hasCaseStudy({ slug: 'a', caseStudy: lexical('\u200b \t') })).toBe(
      false,
    )
  })
})

describe('getCmsProjects case-study links (#582)', () => {
  beforeEach(() => find.mockReset())

  it('gives a project with a case study its /projects/<slug> page', async () => {
    find.mockResolvedValueOnce({
      docs: [
        { id: 1, slug: 'corvus', title: 'Corvus', caseStudy: lexical('B.') },
        { id: 2, slug: 'filmpire', title: 'Filmpire', caseStudy: null },
      ],
    })

    const projects = await getCmsProjects()

    expect(projects?.[0].href).toBe('/projects/corvus')
    expect(projects?.[1]).not.toHaveProperty('href')
  })
})

describe('getCmsProjectBySlug (#582)', () => {
  beforeEach(() => find.mockReset())

  it('reads one published project anonymously, by slug', async () => {
    find.mockResolvedValueOnce({ docs: [] })

    await getCmsProjectBySlug('corvus')

    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'projects',
        overrideAccess: false,
        where: {
          and: [
            { slug: { equals: 'corvus' } },
            { _status: { equals: 'published' } },
          ],
        },
      }),
    )
  })

  it('maps the case study, cover, links and stack', async () => {
    find.mockResolvedValueOnce({
      docs: [
        {
          id: 1,
          slug: 'corvus',
          title: 'Corvus',
          description: 'The assistant.',
          caseStudy: lexical('Body.'),
          coverImage: {
            url: 'https://cdn.example/c.png',
            alt: 'A raven',
            width: 1600,
            height: 900,
          },
          link: 'https://corvus.example/x',
          repository: 'https://github.com/o/r',
          tech: [{ id: 3, name: 'TypeScript' }],
          year: 2026,
          createdAt: 'c',
          updatedAt: 'u',
        },
      ],
    })

    await expect(getCmsProjectBySlug('corvus')).resolves.toEqual({
      slug: 'corvus',
      title: 'Corvus',
      description: 'The assistant.',
      caseStudy: lexical('Body.'),
      coverImage: {
        url: 'https://cdn.example/c.png',
        alt: 'A raven',
        width: 1600,
        height: 900,
      },
      logo: undefined,
      link: { href: 'https://corvus.example/x', label: 'corvus.example' },
      repository: 'https://github.com/o/r',
      techLabels: ['TypeScript'],
      year: 2026,
      createdAt: 'c',
      updatedAt: 'u',
    })
  })

  it('labels a relative link with the link itself instead of throwing', async () => {
    find.mockResolvedValueOnce({
      docs: [
        {
          id: 1,
          slug: 'corvus',
          title: 'Corvus',
          caseStudy: lexical('Body.'),
          link: '/demo',
        },
      ],
    })

    await expect(getCmsProjectBySlug('corvus')).resolves.toMatchObject({
      link: { href: '/demo', label: '/demo' },
    })
  })

  it('returns null for a project without a case study', async () => {
    find.mockResolvedValueOnce({
      docs: [{ id: 1, slug: 'filmpire', title: 'Filmpire', caseStudy: null }],
    })

    await expect(getCmsProjectBySlug('filmpire')).resolves.toBeNull()
  })

  it('returns null for an unknown slug, and for none, without a read', async () => {
    find.mockResolvedValueOnce({ docs: [] })
    await expect(getCmsProjectBySlug('nope')).resolves.toBeNull()

    find.mockClear()
    await expect(getCmsProjectBySlug('')).resolves.toBeNull()
    expect(find).not.toHaveBeenCalled()
  })
})

describe('getCmsProjectCaseStudies (#582)', () => {
  beforeEach(() => find.mockReset())

  it('lists only published projects with a case study', async () => {
    find.mockResolvedValueOnce({
      docs: [
        { slug: 'corvus', title: 'Corvus', caseStudy: lexical('B.') },
        { slug: 'filmpire', title: 'Filmpire', caseStudy: null },
      ],
    })

    await expect(getCmsProjectCaseStudies()).resolves.toEqual([
      {
        slug: 'corvus',
        title: 'Corvus',
        description: '',
        updatedAt: undefined,
      },
    ])
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        overrideAccess: false,
        where: { _status: { equals: 'published' } },
      }),
    )
  })
})
