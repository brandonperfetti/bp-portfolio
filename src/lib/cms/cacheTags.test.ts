import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CMS_TAGS } from '@/lib/cms/cache'

/**
 * Cache-tag invariant for the `'use cache'` reader layer (#76 B1).
 *
 * Every migrated repo function must call `cacheTag(<the CMS_TAGS string>)` +
 * `cacheLife('cmsContent')` at the top of its `'use cache'` body — the tag
 * string is what keeps the Payload `revalidateTag(tag, { expire: 0 })` hooks
 * purging the right cache, so an admin edit goes live in seconds. This pins each
 * function's tag to the exact `CMS_TAGS` value: if a repo's tag drifts from the
 * vocabulary, this test fails (and so would revalidation, silently, in prod).
 *
 * `cacheTag`/`cacheLife` are recorded (not executed) because there is no Next
 * request/cache scope under Vitest. `cacheTag` runs before any DB access in the
 * converted functions, so the tag is captured even though `getPayload` is a
 * fixture. The `tech-signals` tag + `techSignals` profile are pinned separately
 * in githubSignals.test.ts (its scan fn is module-private); the `/api/search`
 * route's `'use cache'` tags `CMS_TAGS.articles` too (also module-private —
 * verified by source read).
 */
const { rec } = vi.hoisted(() => ({
  rec: {
    tags: [] as string[],
    profiles: [] as unknown[],
    purged: [] as string[],
  },
}))

vi.mock('next/cache', () => ({
  cacheTag: (...tags: string[]) => {
    rec.tags.push(...tags)
  },
  cacheLife: (profile: unknown) => {
    rec.profiles.push(profile)
  },
  // The write side of the same vocabulary: the revalidation hooks purge with
  // `revalidateTag`. Recording it here is what lets a test compare a purge
  // against the tag its reader actually subscribed to (#133).
  revalidateTag: (tag: string) => {
    rec.purged.push(tag)
  },
}))

// Payload Local API fixture: empty collection reads and empty globals. The repo
// mappers all tolerate empty results (they fall back to defaults or null), so
// each function runs its cacheTag/cacheLife prologue and returns without a DB.
// The draft-aware selectors read `draftMode()`; off, they take the cached
// published branch, which is the one whose tags matter (#359).
vi.mock('next/headers', () => ({
  draftMode: async () => ({ isEnabled: false }),
}))

vi.mock('payload', () => ({
  getPayload: vi.fn(async () => ({
    find: vi.fn(async () => ({ docs: [] })),
    findGlobal: vi.fn(async () => ({})),
  })),
}))

import { revalidateRedirects } from '@/hooks/revalidateRedirects'
import { getCmsAuthors } from '@/lib/cms/authorsRepo'
import { getCmsConsentConfig } from '@/lib/cms/consentRepo'
import { getCmsFooterLinks } from '@/lib/cms/footerRepo'
import { getCmsIdentity } from '@/lib/cms/identityRepo'
import { getPageLayoutBySlug, getPostLayoutBySlug } from '@/lib/cms/layoutsRepo'
import { getCmsNavigation } from '@/lib/cms/navigationRepo'
import {
  getAncestorPages,
  getCmsPageByPath,
  getPageByPathDraftAware,
  getPageBySlugDraftAware,
  getPublishedPagePaths,
} from '@/lib/cms/pagesRepo'
import { getCmsProjectBySlug, getCmsProjects } from '@/lib/cms/projectsRepo'
import { getCmsRedirects } from '@/lib/cms/redirectsRepo'
import { getCmsSiteSettings } from '@/lib/cms/siteSettingsRepo'
import { getCmsTech } from '@/lib/cms/techRepo'
import { getCmsUses } from '@/lib/cms/usesRepo'
import { getCmsWorkHistory } from '@/lib/cms/workHistoryRepo'
import {
  getPostByPath,
  getPostBySlug,
  getPublishedPostPaths,
  getPublishedPostSlugs,
  getPublishedPostSummaries,
  getPublishedPosts,
} from '@/lib/content/posts'

