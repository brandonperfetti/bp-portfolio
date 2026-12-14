import { describe, expect, it } from 'vitest'

import type {
  Certification,
  Post,
  Project,
  TechStack,
  Use,
  WorkHistory,
} from '@/payload-types'

import {
  hasVisibleContent,
  projectCertification,
  projectCredentialUrl,
  projectExpiry,
  projectIdentity,
  projectImage,
  projectPost,
  projectProject,
  projectTech,
  projectUse,
  projectWorkHistory,
} from './projection'

const ctx = { siteUrl: 'https://brandonperfetti.com' }
const media = { id: 9, alt: 'Alt', url: 'https://res.cloudinary.com/x.png' }
const tech = { id: 3, name: 'TypeScript' }

/** A Lexical document whose only paragraph holds `text`. */
const lexical = (text: string) => ({
  root: {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        version: 1,
        children: text
          ? [{ type: 'text', version: 1, text, detail: 0, format: 0 }]
          : [],
      },
    ],
    direction: null,
    format: '' as const,
    indent: 0,
    version: 1,
  },
})

/**
 * The type of every value, so the contract pins types as well as keys:
 * `'string'`, `'number'`, `'boolean'`, `'null'`, `'array'` or `'object'`.
 */
const shape = (value: object) =>
  Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v,
    ]),
  )

const fullProject = {
  id: 1,
  slug: 'recipe-search',
  title: 'Recipe Search',
  description: 'Find recipes.',
  link: 'https://recipes.example',
  repository: 'https://github.com/brandonperfetti/recipes',
  caseStudy: lexical('The story.'),
  coverImage: media,
  logo: media,
  tech: [tech],
  featured: true,
  year: 2026,
  updatedAt: '2026-12-08T00:00:00.000Z',
  createdAt: '2026-12-08T00:00:00.000Z',
} as unknown as Project

const fullCert = {
  id: 7,
  slug: 'aws-saa',
  name: 'Solutions Architect',
  issuer: 'AWS',
  issuedDate: '2025-01-10T00:00:00.000Z',
  expiryDate: '2028-01-10T00:00:00.000Z',
  credentialUrl: 'https://aws.example/verify/1',
  credentialId: 'ABC-1',
  badge: media,
  tech: [tech],
  updatedAt: '2026-12-08T00:00:00.000Z',
  createdAt: '2026-12-08T00:00:00.000Z',
} as unknown as Certification

const fullPost = {
  id: 11,
  slug: 'hello',
  title: 'Hello',
  excerpt: 'An excerpt.',
  publishedAt: '2026-11-01T00:00:00.000Z',
  heroImage: media,
  tags: [{ id: 2, title: 'React' }],
  access: { visibility: 'public' },
  content: lexical('Body.'),
} as unknown as Post

