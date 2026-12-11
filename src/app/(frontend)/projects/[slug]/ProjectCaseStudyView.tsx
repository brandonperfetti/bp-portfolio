import type { Metadata } from 'next'

import { ArticleLayout } from '@/components/ArticleLayout'
import { ArticleBody } from '@/components/cms/ArticleBody'
import { GitHubIcon, LinkIcon } from '@/icons'
import { resolveArticleSocialImage } from '@/lib/cms/pageMetadata'
import type { CmsProjectCaseStudy, CmsSiteSettings } from '@/lib/cms/types'
import { lexicalToBlocks } from '@/lib/content/lexicalToBlocks'
import { getExternalLinkProps } from '@/lib/link-utils'
import { toSafeJsonLd } from '@/lib/seo/jsonLd'
import { getSiteUrl } from '@/lib/site'

/** The site's canonical origin, with no trailing slash. */
const canonicalBaseOf = (settings: CmsSiteSettings): string =>
  (settings.canonicalUrl || getSiteUrl()).replace(/\/+$/, '')

/** A project's canonical case-study URL. */
const canonicalUrlOf = (
  project: CmsProjectCaseStudy,
  settings: CmsSiteSettings,
): string => `${canonicalBaseOf(settings)}/projects/${project.slug}`

/**
 * The share image: the cover when there is one, else the generated card at
 * `/api/og/project/<slug>` when generated cards are on, else the site default.
 * The same rule an article follows with `ogImageMode` left on `auto`.
 */
const socialImageOf = (
  project: CmsProjectCaseStudy,
  settings: CmsSiteSettings,
): string | undefined => {
  const canonicalBase = canonicalBaseOf(settings)
  return resolveArticleSocialImage({
    articleImage: project.coverImage?.url,
    mode: undefined,
    generatedOgEnabled: settings.generatedOgEnabled,
    generatedImageUrl: `${canonicalBase}/api/og/project/${project.slug}`,
    openGraphImage: settings.openGraphImage,
    siteUrl: canonicalBase,
  })
}

/**
 * Metadata for a project's case-study page (#582).
 *
 * @param project - The published project, with its case study.
 * @param settings - Site settings, for the canonical origin and share image.
 * @returns Title, description, canonical URL, and Open Graph and Twitter cards.
 */
export function buildProjectMetadata(
  project: CmsProjectCaseStudy,
  settings: CmsSiteSettings,
): Metadata {
  const canonical = canonicalUrlOf(project, settings)
  const image = socialImageOf(project, settings)
  const description = project.description || undefined
  return {
    title: project.title,
    description,
    alternates: { canonical },
    openGraph: {
      type: 'article',
      title: project.title,
      description,
      url: canonical,
      images: image ? [{ url: image }] : undefined,
    },
    twitter: {
      card: image ? 'summary_large_image' : 'summary',
      title: project.title,
      description,
      images: image ? [image] : undefined,
    },
  }
}

/** `owner/repo` from a stored `https://github.com/<owner>/<repo>` address. */
const repositoryLabel = (repository: string): string =>
  repository.replace(/^https:\/\/github\.com\//, '')

/**
 * The project's links and stack, between the summary and the case study.
 *
 * @remarks `not-prose`: it sits inside the article's `Prose` wrapper and uses
 * the card grid's own link row and tag styles instead of body typography.
 */
function ProjectFacts({ project }: { project: CmsProjectCaseStudy }) {
  const hasLinks = Boolean(project.link || project.repository)
  if (!hasLinks && project.techLabels.length === 0) return null
  return (
    <div className="not-prose mt-8 space-y-4">
      {hasLinks ? (
        <ul role="list" className="flex flex-wrap gap-x-6 gap-y-3 text-sm">
          {project.link ? (
            <li>
              <a
                href={project.link.href}
                {...getExternalLinkProps(project.link.href)}
                className="group flex items-center font-medium text-zinc-600 transition hover:text-link-accent-hover dark:text-zinc-300"
              >
                <LinkIcon className="h-6 w-6 flex-none fill-current" />
                <span className="ml-2">{project.link.label}</span>
              </a>
            </li>
          ) : null}
          {project.repository ? (
            <li>
              <a
                href={project.repository}
                {...getExternalLinkProps(project.repository)}
                className="group flex items-center font-medium text-zinc-600 transition hover:text-link-accent-hover dark:text-zinc-300"
              >
                <GitHubIcon className="h-5 w-5 flex-none fill-current" />
                <span className="ml-2.5 wrap-anywhere">
                  {repositoryLabel(project.repository)}
                </span>
              </a>
            </li>
          ) : null}
        </ul>
      ) : null}
      {project.techLabels.length > 0 ? (
        <ul
          role="list"
          aria-label="Technology stack"
          className="flex flex-wrap gap-2 text-xs"
        >
          {project.techLabels.map((technology) => (
            <li
              key={technology}
              className="rounded-full bg-badge-accent-surface px-2 py-0.5 wrap-anywhere text-badge-accent"
            >
              {technology}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * A project's case study, at `/projects/<slug>` (#582).
 *
 * @remarks Renders through `ArticleLayout` and the article body pipeline
 * (`lexicalToBlocks` → `ArticleBody`), so the page has an article's
 * typography, light and dark styling and reduced-motion behaviour. A project
 * has no publication date, so the layout's date line is left off. The JSON-LD
 * describes the page as a `CreativeWork` about the project, inside the
 * Projects breadcrumb.
 *
 * @param project - The published project, with its case study.
 * @param settings - Site settings, for the canonical origin.
 */
export function ProjectCaseStudyView({
  project,
  settings,
}: {
  project: CmsProjectCaseStudy
  settings: CmsSiteSettings
}) {
  const canonicalBase = canonicalBaseOf(settings)
  const canonical = canonicalUrlOf(project, settings)
  const image = socialImageOf(project, settings)
  const sameAs = [project.link?.href, project.repository].filter(
    (url): url is string =>
      typeof url === 'string' && /^https?:\/\//i.test(url) && URL.canParse(url),
  )
  const workSchema = {
    '@context': 'https://schema.org',
    '@type': 'CreativeWork',
    name: project.title,
    description: project.description || undefined,
    url: canonical,
    mainEntityOfPage: canonical,
    image: image || undefined,
    dateCreated: project.createdAt || undefined,
    dateModified: project.updatedAt || undefined,
    keywords: project.techLabels.length
      ? project.techLabels.join(', ')
      : undefined,
    sameAs: sameAs.length ? sameAs : undefined,
    isPartOf: {
      '@type': 'WebSite',
      url: canonicalBase,
      name: settings.siteName,
    },
  }
  const breadcrumbSchema = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: canonicalBase },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Projects',
        item: `${canonicalBase}/projects`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: project.title,
        item: canonical,
      },
    ],
  }
  const blocks = lexicalToBlocks(project.caseStudy)

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: toSafeJsonLd(workSchema) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: toSafeJsonLd(breadcrumbSchema) }}
      />
      <ArticleLayout
        article={{
          title: project.title,
          image: project.coverImage?.url,
          imageAlt: project.coverImage?.alt,
        }}
      >
        {project.description ? (
          <p className="lead">{project.description}</p>
        ) : null}
        <ProjectFacts project={project} />
        <ArticleBody blocks={blocks} />
      </ArticleLayout>
    </>
  )
}