const cases: Array<{
  name: string
  tag: string
  call: () => Promise<unknown>
}> = [
  {
    name: 'getCmsSiteSettings',
    tag: CMS_TAGS.settings,
    call: getCmsSiteSettings,
  },
  { name: 'getCmsIdentity', tag: CMS_TAGS.identity, call: getCmsIdentity },
  {
    name: 'getCmsFooterLinks',
    tag: CMS_TAGS.footer,
    call: getCmsFooterLinks,
  },
  {
    name: 'getCmsNavigation',
    tag: CMS_TAGS.navigation,
    call: getCmsNavigation,
  },
  { name: 'getCmsProjects', tag: CMS_TAGS.projects, call: getCmsProjects },
  { name: 'getCmsRedirects', tag: CMS_TAGS.redirects, call: getCmsRedirects },
  { name: 'getCmsTech', tag: CMS_TAGS.tech, call: getCmsTech },
  { name: 'getCmsUses', tag: CMS_TAGS.uses, call: getCmsUses },
  {
    name: 'getCmsWorkHistory',
    tag: CMS_TAGS.workHistory,
    call: getCmsWorkHistory,
  },
  { name: 'getCmsAuthors', tag: CMS_TAGS.authors, call: getCmsAuthors },
  {
    name: 'getCmsPageByPath',
    tag: CMS_TAGS.pages,
    call: () => getCmsPageByPath('/x'),
  },
  {
    name: 'getPublishedPagePaths',
    tag: CMS_TAGS.pages,
    call: getPublishedPagePaths,
  },
  {
    name: 'getAncestorPages',
    tag: CMS_TAGS.pages,
    call: () => getAncestorPages('a/b'),
  },
  {
    name: 'getPageLayoutBySlug',
    tag: CMS_TAGS.pages,
    call: () => getPageLayoutBySlug('x'),
  },
  {
    name: 'getPostLayoutBySlug',
    tag: CMS_TAGS.articles,
    call: () => getPostLayoutBySlug('x'),
  },
  {
    name: 'getPublishedPostSummaries',
    tag: CMS_TAGS.articles,
    call: getPublishedPostSummaries,
  },
  {
    name: 'getPublishedPosts',
    tag: CMS_TAGS.articles,
    call: getPublishedPosts,
  },
  {
    name: 'getPublishedPostSlugs',
    tag: CMS_TAGS.articles,
    call: getPublishedPostSlugs,
  },
  {
    name: 'getCmsConsentConfig',
    tag: CMS_TAGS.consent,
    call: getCmsConsentConfig,
  },
]

describe('CMS repo cacheTag / cacheLife wiring', () => {
  beforeEach(() => {
    rec.tags = []
    rec.profiles = []
  })

  for (const { name, tag, call } of cases) {
    it(`${name} caches under '${tag}' with the cmsContent profile`, async () => {
      await call().catch(() => {})
      expect(rec.tags).toContain(tag)
      expect(rec.profiles).toContain('cmsContent')
    })
  }

  it('invalidates project technology labels when a tech-stack entry changes', async () => {
    await getCmsProjects()

    expect(rec.tags).toEqual(expect.arrayContaining(['projects', 'tech-stack']))
  })
})

/**
 * Readers whose result depends on a page's publish state (#262, PR #357
 * preflight).
 *
 * `getCmsConsentConfig` reads the `cookie-consent` global with access control
 * enforced and populates its privacy-policy relation to `pages`. A relation to
 * a draft page comes back unpopulated and is cached as "no link". Publishing
 * that page purges `pages`, not `global_cookie-consent`, so a reader that
 * subscribed to its own tag only kept serving "no link" until the `cmsContent`
 * lifetime lapsed or someone re-saved the global. Unpublishing is the mirror
 * case: a link to a page that now 404s.
 *
 * `getPostLayoutBySlug` has the same dependency through its layout blocks'
 * link fields, and `getCmsRedirects` through its hand-written reference join,
 * which reads `posts` as well (independent review of this fix, 2026-11-17).
 */
