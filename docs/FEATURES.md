# Features

## Articles (`/articles`, `/articles/[slug]`)

- Payload Posts → `articlesRepo` → `ArticleLayout` + `ArticleBody`.
- Explorer: debounced search (`q`), topic filter (`topic`), URL-synced, `/`
  focuses search. Cards animate via shared motion tokens.
- Bodies are Lexical JSON converted by `lexicalToBlocks`; code blocks render
  through `CodeSnippet` (Prism), images through `next/image`.
- Gated posts (`access.visibility = 'gated'`) serve teaser-only to anonymous
  visitors — enforcement in the RSC via `canAccess`, not the client.
- Per-article "Use with AI" menu + JSON-LD + canonical URLs.
- Related articles (#219): the editor's `relatedPosts` picks render beneath
  the body as the stacked article cards, in the editor's order. Only published,
  public picks whose date has arrived show; nothing picked, or nothing
  showable, renders no section. There is no automatic fallback.
- Filter chips never navigate; when exactly one filter is active and it names a
  category with a published section home, the filter row offers a separate
  "View the ⟨X⟩ section →" link to it (#154). The lookup is by name, so a _tag_
  named exactly like a homed category offers the link too — deliberately: the
  reader filtered on that name and a section by that name exists, so offering it
  is right whichever pool the chip came from, and suppressing it would mean
  carrying each chip's provenance through the filter pool, the matcher and their
  tests (`ArticlesExplorer.tsx`, `sectionLink`).
- Section and topic landing pages roll up their own articles with the
  `postRollup` block — by category, or by placement — in a card grid, the
  stacked list, or a compact dated index (#152).

## Project case studies (`/projects/[slug]`)

- A published project with a case study is served at `/projects/<slug>`
  (#582): `getCmsProjectBySlug` → `ProjectCaseStudyView` → `ArticleLayout` +
  `ArticleBody`, with the description as a lead, then the live link,
  repository and tech badges. Every other slug 404s. A slug the project used
  to have redirects to the current one through the `redirects` collection.
- The case-study page, its project-card link, sitemap and LLM index entries,
  and Corvus citations require a slug and visible case-study text
  (`hasCaseStudy`).
  A published project can include `caseStudy` in the bpOS snapshot whenever
  it has visible text, even if its slug is empty.
- On `/projects`, a card links to its case study ("Read the case study") only
  when there is one; otherwise it still links out to the live site.
- Metadata: canonical, Open Graph article and Twitter card, plus CreativeWork
  and BreadcrumbList JSON-LD. The share image is chosen as an article's is
  (`resolveArticleSocialImage`): the cover, the generated card at
  `/api/og/project/<slug>`, or the site default, by the generated-OG setting.
- Publish, unpublish and edit purge the page's path (`revalidateProjectPath`),
  and a rename's old path too.

## Pages and sections (`/[...segments]`)

- A page gets a nested URL by pointing its **Parent** at another page —
  `/work/northwind`, `/tech/ai` — up to three levels deep, with no code and no
  deploy. The Slug sidebar shows the full path the page will be served at.
- A whole section can be drafted top-down: create `work`, then everything under
  it, and publish when the section is ready. Nothing about placement is
  refused while the documents are drafts.
- **Publishing is what checks the parent.** A page cannot be published while its
  parent is still a draft — the URL would sit under a path the site does not
  serve. The save is refused on the **Parent** field, naming the page to publish
  first (#180).
- **Unpublishing checks the other direction, and refuses rather than tidying.**
  A page cannot be unpublished while a page or a placed article below it is
  still published; the message names the topmost one and its URL. Nothing is
  taken offline on the editor's behalf — one gesture never unpublishes
  documents the editor did not name, and never one they would have to remember
  in order to undo.
- **Moving a live page checks the parent too.** Re-parenting an already-published
  page onto a draft one is refused by the same rule and the same message —
  publishing is not the only way a live URL can end up under a path the site
  does not serve.
- Between them, for everything saved through the admin or the API:
  **everything the site serves has a served parent.** That is what lets a
  section rename carry its whole subtree with a single redirect row.
- Renaming or re-parenting a published page moves its subtree in the same save
  and leaves one prefix redirect behind, so old links keep working (#150).

## Corvus chat (`/corvus`)

- Streaming chat over `/api/ai/chat` (Vercel AI SDK). Server-enforced persona
  prompt, Zod-validated payloads, Upstash rate limits + daily quota.
- Empty submit refocuses the composer (retained v3 nicety, e2e-covered).
- Evalite suites (`evals/`) cover persona, refusal, injection resistance.

## Command palette (⌘K / Ctrl+K)

- `src/components/search/CommandPalette.tsx` (cmdk): BM25-ranked article
  search over `/api/search` (plugin-search index, short-TTL cached),
  navigation, theme switch, copy-link, Ask Corvus.

## Tech-stack visualization (`/tech`, shared with `/uses`)

- `TechExplorer` + `TechCard`: category chips, proficiency chips, live GitHub
  activity badges (owner-wide scan, 6h cache), expandable scan evidence,
  A–Z / Most-active sort — all URL-synced (`q`, `category`, `sort`).
- Signals: `src/lib/integrations/github/techSignals.ts` (scan, ported from
  v3) + `src/lib/tech/githubSignals.ts` (cached index + name matching).
  Config: `GITHUB_OWNER`, `GITHUB_TOKEN`, `GITHUB_TECH_*` knobs. Unconfigured
  → badge-less render, never an error.

## Shader hero (home)

- shaders.com preset behind server-rendered hero text. Presets registry
  (`src/components/heros/presets.ts`): Northern Lights 2 (default dark),
  Drifting Lights 8, Static Noise 4 (light mode). Reduced-motion/no-WebGPU →
  static gradient; offscreen → canvas unmounts.

## Contact & newsletter

- `/api/contact` POST delivers contact-form email via Resend (migrated from
  SendGrid + renamed from `/api/sendgrid` 2026-08-10), with an explicit
  unchecked-by-default mailing-list opt-in checkbox. Clerk webhook
  (`/api/clerk/webhook`, svix verified) captures a sign-up's email as a
  Resend contact only when the sign-up ticked the same opt-in (#362), which
  sits inside the site's own sign-up form (#377; `docs/AUTH.md`).
  bpOS's Contact app may post to the same route from an origin listed in
  `BPOS_CONTACT_ALLOWED_ORIGINS` (#571; `docs/SECURITY.md`), through the
  same guards and into the same inbox.
- `/api/newsletter` POST is the Newsletter Signup block's form (#367; it
  replaces v3's `/api/mailinglist`). It is double opt-in (#411): a submit
  emails the address a sealed, three-day link to `/newsletter/confirm`, and
  only pressing Confirm there (`/api/newsletter/confirm`) adds it to the
  same Resend list, or sets a reader who unsubscribed back to subscribed
  (#407). A Resend failure answers a retryable 503 rather than "subscribed"
  (#409). Same guards as `/api/contact` on the submit (same-origin, per-IP
  rate limit, 503 on a limiter outage, Turnstile when configured); the
  confirm route has the rate limit and no Turnstile. Every capture path puts
  an existing contact in the segment (#406). Mechanism: `docs/AUTH.md`
  § Email capture.
- Both forms get their Turnstile token from `useTurnstileToken`, which
  fetches nothing from Cloudflare until the visitor focuses the form: the
  first focus of any field or the button loads the script once (#475,
  Brandon's #368 decision). A submit with nothing loaded yet starts the load
  itself. Corvus chat, when its protection is armed, still loads on mount.
  A submit made before the widget has loaded waits up to 5 s for it, and the
  whole check is bounded at 15 s from the press; one that times out sends
  nothing and announces "The spam check is taking longer than usual. Please try
  again in a moment." A slow script is not a failed one: the retry waits
  again, and a script that arrives late still serves it. A blocked or failed
  script still sends without a token, and the server decides (#405).

## bpOS snapshot

`GET /api/public/v1/snapshot` returns one read-only JSON projection for bpOS,
the macOS-style portfolio rebuild at https://bpos.brandonperfetti.com (#568).
bpOS reads it server-side at build time. It covers the identity, projects,
work history, tech stack, uses, published posts and published certifications.
The field list is the bpOS lead's, recorded on #568.

- **Public data only.** Every read is anonymous, so drafts are absent. A gated
  post keeps its summary, and its `content` is `null`.
- **Read-time contract.** It enforces what save-time validation leaves open:
  - a malformed certification `expiryDate` or `credentialUrl` becomes `null`;
  - a certification with no slug is left out (#566);
  - a case study with no visible text becomes `null` (#567).
  - work-history `highlights` are ordered strings, with `[]` when empty.
    bpOS can fall back to the existing `description` paragraph (#593).
- **Versioning.** `v1` changes only additively. A breaking change ships as `v2`
  beside it, and `v1` stays until bpOS has moved.
- **Caching.** The data is cached by tag and purged like every page. Each
  request checks every cached post against its current visibility and
  publication date, which decides whether it appears and whether it carries a
  body. So gating, unpublishing or re-dating a post into the future takes
  effect on the next response, even before the purge lands. That check can
  only remove a cached post: a newly published post appears when the purge
  lands. Displayed fields, such as a past date that moved, update when the
  purge lands too. The response tells shared caches not to keep
  it. There is no CORS.
- **Code.** The projection is `src/lib/bpos/projection.ts` and the reader
  `src/lib/bpos/snapshot.ts`. `projection.test.ts` pins every key and type.
- **Rebuilds (#569).** With the optional `BPOS_DEPLOY_HOOK_URL` set, a change
  readers see to a project, post, certification, the Identity global or Site
  Settings (whose default description is bpOS's summary) queues one call to
  bpOS's deploy hook: a publish, an unpublish, an edit to something
  published, or a published delete. A draft save or autosave queues
  nothing. Work history, tech stack, uses and tags have no drafts, so every
  save and delete of one queues the call; a tag queues it whether or not a
  published post carries it. A media replacement queues nothing. While a call
  waits, later changes add none, so a batch of edits, or one bulk edit or
  delete, makes one build. The
  scheduled-publishes run makes the call, so bpOS follows within about a
  quarter hour plus GitHub's delay. Code: `src/lib/jobs/bposDeploy.ts` and
  `src/hooks/queueBposDeployHook.ts`; running it: `docs/MAINTENANCE.md`
  § bpOS deploy.

## SEO surfaces

`sitemap.ts`, `robots.ts`, `feed.xml`, `llms.txt`, `llms-full.txt`, JSON-LD.
See `docs/SEO.md`.
