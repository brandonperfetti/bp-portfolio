import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getAllCmsArticleSummaries,
  getCmsArticleBySlug,
  getCmsSearchArticles,
  getPostRollupByCategory,
  getPostRollupByPlacement,
  getRelatedArticleSummaries,
  getTopicSectionPaths,
  toRelatedPostIds,
  resolveArticleShareTargetIds,
  resolveTopicHref,
} from '@/lib/cms/articlesRepo'
import { SHARE_TARGET_IDS } from '@/lib/share/vocabulary'
import type { Post } from '@/payload-types'

// The repo's data access goes through lib/content/posts (Payload Local API +
// unstable_cache + draftMode) — mocked here so the mapping, publish-safety,
// and gating logic run against fixtures. canAccess / lexicalToBlocks /
// flattenBlockText are real: the tests cover the actual pipeline.
//
// Two published-list reads exist since #76 Phase 0: getPublishedPostSummaries
// (select-narrowed, no body) feeds the list surfaces; getPublishedPosts (full
// body) feeds the search index. They are mocked separately.
const getPublishedPosts = vi.fn()
const getPublishedPostSummaries = vi.fn()
const getPostBySlug = vi.fn()
const getGatedPostContent = vi.fn()
vi.mock('@/lib/content/posts', () => ({
  // The rollup readers (#152) issue their own scoped `payload.find`, but they
  // reuse the summary projection this module exports — so the mock has to carry
  // it, or the `select` they send is `undefined` and the assertion below is
  // vacuous.
  PUBLISHED_POST_SUMMARY_SELECT: { title: true, slug: true, path: true },
  getPublishedPosts: (...args: unknown[]) => getPublishedPosts(...args),
  getPublishedPostSummaries: (...args: unknown[]) =>
    getPublishedPostSummaries(...args),
  getPostBySlug: (...args: unknown[]) => getPostBySlug(...args),
  getGatedPostContent: (...args: unknown[]) => getGatedPostContent(...args),
}))
// #76 B3: getCmsArticleBySlug resolves `isScheduledFuture` inside a `'use cache'`
// scope; stub the primitives so the mapping runs under jsdom.
vi.mock('next/cache', () => ({
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))
// #151: the topic → section-home lookup is the one read in this module that
// does NOT go through lib/content/posts — it reads `categories` and `pages`
// directly, in two passes. Mocked at the Local API so both passes' arguments
// are assertable.
const find = vi.fn()
vi.mock('payload', () => ({
  getPayload: async () => ({ find: (...args: unknown[]) => find(...args) }),
}))

/** Queue the two `payload.find` responses `getTopicSectionPaths` issues. */
const mockSectionPageReads = (
  topics: Array<{ id: number; title: string; sectionPage?: number | null }>,
  pages: Array<{ id: number; path?: string | null; slug?: string | null }>,
) => {
  find.mockReset()
  find.mockImplementation(async ({ collection }: { collection: string }) =>
    collection === 'categories' ? { docs: topics } : { docs: pages },
  )
}

const lexical = (text: string) => ({
  root: {
    type: 'root',
    direction: 'ltr' as const,
    format: '' as const,
    indent: 0,
    version: 1,
    children: [
      {
        type: 'paragraph',
        version: 1,
        children: [{ type: 'text', text, version: 1 }],
      },
    ],
  },
})

const makePost = (overrides: Partial<Post> = {}): Post =>
  ({
    id: 1,
    title: 'Testing React without tears',
    slug: 'testing-react-without-tears',
    content: lexical('Full article body text.'),
    excerpt: 'A testing strategy that sticks.',
    _status: 'published',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    publishedAt: '2026-01-05T00:00:00.000Z',
    ...overrides,
  }) as Post

beforeEach(() => {
  getPublishedPosts.mockReset()
  getPublishedPostSummaries.mockReset()
  getPostBySlug.mockReset()
  // No topic has a section home unless a test says so — the ordinary state.
  mockSectionPageReads([], [])
})

describe('getAllCmsArticleSummaries', () => {
  it('maps posts to the v3 summary shape with the slug preserved verbatim', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({
        categories: [{ id: 1, title: 'Engineering' } as never],
        tags: [{ id: 2, title: 'React' } as never, 3 as never],
        heroImage: {
          id: 4,
          url: 'https://examplestore.public.blob.vercel-storage.com/hero.jpg',
        } as never,
        populatedAuthors: [{ id: '1', name: 'Brandon Perfetti' }],
        meta: { title: 'SEO title', description: 'SEO description' },
      }),
    ])

    const [summary] = await getAllCmsArticleSummaries()

    // URL contract: the stored slug IS the public /articles/[slug] segment.
    expect(summary.slug).toBe('testing-react-without-tears')
    expect(summary.title).toBe('Testing React without tears')
    expect(summary.description).toBe('A testing strategy that sticks.')
    expect(summary.seoTitle).toBe('SEO title')
    expect(summary.date).toBe('2026-01-05T00:00:00.000Z')
    expect(summary.image).toBe(
      'https://examplestore.public.blob.vercel-storage.com/hero.jpg',
    )
    expect(summary.author).toBe('Brandon Perfetti')
    expect(summary.category).toEqual({ title: 'Engineering' })
    expect(summary.topics).toEqual(['Engineering'])
    // Depth-0 relationship IDs (bare numbers) are filtered, not stringified.
    expect(summary.tech).toEqual(['React'])
    expect(summary.keywords).toEqual(['Engineering', 'React'])
    expect(summary.sourceType).toBe('local')
  })

  it('falls back to createdAt and meta description when publish fields are empty', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({
        publishedAt: null,
        excerpt: null,
        meta: { description: 'Meta only' },
      }),
    ])

    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.date).toBe('2026-01-01T00:00:00.000Z')
    expect(summary.description).toBe('Meta only')
  })

  it('drops posts without a slug instead of emitting broken URLs', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost(),
      makePost({ id: 2, slug: null }),
    ])

    const summaries = await getAllCmsArticleSummaries()
    expect(summaries).toHaveLength(1)
  })

  it('reads the summary projection, not the full-body posts (#76 Phase 0)', async () => {
    // The list surfaces must read the select-narrowed summary query so the
    // `posts` cache entry never serializes the Lexical body. Guards against a
    // regression that re-points the list read at the full-body fetch.
    getPublishedPostSummaries.mockResolvedValue([makePost()])

    await getAllCmsArticleSummaries()

    expect(getPublishedPostSummaries).toHaveBeenCalledTimes(1)
    expect(getPublishedPosts).not.toHaveBeenCalled()
  })
})