describe('readers that populate a Pages relation ↔ pages purge pairing (#262)', () => {
  beforeEach(() => {
    rec.tags = []
  })

  it('getCmsConsentConfig subscribes to both its own tag and the pages tag', async () => {
    await getCmsConsentConfig()

    expect(rec.tags).toEqual(
      expect.arrayContaining([CMS_TAGS.consent, CMS_TAGS.pages]),
    )
  })

  it('getPostLayoutBySlug subscribes to the pages tag too', async () => {
    // Same dependency, one reader over: a post's layout blocks carry links
    // that can point at a page, populated with access control enforced, and
    // `resolveCmsHref` renders an unpopulated one as `'#'`.
    await getPostLayoutBySlug('x')

    expect(rec.tags).toEqual(
      expect.arrayContaining([CMS_TAGS.articles, CMS_TAGS.pages]),
    )
    expect(rec.tags).toContain('pages')
  })

  it('getCmsRedirects subscribes to the literal tags a page write and a post write purge', async () => {
    // Its reference join reads `pages` and `posts` with access control
    // enforced and drops a row whose target it cannot see, so a redirect to a
    // draft is cached as absent. `revalidatePage` purges the literal `'pages'`
    // and `revalidatePost` the literal `'posts'`.
    await getCmsRedirects().catch(() => {})

    expect(rec.tags).toEqual(expect.arrayContaining(['pages', 'posts']))
  })

  it('getCmsConsentConfig subscribes to the literal tag a page write purges', async () => {
    // `revalidatePage` purges the literal `'pages'` (it does not import
    // CMS_TAGS), so pin the string itself: a rename of `CMS_TAGS.pages` that
    // left the hook behind would otherwise keep the test above green.
    await getCmsConsentConfig()

    expect(rec.tags).toContain('pages')
  })
})

/**
 * Pages ↔ posts cross-collection readers (#359, option A — Brandon).
 *
 * A page's blocks and rich text carry links that can point at a post, and a
 * post's Lexical body and `parent` point at pages (`src/fields/link.ts`,
 * `src/fields/defaultLexical.ts`: `relationTo` / `enabledCollections`
 * `['pages', 'posts']`). These readers populate those relations with access
 * control enforced, so a link to a draft comes back as a bare id and
 * `resolveCmsHref` renders it as `'#'`. Publishing the target purges its own
 * collection's tag (`revalidatePage` the literal `'pages'`, `revalidatePost`
 * the literal `'posts'`), so each reader must subscribe to the other one too,
 * or the dead link outlives the publish by up to the `cmsContent` lifetime.
 *
 * The tags are pinned as literals for the reason the #262 block gives: the
 * hooks purge literals, so a `CMS_TAGS` rename that left them behind must
 * fail here.
 *
 * The second test pins the readers that do NOT carry the other tag, because
 * option A's cost is a re-read on every purge of it: a reader whose cached
 * value carries no link to the other collection (a path or slug list, page
 * metadata, post summaries whose consumers read no page reference) has nothing
 * to refresh.
 */
