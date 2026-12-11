import { cacheLife, cacheTag } from 'next/cache'
import { getPayload } from 'payload'

import configPromise from '@payload-config'
import { publicPathFor } from '@/fields/slug/slugPaths'
import { hasCaseStudy } from '@/lib/content/hasVisibleContent'
import { CMS_TAGS } from '@/lib/cms/cache'
import { mediaUrl } from '@/lib/cms/mediaUrl'
import type {
  CmsEntityItem,
  CmsLinkItem,
  CmsProjectCaseStudy,
  CmsProjectSummary,
} from '@/lib/cms/types'
import type { Project } from '@/payload-types'

/** Whether a project has a case study (#582); the rule lives with its text test. */
export { hasCaseStudy }

/**
 * A link's hostname, or the link itself when it has none to parse.
 *
 * @remarks `link` is free text, so a relative or malformed value must not
 * throw: that would take down the `/projects` grid and the case-study page
 * along with it.
 */
const hostnameOf = (href: string): string => {
  try {
    return new URL(href).hostname || href
  } catch {
    return href
  }
}

/** The project's live link, labelled by its hostname unless an editor set one. */
const projectLink = (
  project: Pick<Project, 'link' | 'linkLabel'>,
): CmsLinkItem | undefined =>
  project.link
    ? {
        href: project.link,
        label: project.linkLabel || hostnameOf(project.link),
      }
    : undefined

/** The names of a project's technologies, deduplicated, in stored order. */
const techLabelsOf = (project: Pick<Project, 'tech'>): string[] =>
  Array.from(
    new Set(
      project.tech?.flatMap((technology) =>
        typeof technology === 'object' && technology?.name
          ? [technology.name]
          : [],
      ),
    ),
  )

/**
 * Projects from the Payload `projects` collection (was Notion in v3),
 * mapped to the v3 `CmsEntityItem` shape the /projects page renders.
 *
 * @remarks `'use cache: remote'` so a `projects` tag purge reaches every
 * serverless instance, not only the one that ran the hook (#118). A tech
 * rename or deletion also invalidates cached project labels. Published only
 * (#581): the access rule already limits an anonymous read to published
 * projects, and the `where` says so again at the read. A project with a case
 * study carries `href`, its `/projects/<slug>` page (#582), which its card
 * links to instead of the live site.
 * @returns `null` when no project is published.
 */
export const getCmsProjects = async (): Promise<CmsEntityItem[] | null> => {
  'use cache: remote'
  cacheTag(CMS_TAGS.projects, CMS_TAGS.tech)
  cacheLife('cmsContent')
  const payload = await getPayload({ config: configPromise })
  const { docs } = await payload.find({
    collection: 'projects',
    depth: 1,
    limit: 0,
    overrideAccess: false,
    pagination: false,
    sort: 'sortOrder',
    where: { _status: { equals: 'published' } },
  })
  if (!docs.length) return null
  return docs.map((p, index) => ({
    slug: p.slug || String(p.id),
    name: p.title,
    description: p.description || '',
    logo: mediaUrl(p.logo),
    link: projectLink(p),
    ...(hasCaseStudy(p)
      ? { href: publicPathFor('projects', p) ?? undefined }
      : {}),
    techLabels: techLabelsOf(p),
    order: index,
    updatedAt: p.updatedAt,
  }))
}

/**
 * One published project's case study, for `/projects/<slug>` (#582).
 *
 * @param slug - The project's slug, from the URL.
 * @returns The case study, or `null` when no published project has this slug
 *   or the project has no case study. The route 404s on `null`.
 *
 * @remarks Cached like {@link getCmsProjects} and purged by the same tags, so
 * an unpublish or an emptied case study drops the page on the next request
 * (the project hooks also purge its path). The read is anonymous, so a draft
 * project is never returned.
 *
 * It also carries `posts` and `pages`: the case study's internal links are
 * populated at `depth: 1`, so withdrawing a linked article must re-read it
 * (`docs/ARCHITECTURE.md` § Caching, #359). Media edits purge those two tags
 * as well, which is what refreshes the cover's URL and alt text here.
 */
export const getCmsProjectBySlug = async (
  slug: string,
): Promise<CmsProjectCaseStudy | null> => {
  'use cache: remote'
  cacheTag(CMS_TAGS.projects, CMS_TAGS.tech, CMS_TAGS.articles, CMS_TAGS.pages)
  cacheLife('cmsContent')
  if (!slug) return null
  const payload = await getPayload({ config: configPromise })
  const { docs } = await payload.find({
    collection: 'projects',
    depth: 1,
    limit: 1,
    overrideAccess: false,
    pagination: false,
    where: {
      and: [{ slug: { equals: slug } }, { _status: { equals: 'published' } }],
    },
  })
  const project = docs[0]
  if (!project || !hasCaseStudy(project)) return null
  const cover =
    project.coverImage && typeof project.coverImage === 'object'
      ? project.coverImage
      : null
  return {
    slug: project.slug as string,
    title: project.title,
    description: project.description || '',
    caseStudy: project.caseStudy,
    ...(cover?.url
      ? {
          coverImage: {
            url: cover.url,
            alt: cover.alt,
            width: cover.width ?? undefined,
            height: cover.height ?? undefined,
          },
        }
      : {}),
    logo: mediaUrl(project.logo),
    link: projectLink(project),
    repository: project.repository || undefined,
    techLabels: techLabelsOf(project),
    year: project.year ?? undefined,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  }
}

/**
 * Every published project with a case study, in `/projects` order, for the
 * route's static params, the sitemap and `llms.txt` (#582).
 *
 * @returns The projects' slugs, titles, descriptions and dates; empty when
 *   none has a case study.
 */
export const getCmsProjectCaseStudies = async (): Promise<
  CmsProjectSummary[]
> => {
  'use cache: remote'
  cacheTag(CMS_TAGS.projects)
  cacheLife('cmsContent')
  const payload = await getPayload({ config: configPromise })
  const { docs } = await payload.find({
    collection: 'projects',
    depth: 0,
    limit: 0,
    overrideAccess: false,
    pagination: false,
    select: {
      caseStudy: true,
      description: true,
      slug: true,
      title: true,
      updatedAt: true,
    },
    sort: 'sortOrder',
    where: { _status: { equals: 'published' } },
  })
  return docs.flatMap((project) =>
    hasCaseStudy(project)
      ? [
          {
            slug: project.slug as string,
            title: project.title,
            description: project.description || '',
            updatedAt: project.updatedAt,
          },
        ]
      : [],
  )
}