describe('getCmsArticleBySlug', () => {
  it('returns null for unknown slugs', async () => {
    getPostBySlug.mockResolvedValue(null)
    await expect(getCmsArticleBySlug('nope')).resolves.toBeNull()
  })

  it('serves public posts to anonymous viewers with a converted body', async () => {
    getPostBySlug.mockResolvedValue(makePost())

    const article = await getCmsArticleBySlug('testing-react-without-tears', {
      isAuthenticated: false,
    })

    expect(article?.gated).toBe(false)
    expect(article?.bodyBlocks.length).toBeGreaterThan(0)
    expect(article?.bodyBlocks[0]?.richText?.[0]?.plainText).toBe(
      'Full article body text.',
    )
    // flattenBlockText normalizes to lowercase for the search index.
    expect(article?.searchText).toContain('full article body text.')
  })

  it('withholds the body of gated posts from anonymous viewers (§12)', async () => {
    getPostBySlug.mockResolvedValue(
      makePost({ access: { visibility: 'gated' } }),
    )

    const article = await getCmsArticleBySlug('testing-react-without-tears', {
      isAuthenticated: false,
    })

    // The full body must never enter the anonymous RSC payload.
    expect(article?.gated).toBe(true)
    expect(article?.bodyBlocks).toEqual([])
    expect(article?.searchText).toBe('')
    // Teaser metadata still renders the card/prompt.
    expect(article?.title).toBe('Testing React without tears')
    expect(article?.excerpt).toBe('A testing strategy that sticks.')
  })

  it('serves gated posts to authenticated viewers', async () => {
    getPostBySlug.mockResolvedValue(
      makePost({ access: { visibility: 'gated' } }),
    )

    const article = await getCmsArticleBySlug('testing-react-without-tears', {
      isAuthenticated: true,
    })

    expect(article?.gated).toBe(false)
    expect(article?.bodyBlocks.length).toBeGreaterThan(0)
  })

  it('maps the per-article share fields onto the detail', async () => {
    getPostBySlug.mockResolvedValue(
      makePost({
        disableSharing: true,
        shareTargetsAdd: ['reddit'],
        shareTargetsRemove: ['x'],
      }),
    )

    const article = await getCmsArticleBySlug('testing-react-without-tears')

    expect(article?.disableSharing).toBe(true)
    expect(article?.shareTargetsAdd).toEqual(['reddit'])
    expect(article?.shareTargetsRemove).toEqual(['x'])
  })

  it('defaults the share fields (off / empty) when the post omits them', async () => {
    getPostBySlug.mockResolvedValue(makePost())

    const article = await getCmsArticleBySlug('testing-react-without-tears')

    expect(article?.disableSharing).toBe(false)
    expect(article?.shareTargetsAdd).toEqual([])
    expect(article?.shareTargetsRemove).toEqual([])
  })
})

