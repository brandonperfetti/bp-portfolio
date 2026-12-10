import { cacheLife, cacheTag } from 'next/cache'
import { getPayload, type Payload, type Where } from 'payload'

import configPromise from '@payload-config'
import { publicPathFor } from '@/fields/slug/slugPaths'
import { CMS_TAGS } from '@/lib/cms/cache'
import { getCmsSiteSettings } from '@/lib/cms/siteSettingsRepo'
import { isFuturePublicationDate } from '@/lib/date'
import { SITE_OWNER_NAME } from '@/lib/identity'
import { getSiteUrl } from '@/lib/site'
import type { Post } from '@/payload-types'

import {
  type BposPost,
  type BposSnapshotV1,
  type ProjectionContext,
  projectCertification,
  projectIdentity,
  projectPost,
  projectProject,
  projectTech,
  projectUse,
  projectWorkHistory,
} from './projection'

/**
 * Every cache tag the snapshot reads under.
 *
 * @remarks One tag per projected collection and both globals, plus
 * `pages`: a post body's Lexical JSON can carry a populated internal link to a
 * page, so a page's publish or unpublish must purge it too (the cross-
 * collection rule in `docs/ARCHITECTURE.md` § Caching). Media and Tags edits
 * purge `posts` already, which reaches every image and tag title here.
 */
export const SNAPSHOT_CACHE_TAGS = [
  CMS_TAGS.identity,
  CMS_TAGS.settings,
  CMS_TAGS.projects,
  CMS_TAGS.workHistory,
  CMS_TAGS.tech,
  CMS_TAGS.uses,
  CMS_TAGS.articles,
  CMS_TAGS.certifications,
  CMS_TAGS.pages,
] as const

/** Post fields the list read needs; `content` is read per post (below). */
const POST_LIST_SELECT = {
  title: true,
  slug: true,
  path: true,
  excerpt: true,
  publishedAt: true,
  createdAt: true,
  heroImage: true,
  tags: true,
  access: true,
} as const

/**
 * One public post's Lexical body as stored, or `null`.
 *
 * @remarks Its cached wrapper keeps a separate entry per post rather than one
 * snapshot-wide entry,
 * because the remote cache holds at most 2 MB per item and every body
 * together can pass that (the reason `/api/search` stays in-memory, #76). A
 * single body stays well under it. `'use cache: remote'` so a purge reaches
 * every serverless instance (#118).
 *
 * **`access` is selected with `content` on purpose.** The body's field-level
 * read rule looks at the row's `access.visibility` and treats a missing one as
 * public, so a `content`-only select would hand a gated body to an anonymous
 * read. With both selected, the rule sees the real visibility, and this
 * reader checks it again: a post made gated between the list read and this
 * one returns `null` here, whatever the list said.
 *
 * `depth: 0` keeps the Lexical JSON as stored, as the bpOS lead asked: no
 * populated media records or linked documents inside the body.
 */
export async function readPublicPostContent(
  payload: Payload,
  id: number,
): Promise<Post['content'] | null> {
  const { docs } = await payload.find({
    collection: 'posts',
    depth: 0,
    limit: 1,
    overrideAccess: false,
    pagination: false,
    select: { content: true, access: true },
    where: { id: { equals: id }, _status: { equals: 'published' } },
  })
  const doc = docs[0]
  return doc?.access?.visibility === 'public' ? (doc.content ?? null) : null
}

/** {@link readPublicPostContent}, cached per post under `posts` and `pages`. */
async function getPublicPostContent(
  id: number,
): Promise<Post['content'] | null> {
  'use cache: remote'
  cacheTag(CMS_TAGS.articles, CMS_TAGS.pages)
  cacheLife('cmsContent')
  const payload = await getPayload({ config: configPromise })
  return readPublicPostContent(payload, id)
}

/**
 * Everything in the snapshot except post bodies, cached under
 * {@link SNAPSHOT_CACHE_TAGS}.
 *
 * @remarks Every read is anonymous (`overrideAccess: false`), so drafts and
 * gated bodies are excluded by the same access rules as the site's REST API.
 * Case studies are read a second time at `depth: 0`, so their Lexical JSON is
 * the stored shape rather than one with populated media inside it. The
 * scheduled-date filter is not here: it reads the clock, and inside this cache
 * a post would appear up to one cache lifetime late ({@link getBposSnapshot}).
 * Exported for the test that pins that boundary.
 */
export async function getSnapshotWithoutBodies(): Promise<
  Omit<BposSnapshotV1, 'generatedAt' | 'posts'> & {
    posts: { post: Post; path: string }[]
  }
