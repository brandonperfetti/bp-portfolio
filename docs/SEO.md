# SEO

## Metadata

- Per-page `generateMetadata` merges Payload data with defaults:
  `buildPageMetadata` (`src/lib/cms/pageMetadata.ts`) for CMS pages, article
  metadata from the plugin-seo `meta` group (title/description/image) with
  excerpt fallback.
- Canonical URL source of truth: `SiteSettings.canonicalUrl` when set, else
  `NEXT_PUBLIC_SITE_URL` (`src/lib/seo/canonical.ts` — tested).
- plugin-seo generation: title `{title} - Brandon Perfetti`; post URLs are
  prefixed `/articles`.

### Which title wins, and whether the site name is appended (#176)

The root layout (`src/app/(frontend)/layout.tsx`) sets
`title.template = "%s - <siteName>"`, so anything returned as a plain string
gets ` - Brandon Perfetti` appended.

- **An authored SEO title is FINAL.** When an editor fills the `meta.title`
  field on a page (or an article), that exact string is the `<title>` — nothing
  is appended. If you want the site name in it, type it in. This is
  `title: { absolute: … }` in `buildPageMetadata` and in the articles route.
  The same rule applies to **CMS-composed pages served by the `[...segments]`
  catch-all** (`/work/<slug>` and any future section page): since #491 that
  route calls `buildPageMetadata` too, so its pages also carry their own
  Open Graph and Twitter title, description and image, and an `og:url` equal to
  the canonical, instead of inheriting the layout's and previewing as the
  homepage. The description is the SEO description, else the subtitle; a page
  with neither emits none.
- **No SEO title ⇒ the route's own title, plus the suffix.** The fallback
  (`Home`, `About`, …) is a bare route name, so the template applies and the
  tab reads `About - Brandon Perfetti`.
- **`openGraph.title` / `twitter.title` never take the template**, in either
  case; they are always the exact string.

Practical consequence for editors: an SEO title that already contains
"Brandon Perfetti" no longer ships it twice. Keep authored titles under ~60
characters — that is where search engines truncate, and the duplicate suffix
used to consume the part you wrote to be the differentiator.

### Tab icons — the site favicon, and Corvus's own (#574)