describe('resolveArticleShareTargetIds', () => {
  it('returns the global set unchanged when no per-article picks apply', () => {
    expect(resolveArticleShareTargetIds({}, [...SHARE_TARGET_IDS])).toEqual([
      ...SHARE_TARGET_IDS,
    ])
  })

  it('hides every target when the article disables sharing', () => {
    expect(
      resolveArticleShareTargetIds(
        {
          disableSharing: true,
          shareTargetsAdd: ['reddit'],
        },
        [...SHARE_TARGET_IDS],
      ),
    ).toEqual([])
  })

  it('honors add/remove and imposes canonical order', () => {
    // Global has just linkedin; add x + reddit, remove linkedin. The result is
    // ordered by the pinned vocabulary (x before reddit), not by input order.
    expect(
      resolveArticleShareTargetIds(
        {
          shareTargetsAdd: ['reddit', 'x'],
          shareTargetsRemove: ['linkedin'],
        },
        ['linkedin'],
      ),
    ).toEqual(['x', 'reddit'])
  })

  it('drops unknown ids from the resolved set', () => {
    expect(
      resolveArticleShareTargetIds({ shareTargetsAdd: ['not-a-target'] }, [
        'x',
      ]),
    ).toEqual(['x'])
  })
})

describe('byline resolution (buildAuthor)', () => {
  it('builds a rich author from the populated authors relation', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({
        authors: [
          {
            id: 7,
            name: 'Ada Lovelace',
            role: 'Guest Author',
            avatar: {
              id: 9,
              url: 'https://examplestore.public.blob.vercel-storage.com/ada.jpg',
            },
            // Blank/whitespace social URLs are dropped, not rendered.
            socials: [
              { url: 'https://github.com/ada' },
              { url: '  ' },
              { url: 'https://x.com/ada' },
            ],
          } as never,
        ],
      }),
    ])

    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.author).toEqual({
      name: 'Ada Lovelace',
      role: 'Guest Author',
      image: 'https://examplestore.public.blob.vercel-storage.com/ada.jpg',
      href: undefined,
      sameAs: ['https://github.com/ada', 'https://x.com/ada'],
    })
  })

  it('routes the site-owner byline to /about', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ authors: [{ id: 1, name: 'Brandon Perfetti' } as never] }),
    ])

    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.author).toMatchObject({
      name: 'Brandon Perfetti',
      href: '/about',
    })
  })

  it('omits sameAs when the author has no socials', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ authors: [{ id: 2, name: 'No Links' } as never] }),
    ])

    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.author).toEqual({
      name: 'No Links',
      role: undefined,
      image: undefined,
      href: undefined,
      sameAs: undefined,
    })
  })

  it('keeps the site-owner string when no author relation is populated', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ authors: undefined, populatedAuthors: undefined }),
    ])

    const [summary] = await getAllCmsArticleSummaries()
    // Byte-identical to the pre-#25 fallback — migrated posts are unaffected.
    expect(summary.author).toBe('Brandon Perfetti')
  })

  it('uses the populatedAuthors {id,name} mirror when the relation is unpopulated', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({
        authors: undefined,
        populatedAuthors: [{ id: '3', name: 'Mirror Only' }],
      }),
    ])

    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.author).toBe('Mirror Only')
  })
})