describe('pages ↔ posts cross-collection readers (#359)', () => {
  beforeEach(() => {
    rec.tags = []
  })

  const crossReaders: Array<[string, string, () => Promise<unknown>]> = [
    ['getPageByPathDraftAware', 'posts', () => getPageByPathDraftAware('x')],
    ['getPageBySlugDraftAware', 'posts', () => getPageBySlugDraftAware('x')],
    ['getPageLayoutBySlug', 'posts', () => getPageLayoutBySlug('x')],
    ['getPostBySlug', 'pages', () => getPostBySlug('x')],
    ['getPostByPath', 'pages', () => getPostByPath('x')],
  ]

  it.each(crossReaders)(
    '%s subscribes to the %s tag as well as its own',
    async (_name, otherTag, call) => {
      await call().catch(() => {})

      const own = otherTag === 'posts' ? 'pages' : 'posts'
      expect(rec.tags).toEqual(expect.arrayContaining([own, otherTag]))
    },
  )

  it('getCmsProjectBySlug subscribes to posts and pages: a case study links both (#582)', async () => {
    // The case study's Lexical body is populated at depth 1 with access
    // control enforced, like a post's, and Media edits purge these two tags,
    // which also refreshes its cover. Literals, for the reason above.
    await getCmsProjectBySlug('x').catch(() => {})

    expect(rec.tags).toEqual(
      expect.arrayContaining(['projects', 'posts', 'pages']),
    )
  })

  const ownOnly: Array<[string, string, () => Promise<unknown>]> = [
    // Returns metadata only: title, SEO, hero image, share flags, no links.
    ['getCmsPageByPath', 'pages', () => getCmsPageByPath('/x')],
    ['getPublishedPagePaths', 'pages', getPublishedPagePaths],
    ['getAncestorPages', 'pages', () => getAncestorPages('a/b')],
    ['getPublishedPostSummaries', 'posts', getPublishedPostSummaries],
    ['getPublishedPostSlugs', 'posts', getPublishedPostSlugs],
    ['getPublishedPostPaths', 'posts', getPublishedPostPaths],
  ]

  it.each(ownOnly)(
    '%s reads no cross-collection relation, so it stays on %s alone',
    async (_name, own, call) => {
      await call().catch(() => {})

      expect(rec.tags).toEqual([own])
    },
  )
})

// Vitest runs with the repo root as its working directory (vitest.config.ts).
// Declared here because both source-scanning blocks below read from it.
const REPO_ROOT = process.cwd()

/**
 * Purge ↔ reader pairing for redirects (#133).
 *
 * The block above pins the READ side: `getCmsRedirects` caches under
 * `CMS_TAGS.redirects`. A tag only does work when the WRITE side names the same
 * string, so these two tests pin the pair itself:
 *
 * 1. a runtime comparison — `revalidateRedirects` must purge exactly
 *    `CMS_TAGS.redirects`, and `getCmsRedirects` must have subscribed to it in
 *    the same run (among the `pages` and `posts` tags it also carries since
 *    #262, which a redirect write does not purge). A hook that
 *    purges some other string fails here rather than in production, where the
 *    only symptom is an edited redirect resolving to its old destination until
 *    the `cmsContent` TTL lapses;
 * 2. a source pin — the hook must take that string FROM `CMS_TAGS`, not from a
 *    literal that happens to match today. This is the drift the issue is
 *    about: a literal in the hook survives a rename of `CMS_TAGS.redirects`
 *    unchanged, leaving the purge aimed at a tag nothing caches under (the
 *    #104 orphaned-purge pattern), and test 1 cannot see it because both sides
 *    still read `'redirects'`.
 *
 * The `{ expire: 0 }` profile is deliberately NOT asserted here — that is
 * #118's invariant and `src/hooks/revalidateRedirects.test.ts` owns it.
 */
describe('redirects purge ↔ reader tag pairing (#133)', () => {
  it('purges exactly the tag getCmsRedirects caches under', async () => {
    rec.tags = []
    rec.purged = []

    await getCmsRedirects().catch(() => {})
    const readerTags = [...rec.tags]

    revalidateRedirects({
      doc: { id: '1' },
      req: { payload: { logger: { info: vi.fn() } } },
    } as never)

    // The reader also subscribes to `pages`, `posts` and `projects`, the
    // collections its reference join reads (#262, #582); a redirect write
    // purges its own tag only.
    expect(readerTags).toEqual([
      CMS_TAGS.redirects,
      CMS_TAGS.pages,
      CMS_TAGS.articles,
      CMS_TAGS.projects,
    ])
    expect(rec.purged).toEqual([CMS_TAGS.redirects])
  })

  it('takes that tag from CMS_TAGS rather than a matching literal', () => {
    // Code lines only — the file's TSDoc quotes `revalidateTag(tag, …)` in
    // prose and a naive whole-file scan would pin the comment instead.
    const firstArguments = readFileSync(
      join(REPO_ROOT, 'src/hooks/revalidateRedirects.ts'),
      'utf8',
    )
      .split('\n')
      .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
      .flatMap((line) => {
        const call = /\brevalidateTag\(\s*([^,)]+)/.exec(line)
        return call ? [call[1].trim()] : []
      })

    expect(firstArguments).toEqual(['CMS_TAGS.redirects'])
  })
})

