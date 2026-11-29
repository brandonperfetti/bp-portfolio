import { ROOT_PAGE_SLUG } from '@/fields/slug/slugPaths'
import { heroSocialImageUrl } from '@/lib/cms/heroSocialImage'
import { mediaUrl } from '@/lib/cms/mediaUrl'
import type { CmsPageContent } from '@/lib/cms/types'
import type { Page } from '@/payload-types'

/**
 * A route path with one leading slash and no trailing one; the root is `/`.
 *
 * @param path - A route path, with or without its slashes.
 */
export function normalizePath(path: string) {
  if (!path || path === '/') {
    return '/'
  }
  const withLeadingSlash = path.startsWith('/') ? path : `/${path}`
  return withLeadingSlash.replace(/\/+$/, '')
}

/**
 * Project a Pages document onto the metadata shape the page builders read.
 *
 * @param page - The resolved Pages document, published or draft.
 * @param path - The route path the document was resolved at.
 *
 * @remarks Pure, and apart from `pagesRepo`, so a route that already holds the
 * document (the `[...segments]` catch-all, which may hold a Live Preview draft)
 * can build its metadata without a second, published-only read (#491).
 */
export function toCmsPageContent(page: Page, path: string): CmsPageContent {
  const routeKey = normalizePath(path)
  return {
    pageId: String(page.id),
    routeKey,
    slug: page.slug || routeKey.replace(/^\//, '') || ROOT_PAGE_SLUG,
    // Carried so URL builders (the generated-OG card) can address a placed page
    // at its real path rather than guessing from the slug (#148).
    path: page.path || undefined,
    title: page.title,
    subtitle: page.subtitle || page.meta?.description || undefined,
    seoTitle: page.meta?.title || undefined,
    seoDescription: page.meta?.description || undefined,
    // Only a `standard` hero renders an image, so only it seeds the OG
    // fallback — shader/blank/none pages fall through to the site default
    // rather than surfacing a hidden/stale hero image (see heroSocialImageUrl).
    heroImage: heroSocialImageUrl(page.hero),
    ogImage: mediaUrl(page.meta?.image),
    ogImageMode: page.ogImageMode ?? undefined,
    updatedAt: page.updatedAt,
    disableSharing: page.disableSharing ?? undefined,
    shareTargetsAdd: page.shareTargetsAdd ?? undefined,
    shareTargetsRemove: page.shareTargetsRemove ?? undefined,
  }
}
