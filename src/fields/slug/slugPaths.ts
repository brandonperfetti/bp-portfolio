/**
 * The collections whose `slug` is a public URL segment, and the path prefix
 * each one is served under.
 *
 * @remarks `slugField()` is shared by Posts, Pages, Projects, Categories, Tags,
 * Authors, Certifications and Work History, but only these three are
 * slug-routed in `src/app/(frontend)`: `/articles/[slug]`, `/[...segments]`
 * and `/projects/[slug]` (#582). The others carry a slug for admin, API or
 * bpOS addressing and no public URL depends on it. Membership turns on the
 * slug freeze at publish (`enforceSlugFreeze`), the rename redirect
 * (`createPathRedirect`) and `publicPathFor`. Scoping that machinery to this
 * map keeps a taxonomy rename from paying for a URL contract it does not
 * have. It is also exactly the collection set `redirectsPlugin` is configured
 * for (`src/plugins/index.ts`), so a redirect row can always be written for a
 * freeze-protected rename.
 *
 * Projects (#582): `/projects/<slug>` serves only a published project with a
 * case study, and every other project slug 404s. A project without one is
 * still routed here, so its slug freezes at publish and a rename still leaves
 * a redirect: bpOS links to `/projects/<slug>` (#568), and a case study added
 * later must not break a link made earlier.
 */
export const SLUG_ROUTED_COLLECTIONS = {
  posts: '/articles',
  pages: '',
  projects: '/projects',
} as const

/** A collection slug that appears in a public URL. */
export type SlugRoutedCollection = keyof typeof SLUG_ROUTED_COLLECTIONS

/** Type guard for {@link SLUG_ROUTED_COLLECTIONS} membership. */
export const isSlugRoutedCollection = (
  collectionSlug: string,
): collectionSlug is SlugRoutedCollection =>
  Object.prototype.hasOwnProperty.call(SLUG_ROUTED_COLLECTIONS, collectionSlug)

/**
 * The slug-routed collections that store a computed `path` beside the slug.
 *
 * @remarks Pages always carry one and Posts carry one once placed under a
 * page (#153). Projects have no hierarchy and no `path` field, so a read that
 * selects `path` must not ask Projects for it.
 */
export const hasStoredPath = (
  collectionSlug: string,
): collectionSlug is 'pages' | 'posts' =>
  collectionSlug === 'pages' || collectionSlug === 'posts'

/**
 * The Pages slug that designates the site root — the document served at `/`.
 *
 * @remarks **The root-page contract (#148, Brandon 2026-09-02).** The root is a
 * designated page, not a slug with special meaning scattered through the code.
 * This module owns the designation and the `→ /` mapping; no other module
 * compares a slug to `'home'`. Two designations were considered:
 *
 * 1. **A reserved `home` slug** (chosen) — the root is whichever top-level
 *    Pages document carries this slug.
 * 2. **A `rootPage` relationship on the `site-settings` global** — the root is
 *    whichever document the global points at.
 *
 * (1) wins on four counts, all measured against the tree at `c973b54`:
 *
 * - **`publicPathFor` must stay synchronous and pure.** It is called from
 *   `beforeValidate`/`beforeChange` field hooks, from `CMSLink` during a server
 *   render, from `revalidatePage` inside an `afterChange` hook, and from unit
 *   tests with Payload never booted. A global pointer makes the root a *read*,
 *   which forces every one of those call sites to become async or to thread a
 *   resolved pointer through — the seam stops being a function and becomes a
 *   dependency.
 * - **The deploy layer already hard-codes this designation.** `next.config.mjs`
 *   carries a permanent `/home → /` redirect so the catch-all can never serve a
 *   second copy of the root. A global pointer would let an editor move the root
 *   to a document that redirect does not describe, silently producing two live
 *   URLs for one page — the exact failure #120 exists to prevent.
 * - **No data migration and no new failure mode.** The root already *is* the
 *   `home` Pages document; a pointer would need a backfill, and an unset or
 *   dangling pointer is a state in which the site has no root at all.
 * - **`site-settings` has no natural home for it.** Its fields are presentation
 *   and SEO defaults (`siteName`, `canonicalUrl`, `defaultSeo`, `socialLinks`,
 *   share/OG toggles); a routing pointer there would be the only structural
 *   field in a global about appearance.
 *
 * The cost of (1) is that the root's *slug* is load-bearing, which is why it is
 * named once here and read from here everywhere else.
 */
export const ROOT_PAGE_SLUG = 'home'

/**
 * As much of a document as {@link publicPathFor} needs to place it.
 *
 * @remarks Structurally typed rather than `Page | Post` so a `select`ed
 * projection (`{ slug: true, path: true }`), a form-state snapshot in the admin
 * UI, and a full document all satisfy it. Every member is `unknown` because
 * callers include hook payloads Payload types loosely.
 */