/**
 * Directive-kind invariant (#118).
 *
 * The tag vocabulary above says WHICH cache entry a purge targets. This block
 * pins WHICH CACHE TIER that entry lives in, which is what decides whether the
 * purge is even capable of reaching it:
 *
 * - plain `'use cache'` resolves to the built-in handler — a per-process
 *   in-memory LRU whose tag state is a module-level `Map`, so
 *   `revalidateTag(tag, { expire: 0 })` issued in the Payload admin's lambda
 *   purges that one instance and no other. That is the #118 root cause.
 * - `'use cache: remote'` resolves to the platform's shared handler (Vercel
 *   Runtime Cache), which every instance in the region reads and writes, so
 *   the same purge reaches the entry a different instance is serving from.
 *
 * Two reads deliberately stay on the in-memory tier because their payloads sit
 * at or over the Runtime Cache's 2 MB per-item ceiling — see the TSDoc at each
 * site for the measured sizes. Recording them here is the point: a future edit
 * cannot silently drop a repo back onto the broken tier, and cannot quietly
 * promote an oversized read onto a tier that would reject its writes.
 *
 * Source-scan rather than runtime, because the directive is erased by the time
 * the function runs, and because three of the converted scopes
 * (`getPublishedPostBySlug`, `getPublishedPageBySlug`, `isArticleScheduledFuture`)
 * are module-private and unreachable from a test import.
 */
const SRC_ROOT = join(REPO_ROOT, 'src')

/** `'use cache'` / `'use cache: remote'` on a line of its own — never in prose. */
const DIRECTIVE = /^\s*'use cache(?:: ?(\w+))?'$/
const DECLARATION = /(?:const|function)\s+([A-Za-z0-9_]+)/

type DirectiveKind = 'default' | 'remote'

function scanUseCacheDirectives(): Record<string, DirectiveKind> {
  const found: Record<string, DirectiveKind> = {}
  const entries = readdirSync(SRC_ROOT, {
    recursive: true,
    withFileTypes: true,
  })

  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!/\.tsx?$/.test(entry.name)) continue
    if (/\.(test|stories)\.tsx?$/.test(entry.name)) continue

    const absolute = join(entry.parentPath, entry.name)
    const relative = absolute.slice(REPO_ROOT.length + 1).replace(/\\/g, '/')
    const lines = readFileSync(absolute, 'utf8').split('\n')

    lines.forEach((line, index) => {
      const directive = DIRECTIVE.exec(line)
      if (!directive) return
      let owner = '<unknown>'
      for (let i = index - 1; i >= 0; i--) {
        const declaration = DECLARATION.exec(lines[i])
        if (declaration) {
          owner = declaration[1]
          break
        }
      }
      found[`${relative}#${owner}`] = (directive[1] ??
        'default') as DirectiveKind
    })
  }

  return found
}

/**
 * Every `'use cache'` scope in `src/`, and the tier it must live on. Adding a
 * cached read means adding a line here — deliberately, with the 2 MB Runtime
 * Cache item ceiling in mind.
 */
