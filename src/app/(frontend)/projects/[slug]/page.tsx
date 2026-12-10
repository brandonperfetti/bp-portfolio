import type { Metadata } from 'next'
import { notFound, permanentRedirect, redirect } from 'next/navigation'

import { publicPathForSlug } from '@/fields/slug/slugPaths'
import { EMPTY_CMS_SENTINEL } from '@/lib/cms/emptyCmsSentinel'
import {
  getCmsProjectBySlug,
  getCmsProjectCaseStudies,
} from '@/lib/cms/projectsRepo'
import { getRedirectForPath } from '@/lib/cms/redirectsRepo'
import { getCmsSiteSettings } from '@/lib/cms/siteSettingsRepo'

import {
  ProjectCaseStudyView,
  buildProjectMetadata,
} from './ProjectCaseStudyView'

/**
 * [block], deliberately: the same decision, for the same reason, as
 * `/articles/[slug]` (#172).
 *
 * @remarks A slug outside the prerender set must be able to answer a real
 * 404 or a rename redirect as an HTTP status, which is only possible before
 * the response starts streaming, so `await params` stays outside
 * `<Suspense>`.
 */
export const instant = false

type PageProps = {
  params: Promise<{ slug: string }>
}

/**
 * Prerenders every published project with a case study.
 *
 * @remarks The sentinel keeps the build from failing on an empty CMS, as
 * `/articles/[slug]` does: Cache Components refuses a dynamic segment with no
 * params. It resolves to no project and 404s.
 */
export async function generateStaticParams() {
  const projects = await getCmsProjectCaseStudies()
  if (projects.length === 0) return [{ slug: EMPTY_CMS_SENTINEL }]
  return projects.map((project) => ({ slug: project.slug }))
}

/**
 * Metadata for a case-study page (#582).
 *
 * @remarks A slug with no case study gets `noindex` metadata. The page itself
 * then either redirects (a slug the project used to have) or 404s, so this
 * metadata is only ever read on the 404.
 *
 * @param props - The route props; `params.slug` is the project's slug.
 * @returns The page's metadata.
 */
export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { slug } = await params
  const [project, settings] = await Promise.all([
    getCmsProjectBySlug(slug),
    getCmsSiteSettings(),
  ])
  if (!project) {
    return {
      title: 'Project not found',
      robots: { index: false, follow: false },
    }
  }
  return buildProjectMetadata(project, settings)
}

/**
 * A published project's case study (#582).
 *
 * @remarks 404 for a draft project, a project with no case study, and an
 * unknown slug. Before the 404, a renamed project's old URL follows its
 * redirect row, which `createPathRedirect` wrote when the slug moved.
 */
export default async function ProjectCaseStudyPage({ params }: PageProps) {
  const { slug } = await params
  const [project, settings] = await Promise.all([
    getCmsProjectBySlug(slug),
    getCmsSiteSettings(),
  ])
  if (!project) {
    const from = publicPathForSlug('projects', slug)
    const match = from ? await getRedirectForPath(from) : null
    if (match?.permanent) permanentRedirect(match.destination)
    if (match) redirect(match.destination)
    notFound()
  }
  return <ProjectCaseStudyView project={project} settings={settings} />
}