export type PathableDoc = {
  /** The document's own slug. */
  slug?: unknown
  /**
   * The computed, stored, root-relative path (no leading slash).
   *
   * Pages always carry one. Posts carry one **only when placed** under a
   * parent page (#153) — an unplaced post's `path` is NULL, which is what
   * keeps every existing article at `/articles/<slug>` byte for byte.
   */
  path?: unknown
}

/**
 * The public path a document is served at, or `null` when it has none.
 *
 * The single owner of "what is this document's URL" — the #120 redirect writer,
 * the not-found readers, the sitemap, `CMSLink`, the SEO plugin, the preview
 * builder and the revalidation hooks all resolve through here, so a path can
 * never be spelled two ways in two places (#132).
 *
 * @param collectionSlug - Payload collection slug (e.g. `posts`).
 * @param doc - The document, or any projection carrying `slug`/`path`.
 * @returns A site-relative path with a leading slash and no trailing slash
 *   (`/`, `/about`, `/work/brytecore`, `/articles/hello`), or `null`.
 *
 * @remarks The contract, case by case:
 *
 * | Case | Result |
 * |---|---|
 * | `pages`, resolved path is {@link ROOT_PAGE_SLUG} | `/` |
 * | `pages`, `path` set | `/` + `path` |
 * | `pages`, no `path` (pre-migration row, or a slug-only caller) | `/` + `slug` |
 * | `posts`, no `path` (unplaced — the default, and every migrated post) | `/articles/` + `slug` — the preserved v3 URL shape |
 * | `posts`, `path` set (placed under a page, #153) | `/` + `path` |
 * | a collection outside {@link SLUG_ROUTED_COLLECTIONS} | `null` |
 * | missing/empty `slug` **and** missing/empty `path` | `null` |
 *
 * Falling back from `path` to `slug` is what makes this safe to deploy ahead of
 * M1's backfill and safe to call with a slug-only projection: before hierarchy,
 * every page's path *is* its slug, so both branches agree.
 *
 * **The fallback is deliberately asymmetric.** Pages fall back from `path` to
 * `slug`; Posts do not. M1 backfilled every page's `path` to its `slug`, so for
 * a page the two spellings agree and the fallback only ever covers a row read
 * before that backfill. M2 writes **no** post backfill (#153): `path` is NULL
 * for an unplaced post and set only by a deliberate placement, so "has a path"
 * is precisely "has been placed". Giving Posts the same fallback would read
 * every unplaced article's slug as a top-level path and move the whole v3 URL
 * surface in one line.
 */
export const publicPathFor = (
  collectionSlug: string,
  doc: PathableDoc | null | undefined,
): string | null => {
  if (!isSlugRoutedCollection(collectionSlug)) return null

  const slug = typeof doc?.slug === 'string' && doc.slug ? doc.slug : null

  const path = typeof doc?.path === 'string' && doc.path ? doc.path : null

  if (collectionSlug === 'projects') {
    // No hierarchy: a project is served at its slug under `/projects`, and
    // never at a stored `path` (Projects have none).
    return slug ? `${SLUG_ROUTED_COLLECTIONS.projects}/${slug}` : null
  }

  if (collectionSlug === 'posts') {
    // A placed post is served at its own path, exactly like a page (#153). An
    // unplaced post has no `path` at all — NOT a path equal to its slug — which
    // is why this branch reads `path` rather than falling back through it: the
    // fallback would silently move every unplaced article from
    // `/articles/hello` to `/hello`.
    if (path) return `/${path}`
    return slug ? `${SLUG_ROUTED_COLLECTIONS.posts}/${slug}` : null
  }

  const resolved = path ?? slug
  if (!resolved) return null
  return resolved === ROOT_PAGE_SLUG ? '/' : `/${resolved}`
}

/**
 * The public path a document's slug is served at, or `null` when the collection
 * is not slug-routed or the slug is missing.
 *
 * @param collectionSlug - Payload collection slug (e.g. `posts`).
 * @param slug - The document's slug value.
 *
 * @remarks A thin wrapper over {@link publicPathFor} for callers that hold only
 * a slug. It is **not** a legacy alias with legacy behaviour: routing it through
 * the same function is what closed the vocabulary conflict #132 recorded, where
 * this function said `/home` while `revalidatePage` said `/`. Both now say `/`.
 * For a *placed* page the wrapper is necessarily wrong — a slug alone cannot
 * name `/work/brytecore` — so prefer {@link publicPathFor} wherever the document
 * is in hand.
 */
export const publicPathForSlug = (
  collectionSlug: string,
  slug: unknown,
): string | null => publicPathFor(collectionSlug, { slug })