describe('getCmsSearchArticles', () => {
  it('enriches summaries with flattened body text for the search index', async () => {
    getPublishedPosts.mockResolvedValue([makePost()])

    const [article] = await getCmsSearchArticles()
    expect(article.searchText).toContain('full article body text.')
    expect(article.slug).toBe('testing-react-without-tears')
  })

  it('never indexes gated bodies — gated posts contribute excerpt only (B1 regression)', async () => {
    // The index is served to anonymous clients via /api/search; a gated
    // post's flattened body leaking here defeats the §12 gating model.
    getPublishedPosts.mockResolvedValue([
      makePost({
        access: { visibility: 'gated' },
        excerpt: 'A public teaser.',
      }),
    ])

    const [article] = await getCmsSearchArticles()
    expect(article.searchText).toBe('A public teaser.')
    expect(article.searchText).not.toContain('full article body text.')
  })

  it('reads the full-body posts, not the summary projection (#76 Phase 0)', async () => {
    // searchText needs the flattened Lexical body, so the search index keeps
    // its own un-narrowed fetch. Guards the split from collapsing back.
    getPublishedPosts.mockResolvedValue([makePost()])

    await getCmsSearchArticles()

    expect(getPublishedPosts).toHaveBeenCalledTimes(1)
    expect(getPublishedPostSummaries).not.toHaveBeenCalled()
  })
})

describe('list payload size guard (#76 Phase 0)', () => {
  // The list surfaces (/, /articles) serialize the summary payload into the RSC
  // stream and the `posts` cache entry. Before Phase 0, getPublishedPosts
  // cached the full Post[] incl. Lexical `content` — measured 2,352,427 bytes,
  // over Next's 2 MB data-cache per-item ceiling (issue #76 comment). The
  // summary shape must stay well under 1 MB at a 1000-post sample (the read
  // has no ceiling since #256; ~2,400 posts reach the 2 MB item limit),
  // and must never carry the body. Fixtures carry a large `content` on purpose:
  // proving the mapper (toSummary) drops it even when handed a full doc.
  const BODY_SENTINEL = 'BODY_SENTINEL_SHOULD_NEVER_APPEAR_IN_LIST_PAYLOAD'
  const bigBody = lexical(`${BODY_SENTINEL} ${'lorem ipsum '.repeat(600)}`)

  const makeRealisticPost = (i: number): Post =>
    makePost({
      id: i,
      slug: `article-number-${i}-a-fairly-long-descriptive-slug`,
      title: `Article ${i}: A Reasonably Long Human-Readable Title Here`,
      excerpt:
        'A representative excerpt about the length these cards actually ' +
        'render on the articles index, give or take a clause or two.',
      content: bigBody as never,
      publishedAt: '2026-01-05T00:00:00.000Z',
      categories: [{ id: 1, title: 'Engineering' } as never],
      tags: [
        { id: 2, title: 'React' } as never,
        { id: 3, title: 'TypeScript' } as never,
      ],
      heroImage: {
        id: 4,
        url: 'https://examplestore.public.blob.vercel-storage.com/covers/hero.jpg',
      } as never,
      populatedAuthors: [{ id: '1', name: 'Brandon Perfetti' }],
      meta: {
        title: `Article ${i} — SEO title variant`,
        description: 'An SEO description roughly the length used in practice.',
      },
    })

  it('keeps the serialized list payload under 1 MB at a 1000-post sample', async () => {
    const posts = Array.from({ length: 1000 }, (_, i) => makeRealisticPost(i))
    getPublishedPostSummaries.mockResolvedValue(posts)

    const summaries = await getAllCmsArticleSummaries()
    const bytes = Buffer.byteLength(JSON.stringify(summaries), 'utf8')

    // Emitted so `pnpm test` reports the measured worst-case size.
    console.log(`[#76 Phase 0] list payload, 1000 posts: ${bytes} bytes`)

    expect(summaries).toHaveLength(1000)
    expect(bytes).toBeLessThan(1_000_000)
  })

  it('never serializes the Lexical body into the list payload', async () => {
    getPublishedPostSummaries.mockResolvedValue([makeRealisticPost(1)])

    const summaries = await getAllCmsArticleSummaries()

    expect(JSON.stringify(summaries)).not.toContain(BODY_SENTINEL)
  })
})

