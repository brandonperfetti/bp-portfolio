# Payload CMS

Payload is the single source of truth for site content. Admin at `/admin`
(Payload's own Users auth — Clerk never guards the admin).

## Collections

- **Pages** — layout-builder pages served by the `/[...segments]` catch-all,
  resolved on a computed, unique, indexed `path`. See "Slugs and paths" below
  and `docs/NAVIGATION.md` for the hierarchy, the root-page contract and the
  reserved-first-segment rule.
- **Posts** — articles (`/articles/[slug]`, and `/<path>` through the
  `/[...segments]` catch-all once an article is _placed_ under a parent page —
  see `docs/NAVIGATION.md`, #153). Drafts + versions + autosave
  (100ms) + scheduled publish. Tabs: Content (excerpt, heroImage, Lexical
  content), Meta (relatedPosts, rendered beneath the article body since #219;
  categories, tags), SEO (plugin-seo fields).
  `access` group carries the gating model (`visibility`, dormant
  `requiredPlan`/`requiredFeature`). Hooks: `publishedAt` autofill,
  `populateAuthors`, `revalidatePost`.
  **Editor features must keep every node type the Notion migration emitted
  registered** — lists (ordered/unordered/check), blockquote, upload — plus
  blocks Banner/Code/MediaBlock. Removing one crashes every migrated article
  with minified Lexical error #17. Posts also carry an optional
  `layout` blocks field (the shared block library) rendered **below** the
  article body by `<CmsPostBlocks slug="…" />` — per-article CTAs, newsletter
  signups, FAQ sections. (Above-article is intentionally not offered: the
  hero/title own that space.)
- **Pages** — block-composed pages resolved by path. The block library lives
  in `src/blocks/library.ts` (`pageBuilderBlocks`) — one alphabetical list
  registered by every layout-capable surface (Pages + Posts), keeping the
  admin picker, `RenderBlocks`, and Storybook a 1:1 set. **Page builder:**
  any published page whose path isn't owned by a dedicated route renders at
  `/[...segments]` via `RenderHero` + `RenderBlocks`, resolved on the computed,
  unique, indexed `path` — compose new pages entirely in admin, no code or
  deploy, at any depth up to `PATH_MAX_DEPTH`. Two reservation sets guard that,
  and they are deliberately different (#148): `RESERVED_PAGE_SLUGS`
  (`src/lib/cms/pagesRepo.ts`) is the _emit/serve_ exclusion for one-segment
  paths a dedicated route already owns, and `CODE_OWNED_FIRST_SEGMENTS`
  (`src/fields/slug/documentPath.ts`) is the _save-time_ rejection for first
  segments nothing can ever render under. Each set's TSDoc holds the membership
  and the reasoning. **Hybrid routes:** five code-owned
  content routes — `/articles`, `/tech`, `/projects`, `/corvus`, `/uses` —
  also render their Pages doc's layout via `<CmsPageBlocks slug="…" />`
  (spacer-only layouts are treated as empty), so admin-composed sections can
  be appended to bespoke pages too. (`/` and `/about` instead render their
  whole Pages doc through the shared `RenderRhythmPage` seam — see below —
  and so are not in this set.)
  **Home (`/`):** since #42 the home route renders its Pages doc through the
  shared page-builder seam `src/heros/RenderRhythmPage.tsx` — the same
  draft-aware renderer the `/[...segments]` catch-all uses — so `photoStrip` is a
  normal layout block rendered inline by `RenderBlocks`, editable in admin like
  any other. The old hybrid mechanism (`photoStripImagesFromLayout` in
  `pagesRepo`, `<CmsPageBlocks slug="home" exclude={['photoStrip']} />`) is
  retired: there is no hero-slot gallery extraction and no exclusion.
- **Projects** have drafts since #581, like Certifications: no autosave,
  `drafts.validate` on, and `authenticatedOrPublished` reads, so a visitor,
  `/projects`, Corvus and the bpOS snapshot see published projects only. The
  migration published every existing project and gave each a version row,
  because the admin list reads the versions table only. The slug is unique
  and freezes at publish (§"Slugs and paths"). A draft save or unpublish
  needs a transaction: an unpublish deletes the project's Corvus rows inside
  it, and a draft save over a live project keeps them. **TechStack**
  (name/category/proficiency/logo/url/githubRepo),
  **Uses** (category-grouped tools), **Categories**, **Tags**, **Media**
  (Blob-backed), **Users** (admin operators).
- **`corvusChat`** (#217 phase 1, `[2026-09-11]`) puts the Corvus assistant on
  any page — including inside a `container` → `column`, which is the placement
  it was built for. Three fields: `variant` (`compact` 24rem / `sidebar` 32rem /
  `full` 44rem), an optional `heading` (the agent's name) and an optional
  `starterPrompt`. **Height comes from the variant, never from the viewport and
  never from an editor-entered number** — `CorvusChat`'s root is `h-full`, and
  against an auto-height grid item that resolves to `auto`, so without a frame
  the card grows unbounded and the conversation never becomes a scroll region
  (`[measured]` 367px empty → 1883px with 1500px of content, zero scroll owners;
  with the block, root is a flat 512px and `[data-slot='conversation']` owns the
  scroll). **The block carries `.corvus-surface` itself**, so a placed Corvus
  looks like Corvus wherever it lands rather than inheriting a skin the page
  builder never applies; the argument is recorded in
  `src/blocks/CorvusChat/variants.ts` and in the block's Storybook docs. The
  agent's name renders as an `h2` in both host contexts, so a page hosting the
  block keeps exactly one `<h1>`. `starterPrompt` **pre-fills the composer and
  nothing else** — it is the visitor's editable draft, it is sent only when they
  press send, and it travels as a `user` message. **Phase 2** (`[2026-11-25]`)
  gives the block its page: it sends the host document (`hostDoc`, a
  `{ collection, id }` reference) with each turn, and the server names that page
  in the prompt from the CMS (`docs/AI.md` § The host page). Nothing about it is
  an editor setting. The select carries an explicit `enumName`
  (`enum_corvus_chat_variant`) for the reason `ArticlesArchive/config.ts`
  records. Storage: four tables plus one enum
  (`20260911_152336_issue_217_corvus_chat_block`), the same four-table shape
  every block takes here — registering it for columns added none.
- **`postRollup`** (#152) is the block a section or topic landing page uses to
  show _its_ articles rather than the site's newest ones. `source` is
  `by-category` (published posts carrying the chosen topic — the one that works
  on day one) or `by-placement` (posts whose `parent` is the chosen page, #153).
  **A `by-placement` rollup with an empty `page` picker rolls up the hosting
  page's own placed articles** (#177) — #152's design, buildable once
  `RenderBlocks` began carrying the hosting document's collection and id
  (`BlockHostDocument` in `src/blocks/hostContext.ts`, threaded as a prop from
  `RenderRhythmPage` / `CmsPageBlocks` / `CmsPostBlocks`, never a `headers()`
  read, so a page carrying one stays prerenderable). A chosen page always
  overrides. **On a Post host the empty picker renders nothing**, because "the
  posts placed under the page this block is on" has no meaning under a post;
  a rollup on an article must pick a page explicitly.
  Its `grid` and `stacked` layouts render through `ArticlesArchiveView`, so
  there is one card vocabulary on the site; `compact-list` is its own dense,
  dated `<ul>`. Every select carries an explicit `enumName`
  (`enum_post_rollup_source` / `_sort` / `_layout`) for the reason
  `ArticlesArchive/config.ts` records — the block nests three levels deep and
  the generated identifier crowds Postgres's 63-character limit. An empty
  result, or an unset relationship, renders `null`.
- **Categories** carries an optional `sectionPage` relationship — "this topic
  has a home, and it's this Page" (#151). Opt-in by design: a topic without one
  stays a pure filter, and an unpublished or deleted target falls back to
  `/articles?topic=<title>` rather than linking at a 404 (`resolveTopicHref`,
  `src/lib/cms/topics.ts`). **It created no join table, and so needs no new RLS
  line** — a fact worth stating because the ticket that added it expected the
  opposite. Payload's Postgres adapter materialises a `_rels` table only for a
  relationship that is `hasMany` or polymorphic; `sectionPage` is single-valued
  and targets one collection, so it lands as `categories.section_page_id` with
  an index, like every other 1:1 relationship in this schema. `categories`
  itself pre-dates the #72 lockdown and already carries RLS, which adding a
  column cannot weaken — RLS is a table property, not a column one. The
  convention is unchanged for the next `hasMany` or polymorphic relationship on
  this collection: that one **does** create `categories_rels` and **does** owe
  the line in its own migration — see §"New-table RLS convention (#72)".
- **WorkHistory** carries a `unique` slug (#137) — an addressing key, not a
  route — and an optional `rolePage` (#552) for a row told on another row's
  Page; see §"Slug freeze" below.

**Cleared hero text is stored as `NULL`, never as an empty Lexical root
(#164).** A rich-text value whose `root.children` is `[]` is the one shape
Lexical refuses to load — `setEditorState` throws error #38 — so the admin
renders "Something went wrong: Minified Lexical error #38" in place of the
editor and the field can only be fixed by a DB write. The hero group's
`beforeChange` normaliser (`normalizeHeroByType`, `src/heros/`) therefore maps
an empty root to `null` on every save, for every hero type, on top of the
type-based clearing it already does; the predicate lives in
`src/lib/content/lexicalEmptyRoot.ts`. This applies to every collection that
mounts the shared `hero` group. Readers already tolerate `null` (a cleared hero
renders nothing), so `null` is the canonical stored form for "no hero text".

**Categories is labelled "Topics" in the admin — the slug stays `categories`
(#149).** The public surface has said "topics" for a long time: the chips on
`/articles`, the `?topic=` query param, `topics: string[]` on the read models.
Only the admin still said "Categories", and `labels: { singular: 'Topic',
plural: 'Topics' }` on the collection (plus `label: 'Topics'` on the Posts
relationship field) closes that gap with a presentation-only change. An actual
collection rename would cost a table migration with data-loss risk, a search
reindex, and renamed `categories` MCP tools that every agent calling them would
break on — and it would change no public string, because none of them say
"categories" today. So the standing rule is: **`categories` is the slug and the
field name; "Topic(s)" is what a human reads.** Code says `post.categories`;
admin, UI and prose say topics.

## Globals

`SiteSettings` (canonical URL, metadata defaults), `Navigation`, `Footer`
(footer-only links, rendered after the navigation: `docs/NAVIGATION.md`),
`Identity` (author/JSON-LD identity + the uploaded CV: `getCmsIdentity`
feeds `buildPersonSchema` and the Resume card's Download CV button; empty
fields fall back to the `src/lib/identity.ts` constants and the static
`/assets` PDF).

## Local API gotchas

Traps that have already cost a session. `AGENTS.md` names the first two in its
**Before you…** route for Local-API work, so read this before writing a script,
seed, test or MCP write.

- **Payload `find`: `limit: N` still caps the result even with
  `pagination: false`.** Only an effective limit of `0` is unlimited, and
  there are two ways to get it: pass `limit: 0`, or set `pagination: false`
  and leave `limit` out (the operation then defaults it to `0`; with
  pagination on it defaults to `10`). The adapter treats `0` as "no cap" and
  forces `pagination = false`. A `limit: 1000` meant as "everything" is a
  silent cap.
  `[source: payload collections/operations/find.js:71-72; @payloadcms/drizzle find/findMany.js:16-19,117 @ 3.88.0]`
- **Payload Local API: `draft: true` is not mirrored into `req.query`.**
  `createLocalReq` only ever writes `req.query.depth`
  (`createLocalReq.js:102-104`); `draft` and `autosave` travel in the
  operation's args object instead. So any hook keyed on reading
  `req.query.draft` / `req.query.autosave` **cannot see a Local-API draft
  save** and will take its non-draft branch. The admin UI and REST both carry
  `?draft=true` and are unaffected — this bites scripts, seeds, tests and MCP
  writes. A Local-API caller that needs a hook to see the draft passes it
  explicitly: `req: { query: { draft: 'true' } }`, or the hook reads the
  operation's own `draft` argument in `beforeOperation`, the one hook that runs
  before `beforeChange` and is handed it. Its `afterOperation` release must
  accept `'updateByID'`: Payload names a by-id update `'update'` going in and
  `'updateByID'` coming out. Worked cases: the `cascadePagePaths` docblock in
  `src/collections/Pages/hooks/pageHierarchy.ts`, and `recordDraftSaveIntent`
  in `src/hooks/draftSaveIntent.ts`, which the Pages unpublish guard reads to
  let a Local-API draft save through when it does not move the page (#197).
  `[source: payload 3.88.0; beforeOperation/afterOperation at 3.94.2]`
- **Post updates and deletes require an active request transaction, whoever
  writes; `disableTransaction: true` without one is refused.** The row lock that
  puts a post's saves, schedules and deletes in order holds only inside it
  (`src/access/postWrites.ts`).

## Database connections

A wait for a pooled connection ends with an error after
`DB_CONNECTION_TIMEOUT_MS` (`src/lib/db/poolWaits.ts`), in requests, migrations
and the build alike. It limits getting or opening a connection, never how long
a statement runs.

- `releaseOnFailedBegin` returns the connection of a transaction that could not
  begin, and logs a lost connection instead of leaving it an uncaught
  exception. When the adapter connects with `PAYLOAD_MIGRATING=true`, as
  `payload migrate` does, `stopOnLostConnection` takes its place, so that a lost
  connection stops the migration.
- `reportFailedCommits` (`src/lib/db/failedCommit.ts`) makes a save whose
  `COMMIT` failed an error, HTTP 503, where the adapter alone reports it as
  done (#504). The save may still have been stored, if the connection was lost
  before the answer, so the message asks the writer to reload and look.
- `afterConnect` installs it, and anything else that wraps the adapter: the
  guards in `src/access/guards.ts` too, in migrations as well.
  `payload migrate` never calls `onInit`.
  `evals/adapter-guards-integration.test.ts` counts the guards after a first
  connection, a retry and a reconnect.
- `releaseRequestTransaction` covers one Users operation over REST and GraphQL,
  which then holds one connection at a time. Others can still hold one while
  waiting for another, and end with the timeout's error.
- That operation is forgot-password, so its new token commits before the
  email is sent, and a failed send no longer rolls it back.
  `keepEarlierResetLink` (`src/collections/Users/hooks/`) then puts back an
  account's earlier unexpired token and expiry, so a link already sent keeps
  working (#505). It wraps that request's email send rather than holding a
  transaction through it; the restore is one conditional write. With no
  earlier link, the unsent token stays and the next request replaces it.
- `runScheduledPublishes` (`src/lib/jobs/scheduledPublishes.ts`) holds one for
  its lock while the job uses others. Only one run holds it at a time, and
  Postgres ends the transaction if it sits idle for two minutes.

`evals/pool-waits-integration.test.ts` and
`evals/failed-commit-integration.test.ts` pin these.

## Slugs and paths

Pattern in `src/fields/slug/`: text field + `slugLock` checkbox + `formatSlug`
hook + `enforceSlugFreeze` hook + admin component.

**`publicPathFor(collectionSlug, doc)` in `src/fields/slug/slugPaths.ts` is the
single owner of "what is this document's public URL."** Sitemap, canonical,
JSON-LD, RSS, `llms.txt`, `/api/search`, `CMSLink`, the SEO plugin's
`generateURL`, the admin preview builder, the redirect writer/reader and the
revalidation hooks all resolve through it. Never hand-build a public URL; if a
surface needs one, call this. `publicPathForSlug(collection, slug)` is a thin
wrapper for callers holding only a slug — correct for a top-level page and for
an unplaced post, and necessarily wrong for a placed document of either kind.
The admin slug sidebar shows the resolved full public path ("Served at
/work/northwind") so an editor can see what their edit will move (#120's
lesson, #148's fix).

**Pages carry a hierarchy** (#148): `parent` (self-referencing, optional,
top-level) and a computed, unique, indexed `path`. The root page is designated
by the reserved `home` slug (`ROOT_PAGE_SLUG`) and serves `/`.

**Posts carry an optional placement** (#153): the same two top-level fields,
`parent` (→ pages, single-valued, filtered to published non-root pages) and a
computed, unique, indexed `path`. Placement is **opt-in and defaults to unset**,
and that default is the whole design — M2 writes no backfill, so `path` is NULL
for every post that exists and `publicPathFor` answers `/articles/<slug>`
byte-for-byte. A post only leaves the archive when an editor picks a parent, and
`publicPathFor` then answers `/<path>`. Changing a published post's `parent`
needs **no slug unlock** (Brandon, D5) — it is a deliberate, visible act with an
obvious URL consequence, unlike the silent title-driven re-slug
`enforceSlugFreeze` exists for — and a placed post stays in `/articles`, the
feed and search, with every link pointing at the placed path (D6).

The rules Pages and Posts share — the depth cap, the code-owned first segments,
the parent-path composition and the cross-collection collision guard — live once
in `src/fields/slug/documentPath.ts`, because a page and a placed post compete
for the same URL namespace and a second copy of any of them is a second chance
for both to claim `/work/northwind`.

The contract lives in the code: field shapes and hook order in
`src/collections/Pages/index.ts` and `src/collections/Posts/index.ts`, what a
save rejects and why in `validatePageHierarchy`'s and `validatePostPlacement`'s
TSDoc, and the root-designation reasoning on `ROOT_PAGE_SLUG`.
`docs/NAVIGATION.md` covers the routing half.

**`slugLock: true` means "I do not hand-edit this slug"**, and that resolves
differently either side of first publish (#120):

- **Before first publish** the admin form derives the slug from the title on
  every edit: `SlugComponent` follows the title while `slugLock` is `true`
  and nothing is published [source: `src/fields/slug/SlugComponent.tsx`].
  Convenient, and safe — no public URL exists yet. A REST or MCP write does
  not re-derive it: Payload seeds an absent `slug` from the stored document
  before the slug hooks run, so a title-only write keeps the stored slug, and
  the title is used only when no slug is stored yet [source:
  `src/fields/slug/formatSlug.ts`, payload 3.88 `getFallbackValue`].
  Corrected 2026-09-27 (#250): this bullet used to say the slug "is derived
  from the title on every edit", which is true of the admin form only — do
  not rely on it for API or MCP writes.
- **Once published** the slug is frozen at its published value. Editing the
  title can no longer move the URL.

Correction (this sentence used to read "Migrated slugs are locked — unlock in
admin to change"): under the old semantics the stored `slugLock: true` was
exactly what made a title edit rename a live URL, which is the bug #120
measured. The lock now means what it says. Every migrated and seeded document
already stores `slugLock: true`, so all of them are frozen by rule — no data
migration, no schema change.

**For editors — renaming a published URL deliberately:**

1. Open the doc, click **Unlock** beside the Slug field. The sentence under the
   input always states what will happen on save.
2. Type the new slug (a published doc never auto-fills it — a rename is typed,
   never inferred from a title).
3. Save/publish. A `redirects` row is created automatically, so the old URL
   keeps working; visitors and search engines get a permanent redirect to the
   new one.

**Enforcement is server-side.** `enforceSlugFreeze` (a `beforeValidate` field
hook) reverts a frozen slug regardless of caller — admin form, REST `PATCH`, or
MCP. A write that intends a rename must send `slugLock: false` in the same
payload; omitting it is not consent **while the stored `slugLock` is `true`**.
The hook falls back to the stored value when a write omits `slugLock`, so a
document that stores `false` is a standing unlock: a later write carrying a
different `slug` keeps it, and the published URL moves (the old path
redirects) [source: `src/fields/slug/formatSlug.ts`, where `formatSlugHook`
normalises the sent slug and passes it on; `src/fields/slug/enforceSlugFreeze.ts`,
the `lock` resolution; pinned by `src/fields/slug/enforceSlugFreeze.test.ts`].
An MCP
draft created with `slugLock: false` stores exactly that until a write sends
`slugLock: true` back — `docs/CONTENT_WORKFLOW.md` step 4 says when. Corrected
2026-09-27 (#250): the unqualified "omitting it is not consent" read as true
of every published document; it is not true of one that stores `false`.
The admin component mirrors the rule (it
stops re-deriving once `hasPublishedDoc`) purely so the editor is never shown a
value the server is about to revert.

**The unit of URL identity is the served PATH, not the slug (#150).** A row's
`from` is built by `publicPathFor` from the path the document was being served
at, which is why one hook covers four editorial actions that used to be
different problems:

| The editor…                  | `from`          | `to`            |
| ---------------------------- | --------------- | --------------- |
| renames an unplaced article  | `/articles/old` | `/articles/new` |
| renames a top-level page     | `/old`          | `/new`          |
| renames a **placed** article | `/work/old`     | `/work/new`     |
| **un-places** an article     | `/work/old`     | `/articles/old` |
| **re-parents** a page        | `/work/x`       | `/experience/x` |

The last two move the URL without moving the slug, so a slug-keyed writer saw
`from === to` and wrote nothing at all. The first two are unchanged from #120 —
`publicPathFor` answers `/articles/<slug>` for a post with no `path` and
`/<slug>` for a page whose `path` is its slug, which is every document that
existed before hierarchy. `createPathRedirect` (formerly `createSlugRedirect`)
is the writer; `capturePublishedSlug` keeps its name and stashes three values
from one lookup — the slug, the public path, and the raw `path` column the
subtree cascade matches on.

**Moving a page moves its subtree, in the same transaction.**
`cascadePagePaths` (Pages `afterChange`) reads the descendants of the old path
prefix — one indexed read per collection — recomputes each one's stored `path`
shallowest-first, and purges each vacated URL. Two flags govern it:
`disablePathCascade` stops a descendant write re-entering the cascade (without
it a depth-3 move is quadratic), and `disableSlugRedirect` stops each
descendant writing its own row. Neither suppresses `refreshCorvusEmbeddings`:
a placed post under a moved page genuinely changed its `sourceUrl`, so a
section rename costs an embedding refresh proportional to the subtree. That is
correct, not a bug. The cascade's writes are deliberately **not** wrapped —
unlike the redirect write, a half-moved subtree is a correctness problem and
should roll the move back.

Its precondition is **"the page's stored path moved"**, not "the page was
live". The old prefix is `capturePublishedSlug`'s stored-path stash, which is
read from the MAIN-TABLE row whatever its `_status` — descendants' paths were
composed from that row, and a draft save never writes it. Gating that one stash
on a published row (as the first cut did) made the cascade skip the first
publish of a never-published parent: a page drafted as `a`, given children
(stored `a/c`), renamed to `b` in draft, then published, moved its own row to
`b` and left `a/c` behind until the child's own next save. The slug and
served-path stashes stay gated on a published row, because those describe a URL
that was actually reachable — so a first publish still writes no redirect row.
**The served-prefix invariant closes what used to be the residual here (#180).**
That paragraph used to end with one: a **published** child under a
never-published parent moved from `/a/c` to `/b/c` with no redirect row
covering `/a/c`, because the D4 prefix row is keyed on the parent's own served
URL and the parent had none. The invariant removes the state rather than
documenting its consequence:

> **Every served page's ancestors are served too.** A page may not be published
> while its parent is unpublished, and a page may not be unpublished while a
> page or a placed post beneath it is still published.

A published child of an unpublished parent is the ONE way a served URL sits
under an unserved prefix, so refusing it means every subtree move now has a
served parent path to key its `matchDescendants` row on. The cascade itself is
unchanged — it still moves drafts and published rows alike, and a first publish
of a never-published parent still writes no redirect row for the parent, which
is correct because nothing was ever served there.

**Enforcement is at PUBLISH, not at placement, and that is forced.** Posts say
the same thing declaratively — `parent` carries
`filterOptions: () => ({ _status: { equals: 'published' }, … })`, which Payload
enforces as a field validation on every write. Pages cannot copy it: a section
is legitimately drafted whole and published top-down (#137), so a write-time
rule would refuse `work/northwind` before `work` had shipped. The illegitimate
act is the publish, so that is where the block sits — two `beforeChange` guards
in `src/collections/Pages/hooks/servedPrefix.ts`, both firing on `_status`
alone, so the 100ms autosave gains no read.

**"At publish" covers the re-parent too, and the reason is worth knowing before
someone reads the guard and concludes otherwise** (raised as a hole in review,
disproved by measurement). Moving an already-published page onto a draft parent
lands a served URL under an unserved prefix without publishing anything, and the
publish guard tests `data._status`, so the write looks invisible to it. It is
not: Payload's `beforeValidate` **field** pass runs before every collection
`beforeChange` hook and merges the original document into the incoming data
(`payload/dist/fields/hooks/beforeValidate/index.js`), so a
`payload.update({ data: { parent } })` reaches the guard carrying the row's own
`_status: 'published'` and is refused on the **Parent** field like any other
publish. `evals/pages-hierarchy-integration.test.ts` pins it — the merge is a
Payload internal the guard depends on, and that case is what fails if it ever
changes. The invariant is therefore enforced over every write that goes through
the collection hooks; what it does not cover is stated below (rows written
before the guards, and writes that bypass `beforeChange` — direct SQL, a
migration, `db.updateOne`).

**Decision: the unpublish mirror REFUSES; it does not cascade-unpublish**
(Brandon, #180). Sweeping the subtree offline for the editor was considered and
rejected on three counts. It is a bulk write nobody asked for and nobody sees —
one gesture takes N documents off the site. It is not reversible by the same
gesture: re-publishing the parent does not re-publish what was swept, so the
editor cannot undo it without remembering what was live. And it breaks the
symmetry that makes the rule learnable — publishing already refuses rather than
publishing ancestors for you, so unpublishing refuses rather than unpublishing
descendants for you. The refusal names the shallowest blocker and its URL, and
leaves the decision with the editor.

**The rule is NARROW: the parent, not the ancestor chain.** The publish guard
checks the immediate parent's main-table `_status`; the unpublish guard checks
descendants of the page's own served path. Those compose inductively into the
full invariant — a published parent had to pass the same guard against ITS
parent — and the narrow form keeps a publish to one indexed read instead of a
depth-3 ancestor walk. The site root needs a second query shape, and the reason
is the root-page contract: the root contributes no path segment, so its
children are stored at `<child>` and not `home/<child>`, and a
`path LIKE 'home/%'` read would report no blockers while the root was taken out
from under the whole site. That branch reads by `parent` and leans on the
publish guard for depth, which is the one place the narrow form shows from
outside: a published GRANDCHILD under a draft direct child of the root is not in
that read, so unpublishing the root in that state would be allowed. The publish
guard refuses to create that state in either direction, so it can only pre-exist
the guards or be written around them. The non-root branch has no such gap — it
is a prefix read and sees every depth.
`readServedChildrenByParent`'s TSDoc is the single home
for it.

**Pre-existing violations are found, not assumed away.** The guards act on new
writes; rows that predate them are what
`scripts/audit-served-prefix.sql` is for — published pages whose parent page is
not published, and published placed posts whose parent page is not published,
read from the MAIN tables. The expected result is **0 rows from the two
violation queries, plus exactly one row from the third** — a tagged count,
`AUDIT_SERVED_PREFIX_VIOLATIONS=0`, which always returns a row and is how a
runner tells "clean" from "the query never ran". It is read-only and
safe against production. It takes the connection string from `DATABASE_URI`; the
file names the variable and never a value.

**Where the audit runs, and what to do when it fires** (#206).
`.github/workflows/audit-served-prefix.yml` runs that script against production
every Monday at 06:41 UTC, and on `workflow_dispatch`. It **fails the job** on a
non-zero total: a violation is a live URL under a prefix the site 404s, nothing
repairs it on its own, and a summary line nobody is paged for is how production
served four pages under a draft `/work` for days. The run summary carries the
outcome without opening logs, in three distinguishable forms, each with its own
exit code — `0 violations` (exit 0), `N violation(s)` with the offending rows
(exit 1), and **the audit did not complete** (exit 2), which is what a query
error or a dropped connection produces and is explicitly NOT a pass. The three
codes are the point: an error must fail _differently_ from a violation, not
merely also fail. The script's third statement prints
`AUDIT_SERVED_PREFIX_VIOLATIONS=<n>`, which is the line the job parses; its
absence is a failure, so an empty result can never be mistaken for a clean one.

When it fires, the fix is **editorial, not automatic** — the job repairs
nothing on purpose. Each row names the published document and the unpublished
parent above it: either publish the parent (the URL was meant to be served) or
unpublish the children (it was not). Both go through the admin UI, where the
#180 guards apply. The one thing not to do is re-run the job hoping it clears:
the state is at rest, and only a write changes it.

**Inbound coverage for a subtree is ONE row, not N** (D4). A moved page's row
carries `matchDescendants`, which makes it match `from` and everything beneath
it and carry the remainder across: `/work → /experience` also sends
`/work/northwind` to `/experience/northwind`. `resolveRedirect` tries exact
matches across the whole list first, so a specific override always beats the
prefix it sits under regardless of row order; the boundary is a slash, so
`/work` never swallows `/workshops`; and the self-redirect guard is applied to
the **rewritten** destination, which is the only form that can equal the
request. Migration `20260905_024451_m4_redirect_match_descendants` adds the
column to the existing table — no new table, so no RLS line.

**Redirects point at the document, not at a path** (`to.type: 'reference'`), so
renaming `a → b → c` leaves both `/articles/a` and `/articles/b` resolving
straight to `/articles/c` — no chain forms **for the URL a row is keyed at**.
That property does **not** extend to URLs captured beneath a prefix row: since
#178 such a request is rewritten onto the row's `toPathAtCapture` and
re-resolved through the same list, up to `MAX_REDIRECT_HOPS` times, because
resolving through the target's current path is exactly what skips the era the
descendant's own row is keyed under (`docs/NAVIGATION.md` §How many moves a URL
survives). `src/lib/cms/redirectsRepo.ts` is the cached reader;
`/articles/[slug]` and `/[...segments]` consult it on their not-found branch
only, so a live document always wins over a stale row.

**Passing state between hooks: write to `req.context`, never to the `context`
argument.** `createLocalReq` reassigns `req.context = getRequestContext(req,
context)` and `getRequestContext` returns a **new shallow-spread object**, so
every nested Local API call that forwards `req` — `payload.find({ req })` inside
a hook, for instance — swaps `req.context` and leaves the `context` argument
that hook was handed pointing at a detached copy. Writes to it vanish silently.
Write to `req.context` after your awaits, and read from `req.context` too. This
cost #120 a preview cycle: the hook worked for a one-shot rename (no nested
call) and did nothing on the admin path (nested `find`), which is very hard to
spot because the branching logic is identical.

**The swap runs both ways, and it stays.** The nested call's context is the
caller's whole bag spread with its own, and the caller keeps that spread once
the call returns. So a nested write inherits flags it was never sent (a
restore's `isRestoringVersion`, which turns off the fallback to stored values
for every field the write leaves out), and the caller inherits the nested
write's flags. A hook that makes nested writes meant to carry only their own
flags runs each through `withOwnContext` in
`src/collections/Pages/hooks/pageHierarchy.ts`, which empties `req.context` for
the call and puts the caller's back (#518, #519).

**The old slug comes from the main table, never from `previousDoc`.** Posts and
Pages both run `autosave.interval: 100`, and Payload resolves the hook's
`originalDoc`/`previousDoc` from `getLatestCollectionVersion` — after any
autosave that is the DRAFT, which on a rename already holds the _new_ slug and
reports `_status: 'draft'`. A `beforeChange` hook
(`src/hooks/capturePublishedSlug.ts`) therefore reads the main-table row —
which a draft save never touches — and stashes it on `req.context` for
`createPathRedirect` and for the subtree cascade. The redirect writer's two
values are read from the row filtered to `_status: 'published'`; the cascade's
prefix falls back to the unfiltered row, per the paragraph above. Anything
added here that needs "the value the site is currently serving" must do the
same; `previousDoc` is not it.

Scope: **Posts**, **Pages** and **Projects** are slug-routed
(`SLUG_ROUTED_COLLECTIONS` in `slugPaths.ts`). Projects were frozen ahead of
their route by #581; #582 served `/projects/<slug>` and moved them into the
routed map, so a published project's rename now writes a redirect row like a
post's. As for Posts and Pages, the lock holds while a published row exists.
After a full unpublish, the admin form derives a locked slug from the title
again until the next publish, while a REST or MCP write that sends no `slug`
keeps the stored one.

**A project's last published slug survives an unpublish (#582).** #582 asks
that every change to a published project's URL leave a redirect,
unpublish → republish under a new slug included. A full unpublish leaves no
published row to read the old slug from, so Projects store it:
`lastPublishedSlug` (hidden, read-only, staff-readable) is set by
`trackLastPublishedSlug` on every save whose effective status is published,
and carried forward otherwise. Request input is ignored. `capturePublishedSlug`
falls back to it when no published row exists, so the republish writes the
redirect. Both read the value from the main table, never from `originalDoc`:
restoring an old version **as a draft** runs `beforeChange` with that
version's `published` status, so the latest draft can name a slug that was
never last served, and only a publish or an unpublish writes the main table.

**A write made with `select` still redirects.** Payload 3.94 projects the
document before `afterChange`, so `createPathRedirect` and the projects path
purge would see no `_status` or `slug`. They read the stored row when the
document was projected (`readServedDoc`), for every slug-routed collection. Projects store no `path` (their URL is `/projects/<slug>`, composed by
`publicPathFor`), so `hasStoredPath` keeps the path reads to Pages and Posts.
Posts and Pages do not have this fallback yet: unpublishing one and
republishing it under a new slug still writes no redirect.

**No Page or Post may sit at `projects/<x>` (#582).** The route
`/projects/[slug]` would shadow it, so `assertPathShapeServable` refuses that
path shape at save time. Production and staging had only the `projects` Page
itself when this shipped.

Categories, Tags, Authors and WorkHistory carry
a slug with no public URL behind it and keep the plain derive-from-title
behaviour.

**WorkHistory's slug is an addressing key, not a route (#137).** It is `unique`
and derives from `company`. Nothing resolves a `work-history` row by URL — the
narrative for a role is a **Page** under `/work`, and the collection stays the
structured facts behind it. Two consumers need to name a role without holding
its id: Corvus composes `/work/<slug>` for the row's citation
(`sourceUrlFor`, `src/lib/ai/chunking.ts`), and the `workHistoryCard` block's
`entry` relationship and the role Page agree by convention on one spelling.

**Two titles at one employer share one role Page (#552).** Each title is its
own row, and the slug stays unique, so the second row gets a spelling of its
own (`brytecore-frontend-developer`) that no Page carries. Set that spelling
when creating the row: the slug derives from `company`, so a second Brytecore
row left to derive it would read `brytecore` and fail the unique check. In the
admin, click Unlock on the slug field first (`slugLock` defaults to `true`, and
a locked new row keeps re-deriving from `company`); an API or MCP write passes
`slug` explicitly. Its optional
`rolePage` field names the Page it is told on (`brytecore`), and the citation
is `/work/<rolePage ?? slug>`: a row with `rolePage` empty cites its own slug
exactly as before. `rolePage` is one lowercase slug segment, never a path —
the field refuses `/work/brytecore`, and a cleared value is stored as `NULL`
so it falls back to the slug rather than citing `/work/`. `sourceUrlFor` is
the only consumer that composes a role URL: the home résumé list, the
`workHistoryCard` block and the bpOS snapshot's `workHistory` entries carry no
role URL. To show both titles on the Page, add one `workHistoryCard` block per
row; the block renders one row, and each block's `entry` is what purges the
Page when its row changes (#207).

**Who purges which path (#132).** Two hooks call `revalidatePath` on a rename
and the split between them is a cross-file contract, so it is stated here
rather than only in each hook's TSDoc:

> **Whoever writes a redirect row purges that row's `from`. The revalidation
> hooks purge the document's own paths.**

Concretely: `revalidatePost`/`revalidatePage` purge the document's current path
on publish and `previousDoc`'s path on unpublish; a published→published rename
purges only the NEW path there, and `createPathRedirect` purges the old one —
inside the same `try` that wrote the row, from the same `from` string. The
subtree cascade follows the same rule for a move: it purges each descendant's
vacated path, and each descendant's own revalidation hook purges its new one.

The original reason was that there were **two path vocabularies** that
disagreed about the home page — the revalidation hooks mapped it to `/` while
`publicPathForSlug` called it `/home` — so a purge could be spelled differently
from the row it was meant to uncover. **#148 closed that**: `publicPathFor` is
now the single owner of every public path and `revalidatePage` resolves through
it, so both sides spell the root identically. The ownership split above stays,
for the reason that outlives the conflict: the purge is conditional on the write
having succeeded (it sits inside the same `try`, after the row lands) rather
than on a transition that fires either way. The transition matrices in
`revalidatePost.test.ts` and `revalidatePage.test.ts` pin every case, and they
are unchanged across #148 — which is the evidence that routing the hook through
the seam moved no behaviour.

**Unpublish purges the path the site was SERVING (#155).** `previousDoc` is the
latest _version_, so after any autosave it is the draft — already carrying the
new slug — and testing `previousDoc._status === 'published'` alone failed
closed: unpublishing a document with a pending autosaved rename purged
**nothing**. Two pieces close it, neither costing the autosave anything:

1. **`capturePublishedSlug` fires on unpublish.** Its guard mirrors Payload's
   own `isSavingDraft` predicate instead of testing the `_status: 'draft'` body
   that an unpublish and an autosave _share_.
2. **It stashes the served PATH as well as the slug**, because under #148/#153 a
   slug cannot name a placed document's URL. `readPreviousPublishedSlug`
   (redirect rows) and `readPreviousPublishedPath` (revalidation) read the two
   stashes; both come from one `findPublishedRow` lookup.

The revalidation hooks prefer the captured path over `previousDoc`, and its
presence is also what tells them a published row existed.

`capturePublishedSlug`'s docblock is the single home for the measured table of
what Payload passes on each transition, the `dist` citations for the predicate
and the admin's request shapes, and the correction to an earlier wrong reading
of `isSavingDraft`. Do not restate them here. The residual worth knowing at this
level: a **Local-API explicit draft save** reads as an unpublish, because
`createLocalReq` does not mirror the Local API's `draft` option into `req.query`.
For the capture itself that is one extra lookup and one redundant purge of a
still-live path — never a lost purge, never a lost write.

**The served-prefix unpublish guard does not share that residual (#197,
option A).** `refuseUnpublishWithServedDescendants` also reads the query-only
predicate first, but for a query-free write it additionally reads the
operation's own `draft` argument, which `recordDraftSaveIntent`
(`src/hooks/draftSaveIntent.ts`) carries from `beforeOperation`. A
`payload.update({ draft: true })` on a published page with published
descendants therefore saves its draft when it keeps the page's slug and parent.
It is refused when it would move the page, because the capture and the cascade
above stay query-only and would otherwise treat the draft as a move. A
query-free write without `draft` is still an unpublish and still refused. The
guard's docblock holds the contract and the intent module's docblock the
fail-closed rules. `src/collections/Pages/hooks/servedPrefix.test.ts` and the
#197 cases in `evals/pages-hierarchy-integration.test.ts` pin both directions.
One thing is left as it was: the query-flag escape hatch skips the guard's new
checks. A published move's cascade starts each published descendant from its
published row, and keeps a pending draft a draft (`setAsidePendingDraft`, #443);
a move of published descendants without a transaction is refused.
`evals/slug-redirect-integration.test.ts` proves the capture behaviour end to
end and pins the autosave read count.

**A revalidation failure never fails the write (#135, #156).** Payload runs
`afterChange`/`afterDelete` collection hooks **inside the operation's
transaction**, so a hook that throws does not lose a cache purge — it rolls back
the document. `revalidatePath`/`revalidateTag` throw outside a Next request
scope, which is every Local-API or job-driven write. **Every purge in a
collection or global hook therefore goes through `containRevalidation`
(`src/hooks/containRevalidation.ts`)**, which logs at `error` with the failing
path and the reason and returns normally — `revalidatePost`, `revalidatePage`,
both `revalidateDelete` companions, `revalidateRedirects`,
`revalidateCollectionTag` and its delete companion, `revalidateGlobal`,
`createPathRedirect`'s post-write path purge, and `cascadePagePaths`'
per-descendant vacated-path purge. That list is exhaustive, and a grep for
`revalidatePath|revalidateTag` under `src/hooks`, `src/collections` and
`src/globals` is how to keep it so.

`cascadePagePaths` (`src/collections/Pages/hooks/pageHierarchy.ts`) is the one
worth reading before adding a purge anywhere, because its own docblock says the
cascade's writes are deliberately NOT wrapped and are allowed to roll the move
back. That asymmetry is about the writes: a descendant update that throws means
the cascade genuinely failed. A purge that throws means only that there is no
static-generation store in this scope and says nothing about whether the subtree
moved, so it is contained — once per descendant, so the log names the specific
URL left stale and one failure does not abandon the rest of the loop.

The `/api/revalidate` route handler is deliberately bare and is not in scope: it
is an HTTP endpoint, not a hook, so a throw there fails a request and rolls back
nothing. Do not "fix" it by wrapping it.

That module's docblock is the single home for the argument: the `dist` citations
for the transaction mechanics, the measurement, and the survey of `scripts/`
showing that no writer in this repo wants revalidation to be fatal. Do not
restate them here.

`context.disableRevalidate` is unchanged and is still the explicit opt-out — it
short-circuits the whole hook before any purge is attempted. It is not a
substitute for the wrap, because it only helps callers who set it.

**Permanent vs temporary redirects (#130).** The plugin is configured with
`redirectTypes: ['301', '302']`, which is what makes it emit a permanence
field at all — without that option it emits none and every redirect served as
a 308. The admin form offers **301 – Permanent** (the default) and
**302 – Temporary**; `src/lib/cms/redirectsRepo.ts` flattens the stored code
and the two not-found branches call `permanentRedirect` (308) or `redirect`
(307) accordingly. Only two of the plugin's five codes are offered because the
reader collapses them to permanent-or-not, and five options that produce two
behaviours is a way to make an editor pick wrong.

Anything not `'302'` reads as permanent — an unset, legacy or unrecognised
value included. That is deliberately the pre-#130 behaviour, so a row written
before the field existed is unchanged, and the conservative direction for a
rename. The rename rows `createPathRedirect` writes state `'301'` explicitly
rather than relying on the field default, because updating an existing row does
not re-apply a default and a row an editor had flipped to temporary would
otherwise stay temporary.

The migration is `20260902_205311_redirect_permanence`. It adds an enum type and
a `NOT NULL DEFAULT '301'` column to the **existing** `redirects` table, so the
new-table RLS rule below does not apply and no `ENABLE ROW LEVEL SECURITY`
statement belongs in it — `redirects` was swept by the #72 backfill and its RLS
is already on. `scripts/check-migrations-rls.mjs` agrees: the migration creates
no table, so it carries no obligation.

Known limits: the reader reads the whole table into memory — and since #178 it
may walk that one list up to six times per request (the initial pass plus five
hops), resolving each capture-time rewrite through it (`docs/NAVIGATION.md`
§How many moves a URL survives). Past `REDIRECT_SCALE_THRESHOLD` (500 rows) it
logs a warning that a keyed lookup is due; it drops no row (#256, which removed
the old 500-row read cap). The resolver's
fall-back-rather-than-serve-the-snapshot rule is still load-bearing: an
intermediate row an editor deleted is a missing hop, and serving the
capture-time spelling there would answer a permanent redirect to a dead URL.

## Plugins (`src/plugins/index.ts`)

- `plugin-seo` — meta title/description/image + previews; `generateTitle` is
  `{title} - Brandon Perfetti`; posts URL-prefix `/articles`.
- `plugin-redirects` — editorial redirects **plus** the rows
  `createPathRedirect` writes when a published Post/Page is deliberately moved;
  revalidated on change and served by `src/lib/cms/redirectsRepo.ts` (#120).
  Before that, nothing in `src/` read the collection, so a redirect row was
  inert. `redirectTypes: ['301', '302']` + a `defaultValue: '301'` override
  give each row a permanence the routes act on (#130), and a
  `matchDescendants` checkbox lets one row cover a moved section page's whole
  subtree (#150).
- `plugin-search` — synced search index over posts feeding `/api/search`.
- `plugin-mcp` — Payload MCP endpoint at `/api/mcp` (API-key auth) so agents
  can operate the CMS. Collections opt in with `{ enabled: true }` objects.
  One custom tool is registered in `mcp.tools`: `ingestMedia`
  (`src/plugins/mcpIngestMediaTool.ts`, #241). Its parameters are built with
  `zod/v3` to match the plugin's zod 3 parameter contract in an app on zod 4.
  `overrideApiKeyCollection` is `defaultMcpCustomToolsOff`
  (`src/plugins/mcpCustomToolDefaults.ts`), which turns the plugin's
  default-on checkbox for a custom tool off.
- `bufferMcpResponses` (ours, `src/plugins/bufferMcpResponses.ts`) — runs
  last and wraps `plugin-mcp`'s `POST /mcp` endpoint so a tool call's hook
  purges reach Next (#274); see **Operating via MCP** below.
- `createMcpRequestLimits` (ours, `src/plugins/limitMcpRequests.ts`) — two
  halves that must both be installed: an `overrideAuth` passed to `mcpPlugin`
  that bounds an authenticated `POST /mcp` body before `mcp-handler` exists,
  and a plugin, run after `plugin-mcp` and before `bufferMcpResponses`, that
  answers the refusal (#312, a partial mitigation); see **Request limits**
  below.

## Operating via MCP (for agents)

`plugin-mcp` exposes find/create/update/delete over Posts, Pages, Projects,
TechStack, Uses, Categories, Tags, WorkHistory, Media at `/api/mcp`, plus
one custom tool, `ingestMedia { url, alt }`, which creates a Media row from
an image on `res.cloudinary.com` and answers with its `id`, `url` and
`filename` (#241; rails in `docs/SECURITY.md` § Media uploads)
(API-key Bearer auth;
on deployed envs it also sits behind Vercel deployment protection, so pass
`x-vercel-protection-bypass` alongside the Bearer token). Tool schemas are
self-describing — an agent discovers _how_ to call them for free. What it
cannot infer are the invariants below; encode those, not the mechanics.
A client that cached the schemas must refresh them after a Payload bump:
since 3.91 (#342 took 3.93.0) `select` is an object (`{"title": true}`), not a
JSON string, on find, create and update; find also takes `populate`, `joins`,
`trash` and `pagination`; and the auth tool's `headers` is an object
[source: plugin-mcp 3.94.2 `dist/mcp/tools/`].

**MCP writes purge what `/admin` writes purge**
([#274](https://github.com/brandonperfetti/bp-portfolio/issues/274)).
The MCP transport returns its streaming response before the tool runs, and
Next sends a route handler's purges once, when its response resolves, so
the hooks' purges used to be dropped. `bufferMcpResponses`
(`src/plugins/bufferMcpResponses.ts`) wraps the plugin's `POST /mcp`
endpoint and reads the response to the end before returning it, so the tool
and its hooks finish inside the handler. It runs after every other plugin,
and fails the config build if it finds no `POST /mcp` endpoint to wrap.
`evals/mcp-purge-order-integration.test.ts` pins the order. A deployment
built before the fix still needs a hand purge after each write:
`docs/CONTENT_WORKFLOW.md` → **Stopgap: purge after every MCP write**.

**Request limits**
([#312](https://github.com/brandonperfetti/bp-portfolio/issues/312)).
These limits stay the control on MCP input after #312's SDK override to
1.32.2, which cleared the SDK advisories: 1.32's own tool-input limit
(`maxToolInputElements`) cannot be set through the plugin
(`docs/DEPENDENCIES.md` § Known unmet peers). `mcp-handler` 1.1.0 reads the
whole request with `req.json()` before the SDK applies any limit, and it does not await its own request
handler, so a failure inside it is an unhandled rejection and a reply that
never comes. The limits are therefore enforced before `mcp-handler` exists,
through the plugin's supported `overrideAuth(req, getDefaultMcpAccessSettings)`
option (`src/plugins/limitMcpRequests.ts`, `createMcpRequestLimits`):

1. `overrideAuth` first awaits the plugin's own default API-key resolver,
   unchanged and with no argument. A missing or unknown key is refused by it
   exactly as before, with no body byte read.
2. It then reads the body, counting bytes as they arrive (chunked or not) and
   cancelling the sender at the cap, and checks the parsed structure.
3. Within the limits, `req.body` is replaced with a replay of the same bytes
   and the plugin builds `mcp-handler` over it as before. Over a limit, it
   throws a `McpRequestLimitError`; the plugin awaits `overrideAuth`, so this
   rejects the endpoint handler normally, and the endpoint wrapper answers a
   JSON-RPC error with status **413** (or **400**, code -32700, for a declared
   JSON body that does not parse, which `mcp-handler` would otherwise reject
   unhandled). No tool runs.

The wrapper also refuses a `Content-Length` over the cap from the header
alone, before the key check, reading nothing. It fails the config build if
it finds no `POST /mcp` endpoint or more than one, and `overrideAuth` refuses
to read a body the wrapper did not see. The real-chain regression test also
pins that `overrideAuth` remains wired: the wrapper alone cannot detect its
omission. The limits are named constants, each with its reasoning:

- **Body: 2 MiB.** No MCP tool takes file bytes (`ingestMedia` takes a
  URL, and the server fetches it). The sizes behind it come
  from a synthetic Lexical fixture in the test (about 450 bytes a paragraph),
  not from measured production rows.
- **Batch: one message.** `plugin-mcp` runs a batch's calls on one request, so
  they share a transaction, and a call that fails ends it for the others.
  Current MCP has no batching; clients send one message per POST.
- **JSON values: 200,000.** The upstream sample of 10,000 would refuse the
  synthetic fixture well under 2 MiB; at 200,000 the byte cap binds first for
  that fixture.
- **JSON depth: 128.** `mcp-handler` re-serialises the body recursively.

**What it leaves open** (also `docs/SECURITY.md` § Dependency advisories):

- **Method-override pre-parse.** Payload's `handleEndpoints` (payload 3.88.0,
  `utilities/handleEndpoints.js`; re-read 2026-11-14 at 3.90.2 and 2026-11-15 at 3.93.0 and 2026-11-29 at 3.94.2, unchanged,
  #257) turns a `POST` carrying
  `X-HTTP-Method-Override: GET` or `X-Payload-HTTP-Method-Override: GET` into
  a `GET`, and first reads the body with `request.json()` (for
  `Content-Type: application/json`) or `request.text()` (for
  `application/x-www-form-urlencoded`), with no size limit,
  before any endpoint, wrapper or key check runs. That path is outside the
  endpoint and is not bounded by this change; it applies to every `/api`
  route, not only `/api/mcp`.
- **Accepted bodies are still buffered and parsed twice**, here and in
  `mcp-handler`, up to the 2 MiB cap; the key lookup still runs for every
  request that carries a bearer token.
- **Not measured against the deployed Node adapter.** The tests drive the
  real plugin chain with native `Request` streams; how Next's Node server
  adapter delivers a refused oversized upload to a real client has not been
  measured.

A write over 2 MiB must be split into smaller updates; raise a constant only
with a measured reason.

**Guardrails (violating these breaks production):**

- **Lexical node set.** Post `content` is Lexical JSON. Authoring or
  round-tripping it must preserve every node type the migration emits (lists
  ordered/unordered/check, blockquote, upload) plus blocks Banner/Code/
  MediaBlock — an unknown or dropped node crashes every migrated article with
  minified Lexical #17. Prefer editing bodies in `/admin`; use `updatePosts`
  on `content` only with a known-valid tree.
- **Locked slugs.** A published document's slug is frozen server-side (#120)
  while its stored `slugLock` is `true`: `enforceSlugFreeze` reverts it, so an
  `updatePosts` that sends a new `slug` without `slugLock` leaves the URL
  byte-identical [source: `src/fields/slug/enforceSlugFreeze.ts`]. An
  `updatePosts` that changes only `title` moves nothing whatever `slugLock`
  holds: Payload seeds the absent `slug` from the stored document, so
  `formatSlugHook` keeps it [source: `src/fields/slug/formatSlug.ts`, payload
  3.88 `getFallbackValue`; pinned by the "title-only PATCH with the unlock"
  case in `evals/post-placement-integration.test.ts`]. That is the safe
  default, not an error you will see. **The exception is a stored
  `slugLock: false`** — an MCP draft created that way and published without
  sending `slugLock: true` back. It is a standing unlock: a later write that
  sends a different `slug` without `slugLock` keeps the new slug and moves the
  live URL [source: `src/fields/slug/enforceSlugFreeze.ts`, the `lock`
  resolution; pinned by `src/fields/slug/enforceSlugFreeze.test.ts`]. Send
  `slugLock: true` in the publish write, per `docs/CONTENT_WORKFLOW.md`
  step 4. Corrected 2026-09-27 (#250): this bullet used to promise that a new
  `slug` sent without `slugLock` "leaves the URL byte-identical" with no
  exception — do not rely on that for a document that stores `false`.
  To rename deliberately,
  send `slugLock: false` alongside the new `slug` in the same write; the old
  path then redirects automatically and needs no hand-written redirect row.
  Prefer not renaming at all: the v3 slugs are the ones carrying external
  links. A bulk `where` update must never touch `slug` or `slugLock`.
- **Writes are live.** There is no dry-run; create/update/delete hit a real
  DB immediately. `find` (with a narrow `select`) to confirm state before any
  write.
- **Home `photoStrip`.** Since #42 the home doc's `photoStrip` is a plain
  layout block rendered inline through the shared page-builder seam — no
  hero-slot extraction, no exclusion. Reorder or edit it via `updatePages`
  like any other block (see the Home note under **Pages**).
- **Out of scope for MCP.** Globals (`SiteSettings`/`Navigation`/`Footer`/
  `Identity`) and `Users` are not exposed. Nav, footer, and identity edits are
  admin or code, never MCP.

**Recipes:**

- Bulk publish drafts: `updatePosts` with `where` `{"_status":{"equals":
"draft"}}` and `_status:"published"`, then one `/api/revalidate` call
  covering every post published only on a deployment built before the
  #274 fix (the stopgap above). _Corrected 2026-10-28 (#274):_ this said
  "`revalidatePost` fires per doc → live immediately". Through the MCP its
  purges were dropped; with the fix, they land again.
- Keep responses small: always `select` the fields you need and keep `depth`
  low (0–1); a naive `find` at high depth returns huge relationship trees.
- Drafts vs live: `draft:true` reads the versions table; `_status` sets
  published state on write. Since #581 this holds for Projects too: a
  project created over MCP without `_status: "published"` is a draft, absent from
  `/projects`, Corvus and the bpOS snapshot until it is published.
- Safe backfills: `year` (Projects) and `proficiency` (TechStack) are null
  across the board today — targeted single-field updates.

**Key posture (review m8).** An MCP API key acts as the account it is
linked to, and every account has the whole CMS, so it is an admin-equivalent
secret: `find` reads run as the key's principal (drafts and gated bodies
included) and write ops mutate live content. How keys are scoped, stored
and rotated: `docs/SECURITY.md` § Secret handling. Schema consequence:
adding a collection to the plugin config adds permission COLUMNS — a schema
change requiring `migrate:create`, and new permissions default to unchecked.
A custom tool adds one column too (`payload_mcp_tool_ingest_media`), and it
is unchecked only because `defaultMcpCustomToolsOff` makes it so: the
plugin's own default for a custom tool is checked.

**After the migration, enable the tool on the designated key.** Open that
MCP API key in `/admin` (API Keys → the key → **Tools** in the sidebar),
tick the tool and save. Do this separately for staging and production
when each is ready. Until then `tools/list` does not show it to that
key and a call answers "not found". The MCP endpoint has no time limit of
its own (`maxDuration` is not set on the Payload catch-all route), so
`ingestMedia` bounds its fetch at 30 seconds itself.
To disable the tool, untick it per key. An application rollback can keep
the additive column. Every deployment using the new schema, including
previews that share the database, must be retired before removing the column.
Payload rolls back the entire latest migration batch. Run a physical rollback
only from a checkout containing the migration and after verifying that the
target database's latest batch contains only this migration.

**Connector-only agents.** An agent driving the MCP without a repo checkout
never reads this file — the only channel that travels with the tools is the
schema itself. Mirror the load-bearing guardrails into collection/field
`admin.description` so every agent sees them. Highest-value targets: Posts
`content` (Lexical node set) and the slug field (`src/fields/slug/`, lock
contract) in `src/collections/*`.

## Generated artifacts (committed + CI-gated)

- `src/payload-types.ts` ← `pnpm generate:types`
- `src/app/(payload)/admin/importMap.js` ← `pnpm generate:importmap`

Run both after any schema/field/plugin change; CI diffs them and fails on
staleness. A stale importMap manifests as missing admin UI (empty SEO tab,
unrenderable editor).

**`scripts/check-importmap.mjs` — the non-emptiness gate (#131).** Staleness is
not the only way an importMap goes wrong: `pnpm generate:importmap` can write an
**empty** map and exit 0 when component resolution fails, and staleness cannot
see that — an empty map regenerated as empty is not stale, so CI stays green
while every custom field component in the admin disappears at once. The gate
runs in the `quality` job between the regenerate and the diff, so it judges the
freshly generated content rather than what happens to be committed, and it
fails when either

- the map carries fewer than `MINIMUM_IMPORT_MAP_ENTRIES` entries — the floor is
  **25**, and the map carries **31** today — or
- a component this repo declares — any `'@/module#Export'` string in a non-test
  `src/` source, e.g. the slug field's — is missing from the map.

The expected components are derived from the config sources rather than frozen
in a list, so adding or removing one needs no second edit — but that scan is a
regex over single-quoted `@/`-rooted literals, not a parser, so a path spelled
any other way silently drops out of it. The entry floor is the backstop for
whatever the scan under-counts; neither check is complete alone. When the gate
fires, the fix is always to re-run the generator; if the map still comes back
short, that is the resolution failure #131 tracks and the result must not be
committed. Run it locally with `node scripts/check-importmap.mjs`.

**Diagnosis status: the empty-map failure is real but undiagnosed.** The
precondition that triggers it is not known. As of 2026-09-02 three independent
containers have each run `pnpm generate:importmap` on this tree and **failed to
reproduce** it: every one regenerated the map byte-identically to the committed
copy after `prettier --write` (97 lines, 7742 bytes, 31 entries, exit 0). The
issue's own inference — a workspace or `@payload-config` resolution difference
— is therefore neither confirmed nor refuted, and nobody should treat it as
settled. That non-reproduction is the argument for the shape of the gate rather
than against it: because we cannot yet detect the cause, the gate catches the
**outcome**, on freshly generated content, in the job that runs on every push.
If it ever fires in CI, the annotation names #131 and says not to commit the
result — that run is the next real datapoint anyone will get.

## Migrations

- `pnpm migrate:create` after schema changes → commit the migration.
- **When migrations run (#588, 2026-12-09):** the Vercel build runs
  `scripts/vercel-build-migrate.mjs` before `pnpm build` (`vercel.json`). It
  runs `pnpm migrate` only when `VERCEL_TARGET_ENV` is `production` or
  `staging` (the custom environment that tracks `develop`), skips it for
  `preview`, and fails the build for any other value rather than guess. The
  deploy log shows `vercel-build-migrate: migrating (staging)` or
  `skipping migrate (preview)`. So a PR's migration reaches the staging
  database when the PR merges into `develop`, and production's at the
  release; until then CI's `Build · E2E` job is where it runs, on a throwaway
  database.
- **What a schema PR's preview can show:** PR previews share staging's
  database and no longer migrate it, so a preview runs the PR's code against
  staging's current schema. Payload reads every column of a collection or
  global, so any query of one whose table the PR changed can fail, not only
  the new field's page, and the preview's build can fail too when static
  generation reads it (`generateStaticParams` on the articles route). Until
  the PR merges and the `develop` deploy migrates staging, a schema PR's
  preview proves nothing about the changed collection: review the change
  through CI's `Build · E2E` job and a local database migrated from the
  branch. Previews of PRs without a migration are unaffected.
- `scripts/migrate-notion-to-payload.ts` was the one-time Notion→Payload
  content migration (upsert-by-slug, drafts, covers→Blob). Keep for
  reference; DRY_RUN/ONLY_SLUG knobs. Note: `payload run` kills floating
  promises at module-eval end — scripts must top-level `await`.
- `scripts/set-admin-password.ts` — Local API admin bootstrap/password reset.
- `scripts/backfill-corvus-embeddings.ts` (`pnpm corvus:backfill`) — populates
  and repairs the `corvus_embeddings` pgvector index the content hooks keep
  fresh. Not a Payload collection, deliberately; see `docs/AI.md`
  §"Retrieval grounding" for the table, the `access.visibility` filter that
  keeps gated bodies out of anonymous chat answers, and when to re-run it.

### New-table RLS convention (#72)

Every table in `public` has Row Level Security enabled with **no policies**
(default-deny) as of the `20260820_221032_rls_lockdown` migration, and
`ALTER DEFAULT PRIVILEGES` strips `anon`/`authenticated` table+sequence grants
from tables created afterward. Payload connects as the table **owner**, and
owners bypass RLS — so this is invisible to the app and to `payload migrate`.
It exists solely to keep Supabase's `anon`/`authenticated` Data API roles
locked out of `public`, independent of the Data API's exposed-schema config.

When you add a collection or global (a new table via `pnpm migrate:create`),
add a one-line follow-up in the **same** migration enabling RLS on the new
table and any paired `_v` / `_rels` table Payload generates:

```ts
await db.execute(sql`ALTER TABLE "new_table" ENABLE ROW LEVEL SECURITY;`)
```

CI enforces this (#117): `scripts/check-migrations-rls.mjs` runs in the
`quality` job and fails the build when a migration created **after** the
`20260820_221032_rls_lockdown` backfill has a `CREATE TABLE "x"` with no
`ALTER TABLE "x" ENABLE ROW LEVEL SECURITY` in the same file — companions
included, because Payload emits `_v` / `_rels` as their own `CREATE TABLE`
statements. Migrations at or before that backfill are grandfathered: it enabled
RLS through a dynamic `pg_tables` loop, so no table name appears as literal
text for a matcher to find. The script's header documents that audit.

Function grants are revoke-by-default too, as of the
`20260831_005000_issue_87_function_acls` migration (#87): `anon`/`authenticated`
get no `EXECUTE` on functions created in `public`, so a deliberate RPC needs an
explicit `GRANT EXECUTE` on that function in its own migration.

Table grants are revoke-by-default too, as of the
`20260905_190000_issue_159_table_acls` migration (#159). RLS alone was not
enough: default-deny RLS gates the read/write half but does **not** gate
`TRUNCATE` — measured on PostgreSQL 16, a role holding only `D` truncates an
RLS-enabled, policy-free table successfully — and Supabase had pre-seeded
`anon=Dxtm/postgres, authenticated=Dxtm/postgres` (TRUNCATE, REFERENCES,
TRIGGER, MAINTAIN) on every table in `public` plus the TABLES default ACL. That
migration revokes both halves for both roles.

**Acceptance for table ACLs reads `pg_class.relacl`**, never
`information_schema.role_table_grants`: that view is scoped to grants applicable
to the executing role, and it reported **0** rows for `anon`/`authenticated` on
the very production database whose `relacl` carried them. Check the default with
`pg_default_acl` (join `pg_namespace` on `defaclnamespace`, `defaclobjtype='r'`).
One entry is accepted residue and out of a repo migration's reach: the
`supabase_admin`-grantor default (`anon=arwdDxtm/supabase_admin`) — `REVOKE`
only removes privileges granted by the executing role, and migrations run as
`postgres`. That is the same class as the #141 function-ACL residue; treat it as
accepted, not as a gate failure.

`ALTER DEFAULT PRIVILEGES` already handles the grant side for new tables, but
it does **not** touch RLS state — that still needs the explicit `ENABLE` per
table. For a bulk sweep, reuse the `pg_tables` loop in
`20260820_221032_rls_lockdown.ts` rather than hand-listing tables.
On `FORCE ROW LEVEL SECURITY`: `docs/SECURITY.md` § Payload access control
— with no policies it would default-deny Payload's own owner connection.
RLS here is owner-transparent, not an app access layer
(Payload's gating is `src/access/*` + `getViewer()`).