> {
  'use cache: remote'
  cacheTag(...SNAPSHOT_CACHE_TAGS)
  cacheLife('cmsContent')
  const payload = await getPayload({ config: configPromise })
  const ctx: ProjectionContext = { siteUrl: getSiteUrl() }
  const [
    identity,
    settings,
    projects,
    caseStudies,
    workHistory,
    techStack,
    uses,
    posts,
    certs,
  ] = await Promise.all([
    payload.findGlobal({ slug: 'identity', depth: 1, overrideAccess: false }),
    getCmsSiteSettings(),
    readAll(payload, 'projects', 'sortOrder', PUBLISHED),
    payload.find({
      collection: 'projects',
      depth: 0,
      limit: 0,
      overrideAccess: false,
      pagination: false,
      select: { caseStudy: true },
      where: PUBLISHED,
    }),
    readAll(payload, 'work-history', 'sortOrder'),
    readAll(payload, 'tech-stack', 'sortOrder'),
    readAll(payload, 'uses', 'sortOrder'),
    payload.find({
      collection: 'posts',
      depth: 1,
      limit: 0,
      overrideAccess: false,
      pagination: false,
      select: POST_LIST_SELECT,
      sort: '-publishedAt',
      where: { _status: { equals: 'published' } },
    }),
    readAll(payload, 'certifications', 'sortOrder'),
  ])
  const storedCaseStudy = new Map(
    caseStudies.docs.map((doc) => [doc.id, doc.caseStudy]),
  )
  return {
    version: 1,
    identity: projectIdentity(
      identity,
      { name: SITE_OWNER_NAME, summary: settings.siteDescription },
      ctx,
    ),
    projects: projects.docs.map((doc) =>
      projectProject(
        { ...doc, caseStudy: storedCaseStudy.get(doc.id) ?? null },
        ctx,
      ),
    ),
    workHistory: workHistory.docs.map((doc) => projectWorkHistory(doc, ctx)),
    techStack: techStack.docs.map((doc) => projectTech(doc, ctx)),
    uses: uses.docs.map(projectUse),
    posts: (posts.docs as Post[])
      // A post with no public path (no slug) has no URL for bpOS to link to.
      .flatMap((post) => {
        const path = publicPathFor('posts', post)
        return path ? [{ post, path }] : []
      }),
    certifications: certs.docs.flatMap((doc) => {
      const cert = projectCertification(doc, ctx)
      return cert ? [cert] : []
    }),
  }
}

/**
 * Published documents only, said again at the read of a drafted collection.
 * The access rule already limits an anonymous read to them.
 */
const PUBLISHED: Where = { _status: { equals: 'published' } }

/** An anonymous, unpaged read of a whole collection in display order. */
const readAll = <
  T extends
    'projects' | 'work-history' | 'tech-stack' | 'uses' | 'certifications',
>(
  payload: Payload,
  collection: T,
  sort: string,
  where?: Where,
) =>
  payload.find({
    collection,
    depth: 1,
    limit: 0,
    overrideAccess: false,
    pagination: false,
    sort,
    ...(where ? { where } : {}),
  })

/** A published post's state right now, as the per-request read sees it. */
export interface CurrentPostState {
  visibility: Post['access']['visibility']
  /** `publishedAt`, else `createdAt`: the date the scheduled filter tests. */
  publicationDate: string
}

/**
 * Each published post's visibility and publication date right now, read on
 * every request.
 *
 * @remarks **Uncached on purpose.** The post list and each body are cached
 * until a purge lands, and Next lands it after the CMS save has answered
 * (`waitUntil`). In that window a warm entry could still hold a post that has
 * just been gated, unpublished or re-dated into the future. This one small
 * read (ids, `access` and the two dates) decides on every request which of
 * the cached posts appear and which may carry a body. It can only remove a
 * cached post: a newly published one appears when the purge lands. So gating and unpublishing take effect on
 * the next response whatever the purge timing, as `docs/SECURITY.md` requires
 * of every surface that emits article text. A post re-dated into the future
 * also drops out at once. A post moved between two past dates keeps its
 * cached `publishedAt` and list position until the purge lands, like every
 * other cached field.
 */
export async function readCurrentPostState(
  payload: Payload,
): Promise<Map<number, CurrentPostState>> {
  const { docs } = await payload.find({
    collection: 'posts',
    depth: 0,
    limit: 0,
    overrideAccess: false,
    pagination: false,
    select: { access: true, publishedAt: true, createdAt: true },
    where: { _status: { equals: 'published' } },
  })
  return new Map(
    docs.map((doc) => [
      doc.id,
      {
        visibility: doc.access?.visibility === 'public' ? 'public' : 'gated',
        publicationDate: doc.publishedAt || doc.createdAt || '',
      },
    ]),
  )
}

/**
 * The bpOS snapshot (#568), assembled from cached parts and one uncached
 * read of each post's current state.
 *
 * @returns The whole `v1` projection; `generatedAt` is the assembly time.
 */
export async function getBposSnapshot(): Promise<BposSnapshotV1> {
  const [{ posts, ...rest }, current] = await Promise.all([
    getSnapshotWithoutBodies(),
    getPayload({ config: configPromise }).then(readCurrentPostState),
  ])
  const ctx: ProjectionContext = { siteUrl: getSiteUrl() }
  // Outside the cache, so a scheduled post appears on the first request after
  // its time, not up to one cache lifetime later. The date is the current one,
  // not the cached one, so a post re-dated into the future drops out at once.
  // The route has called `connection()`, so reading the clock here is allowed.
  // A post missing from the current state was unpublished or deleted since the
  // list was cached, and is left out.
  const live = posts.filter(({ post }) => {
    const state = current.get(post.id)
    return (
      state !== undefined && !isFuturePublicationDate(state.publicationDate)
    )
  })
  const projected = await Promise.all(
    live.map(async ({ post, path }): Promise<BposPost | null> => {
      const visibility = current.get(post.id)?.visibility ?? 'gated'
      const content =
        visibility === 'public' ? await getPublicPostContent(post.id) : null
      return projectPost(
        { ...post, access: { ...post.access, visibility } },
        path,
        content,
        ctx,
      )
    }),
  )
  return {
    version: rest.version,
    generatedAt: new Date().toISOString(),
    identity: rest.identity,
    projects: rest.projects,
    workHistory: rest.workHistory,
    techStack: rest.techStack,
    uses: rest.uses,
    posts: projected.filter((post): post is BposPost => post !== null),
    certifications: rest.certifications,
  }
}