describe('getCmsArticleBySlug isScheduledFuture (#76 B3)', () => {
  // `isScheduledFuture` is resolved inside a `'use cache'` scope from Date.now();
  // freeze the clock so the gate is deterministic (mirrors how the cache freezes
  // it at generation time).
  afterEach(() => {
    vi.useRealTimers()
  })

  it('flags a future-dated publish as scheduled', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
    getPostBySlug.mockResolvedValue(
      makePost({ publishedAt: '2026-12-01T00:00:00.000Z' }),
    )

    const article = await getCmsArticleBySlug('testing-react-without-tears')

    expect(article?.isScheduledFuture).toBe(true)
  })

  it('does not flag a past-dated publish', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
    getPostBySlug.mockResolvedValue(
      makePost({ publishedAt: '2025-01-01T00:00:00.000Z' }),
    )

    const article = await getCmsArticleBySlug('testing-react-without-tears')

    expect(article?.isScheduledFuture).toBe(false)
  })
})

/**
 * Placement on the summary shape (#153). Every article-URL surface on the site
 * receives a summary and resolves its href through `publicPathFor`, so `path`
 * has to survive the mapper or all of them silently link at `/articles/<slug>`.
 */
describe('placement on the article summary (#153)', () => {
  it('carries a placed article’s path onto the summary', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ slug: 'northwind', path: 'work/northwind' }),
    ])
    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.path).toBe('work/northwind')
  })

  it('leaves an unplaced article’s path undefined, never an empty string', async () => {
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ slug: 'plain', path: null }),
    ])
    const [summary] = await getAllCmsArticleSummaries()
    expect(summary.path).toBeUndefined()
  })
})

/**
 * #151 — a topic can have a section home, and a chip resolves to it. Every
 * assertion here is about the *fallback* being the default: a topic without a
 * home, with an unpublished home, or with a deleted home must all land on the
 * pre-filtered `/articles` view rather than on a 404.
 */
describe('resolveTopicHref (#151)', () => {
  it('links a topic with a published section home at that page', () => {
    expect(
      resolveTopicHref({ title: 'Leadership', sectionPath: 'work/leadership' }),
    ).toBe('/work/leadership')
  })

  it('falls back to the pre-filtered /articles view without one', () => {
    expect(resolveTopicHref({ title: 'Engineering' })).toBe(
      '/articles?topic=Engineering',
    )
  })

  it('encodes a title that is not URL-safe', () => {
    expect(resolveTopicHref({ title: 'AI & ML' })).toBe(
      '/articles?topic=AI%20%26%20ML',
    )
  })

  it('spells a root section home as / rather than /home', () => {
    // Through `publicPathFor`, so a topic homed on the root page cannot spell
    // its URL differently from the catch-all, the sitemap and CMSLink.
    expect(resolveTopicHref({ title: 'Everything', sectionPath: 'home' })).toBe(
      '/',
    )
  })
})