The `(frontend)` root layout sets the site's tab and home-screen icons from
`SITE_ICONS` (`src/lib/seo/icons.ts`): `/favicon.ico` (`sizes="48x48"`, its
largest entry; it also holds 16 and 32 px), the 32 and 16 px PNG favicons and
the apple-touch-icon. Every `(frontend)` route inherits that set unless it sets
`icons` itself, and only `/corvus` does: its `generateMetadata` sets
`icons: CORVUS_ICONS`, the Corvus mark (the `/projects` card's logo) at 32 and
16 px, plus its own apple-touch-icon. The manifest and PWA icons
(`src/app/manifest.ts`) stay the site's on every route, and the icon change
leaves each route's Open Graph image as it was.

The Payload admin (`/admin/**`) is outside that layout: `(payload)` has its own
root layout, so it never gets `SITE_ICONS`. Its icons are Payload's two default
PNG favicons, from `generatePageMetadata`, with the site ICO put first by
`withSiteFavicon`, which wraps `generateMetadata` in
`src/app/(payload)/admin/[[...segments]]/page.tsx` and `not-found.tsx`. That is
the set the admin had while the ICO was a file convention; if Payload
re-scaffolds either file, its `page.test.ts` fails until the wrapper is back.

- **A route's `icons` replaces the whole set.** Next merges metadata from
  nested segments shallowly, so a page that sets `icons` drops every site icon,
  and one that sets none inherits them all. Set it only to give a route its own
  identity, and list every size it needs.
- **The site `favicon.ico` lives in `public/`, not in `src/app/`.** Next's
  `app/favicon.ico` file convention prepends the ICO to every route's icons
  after the merge, whatever the page sets (measured on Next 16.4.6). Left
  there, `/corvus` would also carry the site ICO and the browser could show
  either. Listed in `SITE_ICONS`, it is replaceable, and `/favicon.ico` is
  still the same URL. `src/lib/seo/icons.test.ts` fails if `src/app/favicon.ico`
  comes back.
- **The Corvus PNGs are generated.** The master is the vector
  `public/assets/favicons/corvus/corvus-mark.svg`; `pnpm icons:corvus`
  (`scripts/generate-corvus-icons.mjs`, sharp) writes the 16, 32 and 180 px
  PNGs beside it. Edit the SVG, re-run, commit both;
  `scripts/generate-corvus-icons.test.ts` fails while the PNGs are stale, and
  keeps the SVG free of rasters, fonts, scripts and external references.
- **Proof:** unit tests pin the layout's, `/corvus`'s and the admin's `icons`
  and that `/articles` sets none; `e2e/route-icons.spec.ts` reads the rendered
  `<head>` links, same-origin only, on `/corvus`, `/`, `/projects`, a seeded
  article and `/admin/login`.

## Structured data

`src/lib/seo/jsonLd.ts` + `structuredData.ts` emit Person/Article/WebSite
JSON-LD (identity from the `Identity` global), serialized via `toSafeJsonLd`
(XSS-safe). Article pages include author, dates, and canonical.

## Indexing surfaces

- `src/app/sitemap.ts` — static routes + published articles + published
  page-builder pages + published project case studies (#582), assembled **per request** (#209, fallback (b)). The
  route awaits `connection()` from `next/server` before any read, so the
  build does not prerender it and no cached route response exists. There is
  no `'use cache'` scope in the file. `[inference]`: the build is expected to
  report the route as dynamic (`ƒ`), as #209 measured locally for an uncached
  assembly, but no `next build` has measured this exact change. What stays
  cached is the three inner reads: `getPublishedPostSummaries` (through
  `getAllArticles`), `getPublishedPagePaths` and `getCmsProjectCaseStudies`
  (#582). All three are
  **`'use cache: remote'`** scopes tagged `posts` / `pages` / `projects` on
  `cacheLife('cmsContent')` (stale 300 s / revalidate 6 h / expire 24 h,
  `next.config.mjs`). On publish, unpublish and delete of a page, an
  article or a project, the Pages, Posts and Projects hooks purge those tags
  with `expire: 0`, so
  `[inference]` the next sitemap request reads the change. The hooks'
  `revalidatePath('/sitemap.xml')` stays, but with no cached route entry to
  expire it no longer changes what the route serves. The future-dated
  publish gate (`isFuturePublicationDate`) reads `Date.now()` per request, so
  a scheduled article joins the sitemap on the first request at or after its
  date, without a purge. `noindex` articles are never listed. `lastModified`
  comes from content (`updatedAt`, else the publication date), never from
  the request time.
  **Why the route cache went (#209).**
  `[measured, staging 2026-09-27 and prod 2026-09-28, #209 comments]` after
  a publish, `/sitemap.xml` kept serving an edge `HIT` whose `age` counted
  back to the first read after the deploy. That held for admin-UI and MCP
  writes alike. The hooks logged their revalidation, and runtime logs showed
  no `/sitemap.xml` function invocation. `[inference]` the stale layer was the
  route's cached response, so the earlier `'use cache: remote'` assembly beneath it
  (`getSitemapData`, wave 9) was never reached. Only a redeploy cleared it.
  That scope has been removed. Whether the platform's edge still caches the
  dynamic response is what #209's production check verifies: a post-publish
  read has to reach the function (a `MISS`, or a function log line) and list
  the new URL. The `posts-sitemap`/`pages-sitemap` tags deleted in wave 8
  stay deleted.
  **Verify freshness with `pnpm probe:freshness` (#294).** It publishes a
  throwaway `zz-freshness-probe-…` page (and, with `--article`, an article)
  through one write path, `--write-path rest` (the REST API `/admin` calls) or
  `mcp` (`POST /api/mcp`). It polls `/sitemap.xml` and the probe URL until the
  publish shows (inclusion) and, after warming the URL, until the unpublish
  shows: gone from the sitemap and a 404 (removal). It then deletes the probes
  in a `finally` when the create returned an ID. A missing ID leaves ownership
  unconfirmed and requires manual cleanup. The probe checks that the API returns
  nothing for the created IDs, no page, post or
  redirect matches the prefix, and the final `<loc>` pathnames, including
  duplicate counts, match the baseline.
  Each read's status, `x-vercel-cache`, `age`, `x-vercel-id` and probe presence
  goes to the console and to `reads.tsv`, with raw headers and bodies, in the
  `--evidence` directory. Exit codes: 0 PASS, 1 FAIL, 2 refused before any
  write, 3 cleanup incomplete. The target is local by default (a loopback
  `--base-url`); `--target staging` needs `--allow-staging-writes` and takes only
  `staging.brandonperfetti.com` or a non-`master` branch alias
  (`bp-portfolio-git-<branch>-sans-faux-studios.vercel.app`; a hash URL or the
  `master` alias can be production), and
  `--target production` needs `--allow-production-writes`. The article probe is
  opt-in, because a live article shows in the public `/feed.xml`. Credentials
  are script-only and per target (`CMS_PROBE_*_<TARGET>`, `.env.example`), from
  `.env.local`; a nonempty exported value wins over the file. Protected staging
  deployments, including the staging domain and branch aliases, need
  `VERCEL_AUTOMATION_BYPASS_SECRET`, which goes out as
  `x-vercel-protection-bypass`; only staging sends it, and production never
  reads it. Run it after a change to caching, the revalidation hooks,
  Next, Payload or the MCP plugin; it is not a CI step or a monitor. A local
  `pnpm dev` server does not cache like a deployment, so a local run proves
  the script and the purge order, not the edge: run it against
  `next build && next start`, then staging.
- `src/app/robots.ts` — **a recorded policy since 2026-09-27 (#221)**, pinned
  by `robots.test.ts`. One rule set for every crawler:
  `Disallow: /admin$`, `/admin/` and `/api/` — the Payload admin and the JSON
  and POST endpoints serve nothing a search engine should index. The admin
  renders `<meta name="robots" content="noindex, nofollow"/>` — Payload's
  default `admin.meta.robots`, not overridden in `src/payload.config.ts`
  (`[measured, 2026-09-27, local production build]`: `/admin/login` and
  `/admin` both answer 200 with it). `Disallow` is a crawl exclusion, not an
  index guarantee: while `/admin` is disallowed, crawlers never read that
  `noindex`, and a disallowed admin URL linked elsewhere could still be listed
  without content. The trade-off is kept on purpose (#221): there are no
  public links to admin URLs and crawl budget is the reason for the rule,
  whereas guaranteed deindexing would mean allowing `/admin` so the `noindex`
  is read. **Corrected 2026-09-27:** this paragraph earlier said guaranteed
  exclusion "would need a crawlable `noindex` response instead, which the
  admin does not emit today (`[measured, 2026-09-27]`: no `noindex` or
  `robots` in the `@payloadcms/next@3.88.0` dist)". Do not rely on it: the
  grep had no hits, but it searched the wrong package; the default lives in
  `payload`, and the rendered admin carries it. `Allow: /api/og/` and
  `/api/media/file/` are carved back out, because generated social cards
  (`og:image`, article JSON-LD `image`) and media bytes are served there.
  Precedence is the longest matching rule (RFC 9309), so the carve-outs
  win for their own subtree only. `/_next/` is **not** disallowed: Google
  renders pages with their JS and CSS, and a chunk showing up in Search
  Console's "crawled, not indexed" bucket is noise, not a defect. The
  patterns end in `/` (or `$`) so a prefix never blocks a page such as
  `/administration`. _Superseded 2026-09-27, kept for the trail:_ the
  2026-09-10 (#209) line here read "it allows crawling with no `Disallow` at
  all" — true of the code then (`[measured, prod robots.txt 2026-09-09]`), no
  longer of this tree.
- `/feed.xml` — RSS via `feed` from published posts.
- `/llms.txt` + `/llms-full.txt` — LLM discovery endpoints
  (`src/lib/llms/helpers.ts`): site map summary, and per-article metadata +
  summaries, plus a "Project Case Studies" section listing each published
  case study (`/projects/<slug>`, #582) when at least one exists — what they must never carry: `docs/SECURITY.md` § End-user
  authorization (Clerk).

Edit the shared description in Payload under Site Settings → Default SEO →
Description. The root metadata default, RSS channel, both llms introductions
and the bpOS snapshot’s `identity.summary` read that value. Payload Identity
supplies the snapshot’s name and job title.

## Paginated list views (`?page=N`)

`/articles`, `/projects`, `/tech` and `/uses` share one URL contract (#88):
`?page=N`, absent meaning page 1, composing with each surface's filter params
(see `docs/NAVIGATION.md` for the contract itself). It is implemented as
**client-side windowing over the already-fetched set** (option (b), decided
2026-08-28): the route still fetches the whole publish-safe collection and
renders one page of it in the browser. No data-fetch, cache-key or
rendering-profile change — the routes stay `○ Static` and serve one HTML
document for every `?page=N`. The server-side end state (per-param server
rendering, paged repo reads, per-page canonicals) is tracked as **#121** and is
deliberately not foreclosed here.

The calls that follow from option (b):

- **Canonical stays the bare URL for every paginated view.** Per-page
  self-referencing canonicals would advertise distinct documents the static
  route does not actually serve. `page=1` is never written into the URL (the
  control drops the param), so the first page has exactly one address. Per-page
  canonicals arrive with server rendering in #121.
- **Paginated list URLs stay out of the sitemap.** `src/app/sitemap.ts`
  continues to list detail routes, which already cover every piece of content;
  discovery never depends on crawling page 2. `rel="prev"`/`rel="next"` are
  emitted on the Previous/Next controls — dead as a Google signal, harmless and
  honest as markup.
- **ItemList JSON-LD stays capped at the first 50 items overall** — the
  `301a8f3` behavior, unchanged. #88 called either choice defensible; under
  option (b) a per-page ItemList would be wrong for every page but the first,
  because the same document is served for every `?page=N`. The choice is
  restated in a comment in `src/app/(frontend)/articles/page.tsx`.
- **List content requires client JS on _every_ page, page 1 included.** This
  bullet used to read "Page-2+", which understated the cost by a whole page.
  All four surfaces render their list from a client component that reads
  `useSearchParams()` under `<Suspense>` — `ArticlesExplorer`, `EntityGrid`
  (projects), `TechExplorer`, `UsesSections` — and that read makes Next bail
  out of prerendering the boundary, so the static HTML ships the fallback
  ("Loading articles…" and its siblings) rather than any cards at all. A
  crawler that never runs JS sees zero list items on `/articles`, not "the
  first 12". Option (b) did not introduce that; it inherited it from the
  `?page=N` read, which is exactly why the cost cannot be scoped to page 2 and
  up. Accepted for now, and the main reason #121 exists; mitigated because
  paginated URLs are non-canonical and unlisted, because the server-rendered
  ItemList JSON-LD still carries the first 50 articles' titles and canonical
  URLs in the HTML, and because every article stays independently reachable
  through its detail route, the feed and `llms.txt`.
  An article's editor-picked related articles (`relatedPosts`, #219) are a
  server-rendered link surface: each published, public pick is an `<a href>`
  in the article's static HTML, at the URL `publicPathFor` gives it.

## Rules

- Gated bodies in public payloads and feeds: `docs/SECURITY.md` § End-user
  authorization (Clerk).
- New public routes must be added to the sitemap and, when content-bearing,
  to llms.txt.
- Redirects for retired URLs go through plugin-redirects, not code.
