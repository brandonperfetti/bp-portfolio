import { cacheLife, cacheTag } from 'next/cache'
import { getPayload, type Payload } from 'payload'

import configPromise from '@payload-config'
import { publicPathFor } from '@/fields/slug/slugPaths'
import { CMS_TAGS } from '@/lib/cms/cache'
import { isFuturePublicationDate } from '@/lib/date'
import { SITE_OWNER_NAME } from '@/lib/identity'
import { getSiteUrl, SITE_DESCRIPTION } from '@/lib/site'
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
 * @remarks One tag per projected collection and the Identity global, plus
 * `pages`: a post body's Lexical JSON can carry a populated internal link to a
 * page, so a page's publish or unpublish must purge it too (the cross-
 * collection rule in `docs/ARCHITECTURE.md` § Caching). Media and Tags edits
 * purge `posts` already, which reaches every image and tag title here.
 */
export const SNAPSHOT_CACHE_TAGS = [
  CMS_TAGS.identity,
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
    projects,
    caseStudies,
    workHistory,
    techStack,
    uses,
    posts,
    certs,
  ] = await Promise.all([
    payload.findGlobal({ slug: 'identity', depth: 1, overrideAccess: false }),
    readAll(payload, 'projects', 'sortOrder'),
    payload.find({
      collection: 'projects',
      depth: 0,
      limit: 0,
      overrideAccess: false,
      pagination: false,
      select: { caseStudy: true },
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
      { name: SITE_OWNER_NAME, summary: SITE_DESCRIPTION },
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

/** An anonymous, unpaged read of a whole collection in display order. */
const readAll = <
  T extends
    'projects' | 'work-history' | 'tech-stack' | 'uses' | 'certifications',
>(
  payload: Payload,
  collection: T,
  sort: string,
) =>
  payload.find({
    collection,
    depth: 1,
    limit: 0,
    overrideAccess: false,
    pagination: false,
    sort,
  })

/**
 * Each published post's visibility right now, read on every request.
 *
 * @remarks **Uncached on purpose.** The post list and each body are cached
 * until a purge lands, and Next lands it after the CMS save has answered
 * (`waitUntil`). In that window a warm body entry could still hold a post
 * that has just been gated or unpublished. This one small read, ids and
 * `access` only, decides on every request which posts appear and which may
 * carry a body. So gating and unpublishing take effect on the next response
 * whatever the purge timing, as `docs/SECURITY.md` requires of every surface
 * that emits article text.
 */
export async function readCurrentPostVisibility(
  payload: Payload,
): Promise<Map<number, Post['access']['visibility']>> {
  const { docs } = await payload.find({
    collection: 'posts',
    depth: 0,
    limit: 0,
    overrideAccess: false,
    pagination: false,
    select: { access: true },
    where: { _status: { equals: 'published' } },
  })
  return new Map(
    docs.map((doc) => [
      doc.id,
      doc.access?.visibility === 'public' ? 'public' : 'gated',
    ]),
  )
}

/**
 * The bpOS snapshot (#568), assembled from cached parts and one uncached
 * visibility read.
 *
 * @returns The whole `v1` projection; `generatedAt` is the assembly time.
 */
export async function getBposSnapshot(): Promise<BposSnapshotV1> {
  const [{ posts, ...rest }, visibility] = await Promise.all([
    getSnapshotWithoutBodies(),
    getPayload({ config: configPromise }).then(readCurrentPostVisibility),
  ])
  const ctx: ProjectionContext = { siteUrl: getSiteUrl() }
  // Outside the cache, so a scheduled post appears on the first request after
  // its time, not up to one cache lifetime later. The route has called
  // `connection()`, so reading the clock here is allowed. A post missing from
  // the current visibility map was unpublished or deleted since the list was
  // cached, and is left out.
  const live = posts.filter(
    ({ post }) =>
      visibility.has(post.id) &&
      !isFuturePublicationDate(post.publishedAt || post.createdAt || ''),
  )
  const projected = await Promise.all(
    live.map(async ({ post, path }): Promise<BposPost | null> => {
      const current = visibility.get(post.id) ?? 'gated'
      const content =
        current === 'public' ? await getPublicPostContent(post.id) : null
      return projectPost(
        { ...post, access: { ...post.access, visibility: current } },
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