const EXPECTED_DIRECTIVE_KINDS: Record<string, DirectiveKind> = {
  // The CMS reader layer: small, tag-purged, must cross instances (#118).
  'src/lib/articles.ts#getListedArticles': 'remote',
  // bpOS snapshot (#568): post bodies are cached one per entry so no single
  // item nears the 2 MB ceiling; the rest of the snapshot carries no post bodies.
  'src/lib/bpos/snapshot.ts#getPublicPostContent': 'remote',
  'src/lib/bpos/snapshot.ts#getSnapshotWithoutBodies': 'remote',
  'src/lib/cms/articlesRepo.ts#getPostRollupByCategory': 'remote',
  'src/lib/cms/articlesRepo.ts#getPostRollupByPlacement': 'remote',
  'src/lib/cms/articlesRepo.ts#getRelatedArticleSummaries': 'remote',
  'src/lib/cms/articlesRepo.ts#getTopicSectionPaths': 'remote',
  'src/lib/cms/articlesRepo.ts#isArticleScheduledFuture': 'remote',
  'src/lib/cms/authorsRepo.ts#getCmsAuthors': 'remote',
  'src/lib/cms/consentRepo.ts#getCmsConsentConfig': 'remote',
  'src/lib/cms/footerRepo.ts#getCmsFooterLinks': 'remote',
  'src/lib/cms/identityRepo.ts#getCmsIdentity': 'remote',
  'src/lib/cms/layoutsRepo.ts#getPageLayoutBySlug': 'remote',
  'src/lib/cms/layoutsRepo.ts#getPostLayoutBySlug': 'remote',
  'src/lib/cms/navigationRepo.ts#getCmsNavigation': 'remote',
  'src/lib/cms/pagesRepo.ts#getAncestorPages': 'remote',
  'src/lib/cms/pagesRepo.ts#getCmsPageByPath': 'remote',
  'src/lib/cms/pagesRepo.ts#getPublishedPageByPath': 'remote',
  'src/lib/cms/pagesRepo.ts#getPublishedPagePaths': 'remote',
  'src/lib/cms/projectsRepo.ts#getCmsProjects': 'remote',
  'src/lib/cms/projectsRepo.ts#getCmsProjectBySlug': 'remote',
  'src/lib/cms/projectsRepo.ts#getCmsProjectCaseStudies': 'remote',
  'src/lib/cms/redirectsRepo.ts#getCmsRedirects': 'remote',
  'src/lib/cms/siteSettingsRepo.ts#getCmsSiteSettings': 'remote',
  'src/lib/cms/techRepo.ts#getCmsTech': 'remote',
  'src/lib/cms/usesRepo.ts#getCmsUses': 'remote',
  'src/lib/cms/workHistoryRepo.ts#getCmsWorkHistory': 'remote',
  'src/lib/content/posts.ts#getPublishedPostByPath': 'remote',
  'src/lib/content/posts.ts#getPublishedPostBySlug': 'remote',
  'src/lib/content/posts.ts#getPublishedPostPaths': 'remote',
  'src/lib/content/posts.ts#getPublishedPostSlugs': 'remote',
  'src/lib/content/posts.ts#getPublishedPostSummaries': 'remote',

  // Documented exceptions — oversized payloads that the 2 MB Runtime Cache
  // item ceiling excludes. They keep the in-memory tier and its instance-local
  // purge; shrinking the search-index read is what would let them convert.
  'src/lib/articles.ts#getSearchArticles': 'default',
  'src/lib/content/posts.ts#getPublishedPosts': 'default',
  'src/app/api/search/route.ts#getPersistedSearchPayload': 'default',

  // Not a CMS read: no admin purge exists for it, so TTL is already its only
  // freshness driver and the shared tier would buy nothing.
  'src/lib/tech/githubSignals.ts#getCachedTechSignalsIndex': 'default',
}

describe("'use cache' directive kind (#118)", () => {
  it('pins every cached scope to its intended cache tier', () => {
    expect(scanUseCacheDirectives()).toEqual(EXPECTED_DIRECTIVE_KINDS)
  })

  it('keeps every CMS repo read on the shared remote tier', () => {
    const onDefaultTier = Object.entries(scanUseCacheDirectives())
      .filter(([key]) => key.startsWith('src/lib/cms/'))
      .filter(([, kind]) => kind !== 'remote')

    expect(onDefaultTier).toEqual([])
  })
})
