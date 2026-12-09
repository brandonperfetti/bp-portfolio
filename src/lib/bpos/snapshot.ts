import { cacheLife, cacheTag } from 'next/cache'
import { getPayload, type Payload } from 'payload'

import configPromise from '@payload-config'
import { publicPathFor } from '@/fields/slug/slugPaths'
import { CMS_TAGS } from '@/lib/cms/cache'
import { isFuturePublicationDate } from '@/lib/date'
import {
  PERSON_IMAGE_URL,
  SITE_OWNER_JOB_TITLE,
  SITE_OWNER_NAME,
  SITE_OWNER_SOCIAL_LINKS,
} from '@/lib/identity'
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
 * One public post's Lexical body, cached on its own.
 *
 * @remarks A separate entry per post rather than one snapshot-wide entry,
 * because the remote cache holds at most 2 MB per item and every body
 * together can pass that (the reason `/api/search` stays in-memory, #76). A
 * single body stays well under it. `'use cache: remote'` so a purge reaches
 * every serverless instance (#118); a body is withheld from anonymous reads
 * of gated posts by its field-level access rule, and the caller only asks for
 * public posts anyway.
 */
async function getPublicPostContent(
  id: number,
): Promise<Post['content'] | null> {
  'use cache: remote'
  cacheTag(CMS_TAGS.articles, CMS_TAGS.pages)
  cacheLife('cmsContent')
  const payload = await getPayload({ config: configPromise })
  const { docs } = await payload.find({
    collection: 'posts',
    depth: 1,
    limit: 1,
    overrideAccess: false,
    pagination: false,
    select: { content: true },
    where: { id: { equals: id }, _status: { equals: 'published' } },
  })
  return docs[0]?.content ?? null
}

/**
 * Everything in the snapshot except post bodies, cached under
 * {@link SNAPSHOT_CACHE_TAGS}.
 *
 * @remarks Every read is anonymous (`overrideAccess: false`), so drafts and
 * gated bodies are excluded by the same access rules as the site's REST API.
 * `isFuturePublicationDate` reads the clock, so it runs inside this cache
 * scope, as `isArticleScheduledFuture` does for the article list.
 */
async function getSnapshotWithoutBodies(): Promise<
  Omit<BposSnapshotV1, 'generatedAt' | 'posts'> & {
    posts: { post: Post; path: string }[]
  }
> {
  'use cache: remote'
  cacheTag(...SNAPSHOT_CACHE_TAGS)
  cacheLife('cmsContent')
  const payload = await getPayload({ config: configPromise })
  const ctx: ProjectionContext = { siteUrl: getSiteUrl() }
  const [identity, projects, workHistory, techStack, uses, posts, certs] =
    await Promise.all([
      payload.findGlobal({ slug: 'identity', depth: 1, overrideAccess: false }),
      readAll(payload, 'projects', 'sortOrder'),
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
  return {
    version: 1,
    identity: projectIdentity(
      identity,
      {
        name: SITE_OWNER_NAME,
        jobTitle: SITE_OWNER_JOB_TITLE,
        imageUrl: PERSON_IMAGE_URL,
        sameAs: SITE_OWNER_SOCIAL_LINKS,
        summary: SITE_DESCRIPTION,
      },
      ctx,
    ),
    projects: projects.docs.map((doc) => projectProject(doc, ctx)),
    workHistory: workHistory.docs.map((doc) => projectWorkHistory(doc, ctx)),
    techStack: techStack.docs.map((doc) => projectTech(doc, ctx)),
    uses: uses.docs.map(projectUse),
    posts: (posts.docs as Post[])
      .filter(
        (post) =>
          !isFuturePublicationDate(post.publishedAt || post.createdAt || ''),
      )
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
 * The bpOS snapshot (#568), assembled from cached parts.
 *
 * @returns The whole `v1` projection; `generatedAt` is the assembly time.
 */
export async function getBposSnapshot(): Promise<BposSnapshotV1> {
  const { posts, ...rest } = await getSnapshotWithoutBodies()
  const ctx: ProjectionContext = { siteUrl: getSiteUrl() }
  const projected = await Promise.all(
    posts.map(async ({ post, path }): Promise<BposPost | null> => {
      const content =
        post.access?.visibility === 'gated'
          ? null
          : await getPublicPostContent(post.id)
      return projectPost(post, path, content, ctx)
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