describe('the v1 contract: keys and types (#568)', () => {
  // These lists are the bpOS lead's, recorded on #568. A rename or removal
  // here is a breaking change: it ships as v2, never as an edit to v1.
  it('pins identity', () => {
    const identity = projectIdentity(
      {
        name: 'Brandon',
        jobTitle: 'Engineer',
        email: 'hi@example.com',
        image: media,
        resume: media,
        sameAs: [{ url: 'https://github.com/brandonperfetti' }],
      } as never,
      { name: 'Fallback', summary: 'Summary.' },
      ctx,
    )
    expect(shape(identity)).toEqual({
      name: 'string',
      jobTitle: 'string',
      email: 'string',
      image: 'object',
      resume: 'object',
      sameAs: 'array',
      summary: 'string',
    })
    expect(identity.image).toEqual({ url: media.url, alt: 'Alt' })
    expect(identity.resume).toEqual({ url: media.url })
    expect(identity.sameAs).toEqual([
      { url: 'https://github.com/brandonperfetti' },
    ])
  })

  it('pins projects', () => {
    expect(shape(projectProject(fullProject, ctx))).toEqual({
      id: 'number',
      slug: 'string',
      title: 'string',
      description: 'string',
      link: 'string',
      repository: 'string',
      caseStudy: 'object',
      coverImage: 'object',
      logo: 'object',
      tech: 'array',
      featured: 'boolean',
      year: 'number',
    })
  })

  it('pins work history', () => {
    const entry = {
      id: 4,
      company: 'Acme',
      title: 'Engineer',
      description: 'Built things.',
      logo: media,
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2022-01-01T00:00:00.000Z',
      current: false,
    } as unknown as WorkHistory
    const projected = projectWorkHistory(entry, ctx)
    expect(shape(projected)).toEqual({
      id: 'number',
      company: 'string',
      title: 'string',
      description: 'string',
      highlights: 'array',
      logo: 'object',
      startDate: 'string',
      endDate: 'string',
    })
    expect(projected.highlights).toEqual([])
    expect(projected.description).toBe('Built things.')
    expect(
      projectWorkHistory(
        {
          ...entry,
          highlights: [{ text: 'First' }, { text: ' ' }, { text: 'Second' }],
        },
        ctx,
      ),
    ).toMatchObject({
      highlights: ['First', 'Second'],
      description: 'Built things.',
    })
  })

  it('pins the tech stack', () => {
    const entry = {
      id: 3,
      name: 'TypeScript',
      category: 'frontend',
      logo: media,
      proficiency: 'daily',
      url: 'https://typescriptlang.org',
      featured: true,
      githubRepo: 'microsoft/TypeScript',
      notes: 'Private notes stay out.',
    } as unknown as TechStack
    expect(shape(projectTech(entry, ctx))).toEqual({
      id: 'number',
      name: 'string',
      category: 'string',
      logo: 'object',
      proficiency: 'string',
      url: 'string',
      featured: 'boolean',
    })
  })

  it('pins uses', () => {
    const entry = {
      id: 5,
      title: 'Keyboard',
      category: 'workstation',
      description: 'Clicky.',
      link: 'https://example.com/kb',
      tech: tech,
    } as unknown as Use
    expect(shape(projectUse(entry))).toEqual({
      id: 'number',
      title: 'string',
      category: 'string',
      description: 'string',
      link: 'string',
    })
  })

  it('pins posts', () => {
    const post = projectPost(fullPost, '/articles/hello', fullPost.content, ctx)
    expect(post && shape(post)).toEqual({
      id: 'number',
      slug: 'string',
      title: 'string',
      excerpt: 'string',
      publishedAt: 'string',
      url: 'string',
      heroImage: 'object',
      tags: 'array',
      visibility: 'string',
      content: 'object',
    })
    expect(post?.url).toBe('https://brandonperfetti.com/articles/hello')
    expect(post?.tags).toEqual([{ title: 'React' }])
  })

  it('pins certifications', () => {
    expect(shape(projectCertification(fullCert, ctx)!)).toEqual({
      id: 'number',
      slug: 'string',
      name: 'string',
      issuer: 'string',
      issuedDate: 'string',
      expiryDate: 'string',
      credentialUrl: 'string',
      credentialId: 'string',
      badge: 'object',
      tech: 'array',
    })
  })

  it('sends every empty optional as an explicit null', () => {
    const bare = { id: 1, title: 'Bare', slug: '' } as unknown as Project
    const projected = projectProject(bare, ctx)
    expect(projected).toEqual({
      id: 1,
      slug: null,
      title: 'Bare',
      description: null,
      link: null,
      repository: null,
      caseStudy: null,
      coverImage: null,
      logo: null,
      tech: [],
      featured: false,
      year: null,
    })
  })
})

describe('relations', () => {
  it('drops a relation that cannot be read instead of sending its id', () => {
    const projected = projectProject(
      {
        ...fullProject,
        logo: 12,
        coverImage: null,
        tech: [3, tech],
      } as unknown as Project,
      ctx,
    )
    expect(projected.logo).toBeNull()
    expect(projected.coverImage).toBeNull()
    expect(projected.tech).toEqual([{ name: 'TypeScript' }])
  })

  it('makes a local upload URL absolute and keeps a remote one', () => {
    expect(
      projectImage({ alt: 'a', url: '/api/media/file/x.png' }, ctx)?.url,
    ).toBe('https://brandonperfetti.com/api/media/file/x.png')
    expect(projectImage(media, ctx)?.url).toBe(media.url)
    expect(projectImage({ alt: 'a', url: '' }, ctx)).toBeNull()
  })
})

describe('caseStudy at read time (#567 decision)', () => {
  it.each([
    ['a tab-only body', lexical('\t')],
    ['a zero-width space', lexical('\u200B')],
    ['zero-width joiners and a BOM', lexical('\u200D\uFEFF\u2060')],
    ['whitespace and a soft hyphen', lexical('  \n\u00AD')],
    ['direction marks only', lexical('\u200E\u200F\u202E\u2066')],
    ['an Arabic letter mark', lexical('\u061C')],
    ['an ideographic space', lexical('\u3000')],
    ['an empty paragraph', lexical('')],
  ])('projects %s as null', (_label, caseStudy) => {
    expect(
      projectProject({ ...fullProject, caseStudy } as Project, ctx).caseStudy,
    ).toBeNull()
  })

  it('nulls the editor’s tab node, which #567 keeps at save time', () => {
    const caseStudy = {
      root: {
        type: 'root',
        children: [
          {
            type: 'paragraph',
            children: [{ type: 'tab', text: '\t', detail: 2 }],
          },
        ],
      },
    }
    expect(
      projectProject({ ...fullProject, caseStudy } as unknown as Project, ctx)
        .caseStudy,
    ).toBeNull()
  })

  it('keeps a body of one visible format character (U+0600)', () => {
    const caseStudy = lexical('\u0600')
    expect(
      projectProject({ ...fullProject, caseStudy } as Project, ctx).caseStudy,
    ).toBe(caseStudy)
  })

  it('keeps a body with visible text', () => {
    const caseStudy = lexical('\tReal text')
    expect(
      projectProject({ ...fullProject, caseStudy } as Project, ctx).caseStudy,
    ).toBe(caseStudy)
  })

  it('nulls an image-only body: the rule is about visible text', () => {
    expect(
      hasVisibleContent({
        root: { children: [{ type: 'upload', value: null }] },
      }),
    ).toBe(false)
  })
})