describe('getTopicSectionPaths (#151)', () => {
  it('maps a topic to its published home, keyed case-insensitively', async () => {
    mockSectionPageReads(
      [{ id: 1, title: 'Leadership', sectionPage: 9 }],
      [{ id: 9, path: 'work/leadership' }],
    )

    const paths = await getTopicSectionPaths()

    expect(paths.get('leadership')).toBe('work/leadership')
  })

  it('reads only the referenced pages, and only the published ones', async () => {
    mockSectionPageReads(
      [
        { id: 1, title: 'Leadership', sectionPage: 9 },
        { id: 2, title: 'Engineering', sectionPage: null },
      ],
      [{ id: 9, path: 'work/leadership' }],
    )

    await getTopicSectionPaths()

    const pagesRead = find.mock.calls
      .map(([args]) => args)
      .find((args) => args.collection === 'pages')
    expect(pagesRead.where).toEqual({
      id: { in: [9] },
      _status: { equals: 'published' },
    })
  })

  it('issues no page read at all when no topic has a home', async () => {
    mockSectionPageReads([{ id: 1, title: 'Engineering' }], [])

    expect((await getTopicSectionPaths()).size).toBe(0)
    expect(find.mock.calls.some(([args]) => args.collection === 'pages')).toBe(
      false,
    )
  })

  it('omits a topic whose home is unpublished or deleted', async () => {
    // The page read returns nothing for id 9 — the `_status` filter dropped it,
    // or the row is gone. Either way the topic must not reach the map.
    mockSectionPageReads([{ id: 1, title: 'Leadership', sectionPage: 9 }], [])

    expect((await getTopicSectionPaths()).has('leadership')).toBe(false)
  })

  it('omits a page with no stored path rather than inventing one from its slug', async () => {
    // `publicPathFor` falls back from `path` to `slug` to cover a row read
    // before M1's backfill. This read cannot see one — M1 gave every page a
    // path and `computePagePath` writes one on every save that has a slug —
    // so the only pathless row it can see is a page with no slug at all, which
    // has no public URL to send a reader to. It drops out of the map and the
    // topic takes the ordinary fallback.
    mockSectionPageReads(
      [{ id: 1, title: 'Leadership', sectionPage: 9 }],
      [{ id: 9, path: null, slug: 'leadership' }],
    )

    expect((await getTopicSectionPaths()).has('leadership')).toBe(false)
  })
})

describe('topicLinks (#151) — on the detail path, and only there', () => {
  it('carries the section path alongside the flat topic titles', async () => {
    mockSectionPageReads(
      [{ id: 1, title: 'Leadership', sectionPage: 9 }],
      [{ id: 9, path: 'work/leadership' }],
    )
    getPostBySlug.mockResolvedValue(
      makePost({
        categories: [
          { id: 1, title: 'Leadership', slug: 'leadership' } as never,
          { id: 2, title: 'Engineering', slug: 'engineering' } as never,
        ],
      }),
    )

    const detail = await getCmsArticleBySlug('testing-react-without-tears')

    // The flat pool ArticlesExplorer filters on is untouched — that is the
    // whole reason `topicLinks` is a second field and not a widened `topics`.
    expect(detail?.topics).toEqual(['Leadership', 'Engineering'])
    expect(detail?.topicLinks).toEqual([
      {
        title: 'Leadership',
        slug: 'leadership',
        sectionPath: 'work/leadership',
      },
      { title: 'Engineering', slug: 'engineering', sectionPath: undefined },
    ])
  })

  /**
   * The list surfaces render no linked chip, so resolving topic homes for them
   * would be two reads and a wider cache entry for a field every consumer
   * drops (#76 Phase 0). Pinned as an absence, and as an absence of the READS,
   * because computing and then discarding is the failure mode.
   */
  it('is absent from the list summaries, which issue no section-page read', async () => {
    mockSectionPageReads(
      [{ id: 1, title: 'Leadership', sectionPage: 9 }],
      [{ id: 9, path: 'work/leadership' }],
    )
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ categories: [{ id: 1, title: 'Leadership' } as never] }),
    ])

    const [summary] = await getAllCmsArticleSummaries()

    expect(summary.topics).toEqual(['Leadership'])
    expect(summary).not.toHaveProperty('topicLinks')
    expect(find).not.toHaveBeenCalled()
  })

  it('is absent from the search index, the largest payload on the site', async () => {
    mockSectionPageReads(
      [{ id: 1, title: 'Leadership', sectionPage: 9 }],
      [{ id: 9, path: 'work/leadership' }],
    )
    getPublishedPosts.mockResolvedValue([
      makePost({ categories: [{ id: 1, title: 'Leadership' } as never] }),
    ])

    const [article] = await getCmsSearchArticles()

    expect(article).not.toHaveProperty('topicLinks')
    expect(find).not.toHaveBeenCalled()
  })

  it('does not mistake a map index for the section-path map', async () => {
    // `.map(toSummary)` would pass the array index as the second argument,
    // which is the section-path map — handing this function a `Map` it never
    // built. A number has no `.get`, so the guard is that nothing throws and
    // no `topicLinks` appears.
    getPublishedPostSummaries.mockResolvedValue([
      makePost({ id: 1, slug: 'first' }),
      makePost({
        id: 2,
        slug: 'second',
        categories: [{ id: 1, title: 'Leadership' } as never],
      }),
    ])

    const summaries = await getAllCmsArticleSummaries()

    expect(summaries).toHaveLength(2)
    expect(summaries[1]).not.toHaveProperty('topicLinks')
  })
})

