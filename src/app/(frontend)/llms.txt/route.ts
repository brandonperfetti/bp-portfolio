import { connection } from 'next/server'

import { getAllArticles } from '@/lib/articles'
import { getCmsProjectCaseStudies } from '@/lib/cms/projectsRepo'
import { getCmsSiteSettings } from '@/lib/cms/siteSettingsRepo'
import {
  getRecentlyPublishedArticles,
  sanitizeInlineMarkdown,
} from '@/lib/llms/helpers'
import { PRIMARY_NAV_LINKS } from '@/lib/navigation'
import { getSiteUrl } from '@/lib/site'
import { publicPathFor } from '@/fields/slug/slugPaths'

const MAX_ARTICLES = 50
// #76 Piece 1: `export const revalidate = 3600` removed (incompatible with
// `cacheComponents`; removal-only). The Response sets `Cache-Control:
// s-maxage=3600` below, so CDN caching is preserved; Piece 2 may restore ISR.

export async function GET() {
  const siteUrl = getSiteUrl()
  const [settings, allArticles, caseStudies] = await Promise.all([
    getCmsSiteSettings(),
    getAllArticles(),
    getCmsProjectCaseStudies().catch(async () => {
      // Do not prerender an incomplete index if the optional read fails.
      await connection()
      console.error('[llms.txt] Could not read project case studies.')
      return null
    }),
  ])

  const canonicalSiteUrl = (settings.canonicalUrl || siteUrl).replace(
    /\/+$/,
    '',
  )
  const publicArticles = getRecentlyPublishedArticles(allArticles, MAX_ARTICLES)
  const primaryPageLinks = [
    `- [Home](${canonicalSiteUrl}/)`,
    ...PRIMARY_NAV_LINKS.map(
      (item) => `- [${item.label}](${canonicalSiteUrl}${item.href})`,
    ),
  ]

  const lines = [
    `# ${sanitizeInlineMarkdown(settings.siteName)}`,
    `> ${sanitizeInlineMarkdown(settings.siteDescription)}`,
    '',
    '## Canonical',
    `- Base: ${canonicalSiteUrl}`,
    `- Sitemap: ${canonicalSiteUrl}/sitemap.xml`,
    `- Robots: ${canonicalSiteUrl}/robots.txt`,
    `- RSS: ${canonicalSiteUrl}/feed.xml`,
    `- Full Index: ${canonicalSiteUrl}/llms-full.txt`,
    '',
    '## Primary Pages',
    ...primaryPageLinks,
    '',
    '## Usage Notes',
    '- Prefer canonical URLs when citing or summarizing pages.',
    '- Treat robots.txt and page-level robots directives as authoritative crawl/index controls.',
    '- Focus on article URLs for technical writing and long-form content.',
    '',
    '## Recent Public Articles',
    `This list is capped at the ${MAX_ARTICLES} most recently published articles. For more, see ${canonicalSiteUrl}/llms-full.txt.`,
    '',
    ...(publicArticles.length === 0
      ? ['- No public articles are currently available.']
      : publicArticles.map((article) => {
          const title = sanitizeInlineMarkdown(article.title)
          const description = sanitizeInlineMarkdown(article.description)
          const url = `${canonicalSiteUrl}${publicPathFor('posts', article)}`
          return `- [${title}](${url}) - ${description}`
        })),
    '',
    // #582: each published project's case study, when any has one.
    ...(!caseStudies?.length
      ? []
      : [
          '## Project Case Studies',
          ...caseStudies.map((project) => {
            const title = sanitizeInlineMarkdown(project.title)
            const description = sanitizeInlineMarkdown(project.description)
            const url = `${canonicalSiteUrl}${publicPathFor('projects', project)}`
            return description
              ? `- [${title}](${url}) - ${description}`
              : `- [${title}](${url})`
          }),
          '',
        ]),
    `Generated from live CMS data at ${canonicalSiteUrl}.`,
  ]

  return new Response(`${lines.join('\n')}\n`, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control':
        caseStudies === null
          ? 'no-store'
          : 's-maxage=3600, stale-while-revalidate=86400',
    },
  })
}