describe('certifications at read time (#566 decision)', () => {
  it.each([
    ['not a date', 'soon'],
    ['the number 0', 0],
    ['an empty string', ''],
    ['an earlier UTC day than issuedDate', '2025-01-09T23:59:59.000Z'],
    ['an impossible calendar day', '2027-02-29T00:00:00.000Z'],
    ['a bare number string', '1735689600000'],
  ])('projects an expiryDate that is %s as null', (_label, expiryDate) => {
    expect(
      projectCertification({ ...fullCert, expiryDate } as never, ctx)
        ?.expiryDate,
    ).toBeNull()
  })

  it('keeps a year below 100, which Date.UTC would misread', () => {
    expect(projectExpiry('0099-06-01T00:00:00.000Z', null)).toBe(
      '0099-06-01T00:00:00.000Z',
    )
  })

  it('nulls the epoch, which is how a numeric 0 write is stored', () => {
    expect(
      projectExpiry('1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'),
    ).toBeNull()
  })

  it('still compares against a 1970-01-01 issue date', () => {
    expect(
      projectExpiry('1969-12-31T00:00:00.000Z', '1970-01-01T00:00:00.000Z'),
    ).toBeNull()
    expect(
      projectExpiry('1970-06-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'),
    ).toBe('1970-06-01T00:00:00.000Z')
  })

  it('keeps a real leap day', () => {
    expect(projectExpiry('2028-02-29T00:00:00.000Z', fullCert.issuedDate)).toBe(
      '2028-02-29T00:00:00.000Z',
    )
  })

  it('keeps an expiry on the same UTC day as the issue date', () => {
    expect(
      projectExpiry('2025-01-10T00:00:00.000Z', '2025-01-10T00:00:00.000Z'),
    ).toBe('2025-01-10T00:00:00.000Z')
  })

  it.each([
    ['http', 'http://aws.example/verify'],
    ['no host', 'https://'],
    ['an array', ['https://aws.example/verify']],
    ['javascript', 'javascript:alert(1)'],
    ['a relative path', '/verify'],
    ['a third slash before the host', 'https:///issuer.example/cert'],
  ])('projects a credentialUrl with %s as null', (_label, credentialUrl) => {
    expect(projectCredentialUrl(credentialUrl)).toBeNull()
    expect(
      projectCertification({ ...fullCert, credentialUrl } as never, ctx)
        ?.credentialUrl,
    ).toBeNull()
  })

  it.each([
    ['empty', ''],
    ['an array', ['aws-saa']],
    ['missing', undefined],
    ['stored JSON text from an array write', '["aws-saa"]'],
    ['a value the formatter would change', 'AWS SAA'],
  ])('leaves out a certification whose slug is %s', (_label, slug) => {
    expect(projectCertification({ ...fullCert, slug } as never, ctx)).toBeNull()
  })
})

describe('posts', () => {
  it('sends a gated post with a null body, whatever body is passed', () => {
    const gated = {
      ...fullPost,
      access: { visibility: 'gated' },
    } as unknown as Post
    const post = projectPost(gated, '/articles/hello', fullPost.content, ctx)
    expect(post?.visibility).toBe('gated')
    expect(post?.content).toBeNull()
    expect(post?.excerpt).toBe('An excerpt.')
  })

  it('leaves out a post with no slug or no public path', () => {
    expect(
      projectPost({ ...fullPost, slug: '' } as Post, null, null, ctx),
    ).toBeNull()
    expect(projectPost(fullPost, null, null, ctx)).toBeNull()
  })

  it('uses a placed post\u2019s own path for its canonical URL', () => {
    expect(projectPost(fullPost, '/work/hello', null, ctx)?.url).toBe(
      'https://brandonperfetti.com/work/hello',
    )
  })
})

describe('identity', () => {
  it('falls back only for the required name; cleared optionals are null', () => {
    const identity = projectIdentity(
      null,
      { name: 'Brandon Perfetti', summary: 'Summary.' },
      ctx,
    )
    expect(identity).toEqual({
      name: 'Brandon Perfetti',
      jobTitle: null,
      email: null,
      image: null,
      resume: null,
      sameAs: [],
      summary: 'Summary.',
    })
  })
})