/**
 * The rollup readers (#152). They are the only reads in this module besides
 * `getTopicSectionPaths` that go straight to the Local API, so the `payload.find`
 * mock is what pins their query — the published filter, the relationship
 * predicate, the sort expression and the clamped limit.
 */
describe('post rollup readers (#152)', () => {
  const findArgs = () => find.mock.calls.at(-1)?.[0] as Record<string, any>

  beforeEach(() => {
    find.mockReset()
    find.mockResolvedValue({
      docs: [
        makePost({ id: 1, slug: 'first', title: 'First' }),
        makePost({ id: 2, slug: 'second', title: 'Second' }),
      ],
    })
  })

  it('scopes the by-category read to published posts carrying the topic', async () => {
    const rows = await getPostRollupByCategory(7, 'newest', 6)

    expect(findArgs()).toMatchObject({
      collection: 'posts',
      depth: 1,
      draft: false,
      limit: 6,
      overrideAccess: false,
      pagination: false,
      sort: '-publishedAt',
      where: {
        categories: { in: [7] },
        _status: { equals: 'published' },
      },
    })
    expect(rows.map((row) => row.slug)).toEqual(['first', 'second'])
  })

  it('scopes the by-placement read to posts parented to the page', async () => {
    await getPostRollupByPlacement(3, 'newest', 6)

    expect(findArgs().where).toMatchObject({
      parent: { equals: 3 },
      _status: { equals: 'published' },
    })
  })

  it.each([
    ['by category', () => getPostRollupByCategory(7)],
    ['by placement', () => getPostRollupByPlacement(3)],
  ])(
    'reads only posts whose publish date has arrived, %s (#511)',
    async (_name, read) => {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
        await read()
        expect(findArgs().where.and).toEqual([
          {
            or: [
              { publishedAt: { exists: false } },
              { publishedAt: { less_than_equal: '2026-06-01T00:00:00.000Z' } },
            ],
          },
        ])
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('maps each sort choice to its Payload sort expression', async () => {
    await getPostRollupByCategory(7, 'oldest', 6)
    expect(findArgs().sort).toBe('publishedAt')

    await getPostRollupByCategory(7, 'title', 6)
    expect(findArgs().sort).toBe('title')
  })

  it('clamps a stored limit to the block’s 1–12 range', async () => {
    // A reader must not trust a number it did not validate: the field has
    // min/max, but an API write or an older row can carry anything.
    await getPostRollupByCategory(7, 'newest', 999)
    expect(findArgs().limit).toBe(12)

    await getPostRollupByCategory(7, 'newest', 0)
    expect(findArgs().limit).toBe(1)

    await getPostRollupByCategory(7, 'newest', -4)
    expect(findArgs().limit).toBe(1)
  })

  it('uses the summary projection, so the entry cannot grow with body size', async () => {
    await getPostRollupByCategory(7)
    expect(findArgs().select).toEqual({ title: true, slug: true, path: true })
  })

  it('drops a row with no slug rather than emitting an empty href', async () => {
    find.mockResolvedValue({
      docs: [
        makePost({ id: 1, slug: 'kept' }),
        makePost({ id: 2, slug: null }),
      ],
    })

    expect((await getPostRollupByCategory(7)).map((r) => r.slug)).toEqual([
      'kept',
    ])
  })

  it('emits no topicLinks — a rollup card renders no linked chips', async () => {
    const [row] = await getPostRollupByCategory(7)
    expect(row).not.toHaveProperty('topicLinks')
  })
})

describe('related articles (#219)', () => {
  const findArgs = () => find.mock.calls.at(-1)?.[0] as Record<string, any>
  const signedOut = { isAuthenticated: false }

  beforeEach(() => {
    find.mockReset()
  })

  describe('toRelatedPostIds', () => {
    it('reads bare ids and populated documents alike, in the editor’s order', () => {
      expect(
        toRelatedPostIds(
          [5, makePost({ id: 3 }), 9] as Post['relatedPosts'],
          1,
        ),
      ).toEqual([5, 3, 9])
    })

    it('drops the post itself, duplicates and unreadable entries', () => {
      expect(
        toRelatedPostIds(
          [1, 4, makePost({ id: 4 }), null, {} as never, 6] as never,
          1,
        ),
      ).toEqual([4, 6])
    })

    it('is empty for an unset field', () => {
      expect(toRelatedPostIds(undefined, 1)).toEqual([])
      expect(toRelatedPostIds(null, 1)).toEqual([])
      expect(toRelatedPostIds([], 1)).toEqual([])
    })
  })

  it('carries the picked ids on the article detail', async () => {
    mockSectionPageReads([], [])
    getPostBySlug.mockResolvedValue(
      makePost({ id: 1, relatedPosts: [makePost({ id: 7 }), 8, 1] }),
    )

    const article = await getCmsArticleBySlug('testing-react-without-tears', {
      isAuthenticated: false,
    })

    expect(article?.relatedPostIds).toEqual([7, 8])
  })

  it('never reaches the database when nothing is picked', async () => {
    await expect(getRelatedArticleSummaries([], signedOut)).resolves.toEqual([])
    expect(find).not.toHaveBeenCalled()
  })

  it('reads only the picked posts that are published and past their date', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
      find.mockResolvedValue({ docs: [] })

      await getRelatedArticleSummaries([4, 2], signedOut)

      expect(findArgs()).toMatchObject({
        collection: 'posts',
        draft: false,
        limit: 2,
        overrideAccess: false,
        pagination: false,
        where: {
          id: { in: [4, 2] },
          _status: { equals: 'published' },
          and: [
            {
              or: [
                { publishedAt: { exists: false } },
                {
                  publishedAt: {
                    less_than_equal: '2026-06-01T00:00:00.000Z',
                  },
                },
              ],
            },
          ],
        },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('projects only the card fields plus `access`, at depth 0', async () => {
    find.mockResolvedValue({ docs: [] })

    await getRelatedArticleSummaries([4], signedOut)

    // Its own narrow projection, never the list allowlist: no body, no layout,
    // no relations to populate.
    expect(findArgs().depth).toBe(0)
    expect(findArgs().select).toEqual({
      title: true,
      slug: true,
      path: true,
      excerpt: true,
      meta: { description: true },
      publishedAt: true,
      createdAt: true,
      access: true,
    })
  })

  it('keeps the editor’s order, not the database’s', async () => {
    find.mockResolvedValue({
      docs: [
        makePost({ id: 2, slug: 'second-pick' }),
        makePost({ id: 4, slug: 'first-pick' }),
      ],
    })

    const rows = await getRelatedArticleSummaries([4, 2], signedOut)

    expect(rows.map((row) => row.slug)).toEqual(['first-pick', 'second-pick'])
  })

  it('leaves a gated post out for a signed-out viewer, through canAccess', async () => {
    find.mockResolvedValue({
      docs: [
        makePost({ id: 4, slug: 'public-pick' }),
        makePost({
          id: 5,
          slug: 'gated-pick',
          access: { visibility: 'gated' },
        }),
      ],
    })

    const signedOutRows = await getRelatedArticleSummaries([4, 5], signedOut)
    expect(signedOutRows.map((row) => row.slug)).toEqual(['public-pick'])

    const memberRows = await getRelatedArticleSummaries([4, 5], {
      isAuthenticated: true,
    })
    expect(memberRows.map((row) => row.slug)).toEqual([
      'public-pick',
      'gated-pick',
    ])
  })

  it('maps each row to a card summary that keeps the placed path', async () => {
    find.mockResolvedValue({
      docs: [
        makePost({ id: 4, slug: 'northwind', path: 'work/northwind' }),
        makePost({ id: 6, slug: null }),
      ],
    })

    const rows = await getRelatedArticleSummaries([4, 6], signedOut)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({
      slug: 'northwind',
      path: 'work/northwind',
      title: 'Testing React without tears',
      description: 'A testing strategy that sticks.',
      date: '2026-01-05T00:00:00.000Z',
    })
    expect(JSON.stringify(rows)).not.toContain('Full article body text.')
  })
})
