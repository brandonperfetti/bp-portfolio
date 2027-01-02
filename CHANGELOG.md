# Changelog

What each production release of brandonperfetti.com changed, newest first.
Each entry is written for someone deciding whether the release affects them:
a visitor, the CMS admin, an external MCP client, or a developer on this
repository. An audience a release does not reach is left out of its entry.

Versions are dates: `vYYYY.MM.DD`, the Pacific-time date the release PR was
merged into `master`; a later release on the same day adds `.1`, then `.2`.
Each version is an annotated tag on that release's merge commit.
`package.json` stays at `4.0.0`. Releases before `v2026.11.17` are not listed
here; each one's release PR body is its record. How an entry is written and
when the tag is made: [`docs/WORKFLOW.md` § Releases](docs/WORKFLOW.md#releases).

## v2027.01.02

Corvus replies now render with Streamdown 2.8.4. Footnote links reach their
notes, and the `katex` advisory leaves the production tree. Three tests no
longer depend on timing.

Release PR [#666](https://github.com/brandonperfetti/bp-portfolio/pull/666) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2027.01.02).

**Visitors**

- **Footnote links in a Corvus reply reach their notes.** Before, each one
  pointed at an id the page did not have (#665, #651).
- **A code block's Copy and Download buttons sit beside its language
  label.** Each code block in a reply is one row shorter (#665, #651).

**Developers**

- **Streamdown 2.8.4, inside the declared `^2.5.0`.** Streamdown no longer
  depends on `mermaid`, so `mermaid` and `katex` leave the production tree
  and Dependabot alert #370 clears. The duplicate Build chart rules are still
  checked against a real Mermaid parser, a `mermaid` 12 devDependency
  (#665, #651).
- **bpOS chat gets the same Turnstile check as the main site.** The chat
  route and `docs/AI.md` record that turning the check on needs both flags
  together and brandonperfetti/bp-os#2 live on bpOS. Tests pin it for
  bpOS-origin requests, signed in or not. Nothing changes while the check is
  off, and it is off in production (#663, #658).
- **Two tests wait on events instead of time.** The bpOS deploy overlap test
  waits until `pg_locks` shows the queue session blocked on the lock. The
  consent histories let each page's saves finish before the next case
  starts. #653 stays open, because its failure was reproduced only with a
  stretched timer (#664, #662, #653).

## v2027.01.01

React moves to 19.3.1, and production dependency advisories drop from 18
to 8. bpOS's deploy hook now covers every collection bpOS reads, and the
media backup gains a 90-day prune that is run by hand.

Release PR [#661](https://github.com/brandonperfetti/bp-portfolio/pull/661) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2027.01.01).

**Developers**

- **React 19.3.1.** `react`, `react-dom` and `react-is` move from 19.2.9,
  with their types and `scheduler` 0.28.0. No source changed (#652, #534).
- **Patched dependencies, the rest recorded.** Nine packages move to patched
  releases, so `pnpm audit --prod` drops from 18 advisories to 8, and
  high-severity ones from 6 to 3. `docs/SECURITY.md` lists each one left
  with where it runs and what would clear it (#655, #649).
- **The bpOS deploy follows every collection it reads.** Saves and deletes
  on Work History, Tech Stack, Uses and Tags now queue the same debounced
  bpOS rebuild that projects, posts and certifications do. A bulk operation
  queues one job instead of one per row. A failed queue write undoes only its
  own work. Nothing fires while `BPOS_DEPLOY_HOOK_URL` is unset, and it is
  unset in every environment (#654, #569, #650).
- **The media backup can be pruned, by hand.** Each manifest records when a
  file stopped being named. `prune` writes a plan of copies unnamed for 90
  days and deletes nothing. `prune --apply` deletes exactly that plan, under
  its own key pair, which has not been issued. A file that changed while it
  was backed up has all its copies pruned together, the recorded one last.
  The runbook is `docs/MAINTENANCE.md` § Media backups (#656, #659, #642,
  #657).

## v2026.12.25

Cover ingest now accepts image URLs from the BP Portfolio Cloudinary account
only.

Release PR [#648](https://github.com/brandonperfetti/bp-portfolio/pull/648) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.25).

**CMS editors and MCP clients**

- **Use the Portfolio account for cover ingest.** The HTTP ingest route and
  Payload’s `ingestMedia` tool check the account before fetching the image.
  Existing Portfolio cover URLs and API-key grants continue to work
  (#647, #643).

**Developers**

- **The published Post 67 cover is in cover history.** The record links the
  cover to “Test React package exports in a Next.js server consumer” and
  documents how each provider’s prompt source and generation identifier
  are recorded (#646).

## v2026.12.22

Payload MCP clients can ingest an approved cover image and attach it to a
draft with their existing API key after the site owner grants the new tool.

Release PR [#645](https://github.com/brandonperfetti/bp-portfolio/pull/645) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.22).

**CMS editors and MCP clients**

- **Ingest covers through Payload MCP.** The site owner can enable
  `ingestMedia` in the designated API key's Tools section. The grant starts
  off for every key. The tool takes a Cloudinary image URL and alt text, and
  returns the stored Media id, URL, and filename for draft attachment
  (#644, #241).
- **The shell ingest route shares the image checks.** Both paths enforce
  the Cloudinary host restriction, a 30-second fetch deadline, a 12 MB
  limit, and raster image validation. The migration adds the unchecked
  permission column for MCP API keys. Cloudinary account scoping is tracked
  in #643.

## v2026.12.21

A developer-only release: a visitor, the CMS admin and an MCP client see no
change. Rolling back the database migrations on an empty database runs all
the way down, the reader-journey lab can run when its Postgres port is taken,
and Corvus's career eval scores against the live About page.

Release PR [#640](https://github.com/brandonperfetti/bp-portfolio/pull/640) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.21).

**Developers**

- **Migration rollbacks run to the end on an empty database.** Three
  migrations' `down` steps dropped a table with `CASCADE` before dropping the
  foreign keys that pointed at it, so a rollback stopped at the first of them:
  `authors_collection`, `seed_collections` and `phase1_content_model`. Each
  `down` now drops those foreign keys and indexes first. The statements are
  the same, only reordered, and every `up` is unchanged, so this deploy
  applies no migration. Rolling `seed_collections` back on a database with
  rows still fails at its enum step, as before (#639, #579).
- **The reader-journey lab takes `BP_READER_DB_PORT`.** `prepare` publishes
  the lab's Postgres on that port (default `55432`) and records it, and
  `doctor`, `drive` and `cleanup` read it from the run. `doctor` also accepts
  the e2e pagination fillers the seed has published since #446 (#637, #634).
- **Corvus's career eval uses the live About page.** The `/about` fixture was
  re-captured on 2026-12-21; scorers and thresholds are unchanged (#638,
  #636).

## v2026.12.20

Articles show the related articles their editor picked, as plain links a
crawler can follow. Work History can point two rows at one role page, so a
company with two titles cites one `/work/` page. Corvus's eval fixtures match
the work copy now live.

Release PR [#635](https://github.com/brandonperfetti/bp-portfolio/pull/635) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.20).

**Visitors**

- **Related articles under an article.** An article whose editor picked
  related posts shows them after its body, in the editor's order, as links in
  the page's HTML. Only published, public posts are shown: a members-only pick
  is hidden from everyone, members included. An article with nothing to show
  has no section (#633, #219).

**CMS admin**

- **Work History has an optional Role page field.** It names the `/work/` page
  a row's citations point to, as one lowercase segment such as `brytecore`.
  Left blank, citations use the row's slug as before. Two rows for one company
  can share a role page while their slugs stay unique. A new row's slug is
  locked to the company name until you click Unlock, so unlock it before
  typing a second row's slug (#632, #552).

**External clients**

- Work History documents read or written over MCP carry the optional
  `rolePage` field (#632).

**Developers**

- Migration `20261219_185307_issue_552_work_history_role_page` adds a nullable
  `work_history.role_page`. Its `down` drops the column and keeps every row;
  any `rolePage` value entered by then is lost (#632).
- The Corvus chunker cites `/work/<rolePage ?? slug>`, and `/` when both are
  blank (#632).
- `getRelatedArticleSummaries` is one cached, published-only read of the
  picked ids, sharing `findPublishedPosts` with the rollup readers. New
  `e2e/related-articles.spec.ts` reads the raw server HTML and follows a link
  with JavaScript off (#633).
- Corvus eval fixtures carry the #551 work copy, and the W+R follow-up asks
  about volume. Scorers and thresholds are unchanged (#631, #630).

## v2026.12.18

Corvus citations no longer flash `[blocked]` while a reply streams, and every
reply link is decided by the site's own check on the URL the browser will
load. A reply image shows as its alt text. Corvus answers asked from bpOS keep
to the Markdown bpOS can render. Sentry stops recording an email link
scanner's rejection.

Release PR [#629](https://github.com/brandonperfetti/bp-portfolio/pull/629) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.18).

**Visitors**

- **No `[blocked]` beside a citation.** Corvus replies no longer run
  `rehype-harden`, which decided some links before Corvus's own link component
  saw them. A link still streaming renders as plain text until it is
  complete (#627).
- **Reply links are decided on the resolved URL.** A link counts as this
  site's only when the URL the browser would load is `http(s)` on this site's
  host. Links that look internal but resolve elsewhere, such as
  `//example.test/x` or a path with a tab or `/.//` in it, now get the
  external-link confirmation, which names the host the link goes to. An
  internal link moves within the site as before (#627).
- **Images in a reply show as their alt text.** A reply can no longer make
  the reader's browser load an image from any server. A link whose only
  content is an image with no alt text renders nothing (#627).

**External clients**

- **Corvus answers asked from bpOS stay within what bpOS renders:**
  paragraphs, bold, italic, one-level lists and links. A bpOS request tells
  the model to avoid headings, tables, code blocks, Mermaid, charts, images,
  raw HTML and nested lists, and to describe a shipping trend in words. Links
  are written as `[label](url)`, using the path the retrieved source gives.
  Main-site replies are unchanged (#623, #628).

**Developers**

- `CORVUS_REHYPE_PLUGINS` is Streamdown's default rehype list without
  `harden`. `raw` and `sanitize` stay, so sanitize is the one plugin between
  model-written HTML and the DOM, and a test pins what it removes.
  `resolveCorvusLink` is the one link classifier; `isInternalCorvusLink` and
  `classifyCorvusLink` are removed. `router.push` only ever receives a string
  that starts with exactly one `/`, or with `?` or `#` (#627).
- New `e2e/corvus-reply-links.spec.ts` clicks reply links through Next's
  real router on the production build, with a stubbed chat stream, so no
  model or key is involved (#627).
- The Build activity eval's bpOS scorer parses the answer and fails headings,
  tables, code, raw HTML and images (#623, #628).
- Sentry drops one more noise event: the rejection
  `Object Not Found Matching Id:<n>, MethodName:update, ParamCount:4`, which
  an email link scanner raises in its own browser. The filter matches only
  that value (#624).

## v2026.12.16

Corvus finds a passage by its exact words as well as by its meaning. A
Mermaid copy of the Build chart is hidden when it only repeats the native
figure, and keyboard focus survives a reply that re-renders. `/corvus` gets its
own tab icon. The contact route can take posts from bpOS, switched off until
its allowlist is set.

Release PR [#618](https://github.com/brandonperfetti/bp-portfolio/pull/618) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.16).

**Visitors**

- **Corvus finds exact names.** Retrieval runs a keyword search beside the
  vector search and merges the two by rank. A tool, repository, file or
  product name that appears in one passage can now reach the answer even when
  its meaning ranks it lower. The similarity floor is unchanged, so a question
  with no close passage still gets a decline (#616).
- **A duplicate Build chart is hidden.** When Corvus shows the native Build
  activity figure and its reply also draws the same chart in Mermaid, the copy
  is hidden once the reply finishes. Everything around it renders as written.
  The copy is hidden only when it is a true duplicate: Mermaid would draw it
  as the same chart, with the figure's metric, weeks and counts. Any other
  chart stays visible. A reply that holds nothing but the copy shows no
  bubble, and Copy still copies the whole reply (#614).
- **Keyboard focus stays put in Corvus.** When a reply re-renders as it
  finishes (a late footnote regroups it, or a duplicate Build chart is
  hidden), focus on a Copy Code or Copy button returns to the same button in
  the new render instead of dropping to the top of the page. If the button is
  gone with a hidden chart, focus moves to the figure's "View source on Build"
  link (#619).
- **`/corvus` has its own tab icon.** The Corvus mark is its tab icon and
  home-screen icon; every other page keeps the site favicon, and the CMS
  admin keeps it ahead of Payload's own (#621).

**External clients**

- bpOS's Contact app can post to `/api/contact` from its own origin, with the
  same rate limit, Turnstile check and validation as the site's form. This is
  inert while `BPOS_CONTACT_ALLOWED_ORIGINS` is unset: every request is
  answered exactly as before, and the bpOS origin is refused. The variable can
  enable only bpOS's approved `https:` origins; Corvus's chat route is
  unchanged (#613).

**Developers**

- One migration runs in the production build:
  `20261215_200000_corvus_keyword_search` adds a stored generated
  `search_tsv` column and a GIN index to `corvus_embeddings`. It writes no
  data. Adding the column rewrites the table once under a brief lock, and a
  chat turn that arrives then waits, bounded by retrieval's 5 s timeout.
  Rollback: `CORVUS_DISABLE_HYBRID=true` and a redeploy return retrieval to
  vector-only with no code change. `down` drops the index and the column,
  losing nothing, because the column is derived. Without the column, the
  keyword query fails, logs, and Corvus answers from the vector search alone
  (#616).
- The keyword query's 5 s bound holds in Postgres too: it runs with a
  transaction-local `statement_timeout`, so a slow one is cancelled and gives
  its pooled connection back instead of holding it until it finishes. The
  vector query keeps its client-side bound alone, as before (#616).
- Code, tests, fixtures and docs use a neutral sample employer, and the eval
  fixtures and their datasets changed together. The Resume fallback, shown
  only when Work History is empty, lists past roles only, with no current
  role, so no placeholder employer appears as a real one. The one-time CMS
  seed no longer carries that role (#612).
- Commit IDs quoted in the docs, this changelog and test comments point at
  commits in the current history (#611).
- New dependencies: `unified` and `remark-parse`, at the versions Streamdown
  already resolved, and dev `@types/mdast` (#614).
- `favicon.ico` moved, unchanged, from `src/app/` to `public/`: same URL,
  without Next's `?hash` cache-buster. The Corvus icons are generated from
  the committed SVG master by `pnpm icons:corvus` (#621).
- Sentry drops one more noise event: Clerk's script failing to load in the
  reader's browser (a blocker or filtering network), which `@clerk/shared`
  rethrows as an unhandled rejection. Clerk's own caught load report still
  reaches Sentry Logs (#620).

**Known limits**

- Contact CORS is off in every deployment. Turning it on: set
  `BPOS_CONTACT_ALLOWED_ORIGINS` in production to the bpOS origin, and add
  that host to the Turnstile widget's allowed hostnames (#571).
- A keyword match whose passage the embedding scores under the floor is still
  held out. Admitting one would change the decline rule, so it is a proposed
  follow-up (#616).
- A Mermaid chart that draws the Build data another way, such as bars beside
  the native line chart, stays beside the figure by design (#614).
- A script-driven `blur()` issued after a removal is already pending can be
  overridden by the focus restore; a real click or Tab can't reach this
  (#619).

## v2026.12.14

Line breaks in articles and case studies stay where the editor put them.
Work History gains ordered résumé highlights for bpOS. Corvus gains Build
activity answers and a bpOS chat path. Both Corvus additions ship switched
off in production and turn on in later rollouts.

Release PR [#608](https://github.com/brandonperfetti/bp-portfolio/pull/608) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.14).

**Visitors**

- A line break an editor places inside a paragraph of an article or a project
  case study now renders as a break, including inside a link. Before, the
  text on either side could run together. The article's copy-as-Markdown
  action keeps the break in paragraphs and quotes (#606, closes #599).

**CMS admin**

- **Work History** gains an optional **Highlights** list: short résumé bullets
  in the order bpOS should show them. Existing entries ship with an empty
  list and keep their description paragraph (#607).

**External clients**

- The v1 snapshot's `workHistory[].highlights` returns each entry's
  highlights as ordered strings, and `[]` when an entry has none. The
  `description` field is unchanged, so bpOS can fall back to it. The change
  is additive (#607).

**Developers**

- One migration runs in the production build:
  `20261213_194800_issue_593_work_history_highlights` adds
  `work_history_highlights` with row-level security. Rolling it back drops
  that table and any highlights in it. Work History rows and their
  descriptions survive (#607).
- Corvus can read Brandon's shipping activity from Build: up to ten recent
  shipments, or weekly merged pull requests and published releases for up to
  365 days. The chat renders the result as a chart or table with its date
  window, its metric definitions and a link to the Build view. A follow-up
  that only asks for a line, bar or table reuses the same data. Corvus is
  told to summarize that chart in prose instead of drawing a second one. If a
  reply still draws one in Mermaid, the copy stays beside the native chart
  (#601, #603, #605; #610 tracks hiding it).
- The Build reader is server-only and reads fixed hosts. Each deployment
  target needs its own token: staging reads `BUILD_CORVUS_STAGING_TOKEN` and
  also sends Vercel's Trusted Sources identity, and production reads
  `BUILD_CORVUS_TOKEN` and sends the bearer alone. Without the token,
  `getConfiguredBuildReader` returns nothing, Corvus registers no tools and
  its prompt is unchanged. Sentry redacts the identity header (#601, #602).
- The chat route can serve Corvus to approved bpOS origins. bpOS visitors
  share the portfolio's anonymous and signed-in limits, signed-in requests
  carry a verified Clerk bearer, and a dedicated OpenAI project key serves
  both the model and query embeddings. A missing or disabled provider, or a
  detected spend limit, answers `corvus_resting`; other errors while the
  answer streams get the normal retry message. An invalid bearer answers
  `sign_in_required`. The route takes this path only for an origin listed
  in `BPOS_CORVUS_ALLOWED_ORIGINS` (#604).
- New dependencies: `recharts` and `react-is` for the Build chart, and
  `@vercel/oidc` for the staging identity (#601, #602).

**Known limits**

- Corvus's Build tools stay off in production. Only
  `BUILD_CORVUS_STAGING_TOKEN` is set in Vercel, so production Corvus answers
  as before. They turn on after Build's own release ships and
  `BUILD_CORVUS_TOKEN` is set for production (#585).
- The bpOS chat path is off in every deployment: no `BPOS_CORVUS_*` variable
  is set, so every chat request takes the existing portfolio path. Turning it
  on follows the release: a spend-limit check on the dedicated provider, then
  a signed-in test from bpOS staging (#573).
- The highlights list ships empty. The approved bullets are entered in the
  CMS after the release (#593).

## v2026.12.11

Published projects can have their own case-study pages. RSS and bpOS use the
shared site description, and published changes can queue a bpOS rebuild.

Release PR [#600](https://github.com/brandonperfetti/bp-portfolio/pull/600) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.11).

**Visitors**

- Projects with a published case study have a page under `/projects/<slug>`
  and a link from the project card. A project without a case study returns
  404 at that detail URL. Renaming a published project preserves its old URL
  with a redirect, including a rename between unpublish and republish (#598).
- RSS uses the Site Settings description. Home and About use it when their
  own SEO descriptions are empty. About structured data uses it when the
  page's subtitle is empty (#595, #597).

**CMS admin**

- Publishing or changing a published project, post or certification queues
  a debounced bpOS build when the deploy hook is configured. Unpublishing or
  deleting published content also queues a build. Identity and Site Settings
  saves queue builds, while draft saves and autosaves leave the live site
  alone (#596).

**External clients**

- The v1 snapshot's `identity.summary` uses the Site Settings description.
  Its field type, the Identity name and the job title are unchanged (#595).
- Both LLM indexes list published project case studies. The sitemap also
  links their pages, and Corvus can cite them from indexed content (#598).

**Developers**

- Vercel runs migrations on staging and production. PR previews skip them
  even though they share the staging database (#589).
- The bpOS migration adds a deploy task value to both Payload job enums.
  Its rollback removes that task's jobs and log entries (#596).
- Projects and their latest versions track the last published slug. The
  migration backfills that value for published projects and adds project
  references to redirects. Rolling it back removes those destinations
  from existing project redirects (#598).
- The media backup check reports a copy failure separately from evidence
  that another store serves the asset (#587).

**Known limits**

- Case-study pages need published case-study content. The bpOS rebuild flow
  requires a configured deploy hook. Corvus's Build tools and charts are
  still in development.

## v2026.12.10

Projects can be drafted and unpublished, certifications become CMS content,
and bpOS gets one read-only snapshot of the site's public data. Corvus can
explain two engineering accounts Brandon approved.

Release PR [#590](https://github.com/brandonperfetti/bp-portfolio/pull/590) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.10).

**Visitors**

- Corvus can answer how Brandon kept review coverage through a release, and
  how he verified a fix across agent sessions, from two accounts he approved
  word for word. It answers at the account's level, cites the public record
  when there is one, and says the records are private when there is not. The
  answers start after the post-release Corvus sync writes the two accounts
  (#565).
- `/projects`, Corvus and the public API show published projects only. Every
  existing project is published by this release's migration, so nothing a
  visitor sees changes (#586).

**CMS admin**

- A new **Certifications** collection: name, issuer, issued and expiry dates,
  credential URL and id, badge, technologies, sort order, and a unique slug
  derived from the name. Entries are drafts until published, and the form
  refuses a credential URL that is not `https://` and an expiry before the
  issue date (#575).
- **Projects** gain three optional fields: a rich-text case study, a GitHub
  repository address kept apart from the live-site link, and a cover image.
  They ship empty (#578).
- **Projects can be drafted, published and unpublished** without deleting
  them. A new project is a draft until **Publish** is clicked; saving alone
  no longer puts it live. Each project's slug is unique, and locks when it is
  published: unlock it to change it. Unpublishing a project also removes it
  from Corvus (#586).
- The slug field outside Posts and Pages (Work History, Certifications,
  Authors, Categories, Tags) now says it is an addressing key, not a URL on
  this site, and that nothing redirects; Projects say the slug locks at
  publish. The field shows its required marker and validation error (#575,
  #586).

**External clients**

- `GET /api/public/v1/snapshot` serves one read-only JSON projection for
  bpOS: the identity, published projects, work history, tech stack, uses,
  published posts (gated ones without their body, scheduled ones left out)
  and published certifications, with explicit `null`s, absolute media URLs
  and no bare relation ids. It sends no CORS header, since bpOS reads it
  server-side at build time, and `OPTIONS` answers 405 (#583).
- The anonymous REST API returns published projects and certifications only
  (#575, #586).
- Over the API or MCP, a project created without `_status: "published"` is a
  draft, hidden from `/projects`, Corvus and the snapshot. A write that
  changes a published project's slug is ignored unless it also sends
  `slugLock: false` (#586).

**Developers**

- Three migrations run in the production build, in this order:
  - `20261208_195357_issue_566_certifications` adds `certifications`,
    `certifications_rels`, `_certifications_v` and `_certifications_v_rels`
    with row-level security, and one nullable column on
    `payload_locked_documents_rels` (#575);
  - `20261208_224352_issue_567_projects_case_study` adds three nullable
    columns to `projects`, with the cover image's foreign key and index
    (#578);
  - `20261209_185753_issue_581_projects_drafts` adds `_projects_v` and
    `_projects_v_rels` with row-level security, `_status`, and a unique slug
    index, and drops `NOT NULL` on `projects.title`. It publishes every
    existing project and seeds one version row for each. It refuses to run
    if two projects share a slug, which would fail the production build;
    production's 7 projects have 7 distinct slugs [measured 2026-12-09 via
    `GET /api/projects?limit=0`] (#586).
- A project's draft save or unpublish through the Local API without a
  transaction is refused with a 400 (`refuseDraftWithoutTransaction`), so
  Corvus's cleanup commits with the withdrawal (#586).
- A `certifications` cache tag, purged by the collection's change and delete
  hooks and listed in `/api/revalidate`'s fallback (#583).
- The approved accounts live in code (`src/lib/ai/approvedAccounts.ts`), and
  a guard refuses any URL in an account's text, and any source that is not
  a site path or a PR, issue or release in a listed public repository.
  `pnpm corvus:sync-github` writes them as one public chunk each, and a
  prompt rule applies only when one is retrieved. A new eval block fails the
  run when an unsourced account is given a link (#565).

**Known limits.** Three save-time gaps are closed by the snapshot only, and
the anonymous REST API still returns the stored values: a raw API write of a
numeric `0` expiry is stored as 1970-01-01 and an array slug as JSON text
(#575; the snapshot nulls the expiry and drops that certification), and some
blank case-study shapes are stored as blank (#578; the snapshot nulls them).
`repository` checks the GitHub address shape, not that the repository
exists, and the snapshot passes it through (#578). Rolling back the Projects
migration drops the publish state, and re-applying it publishes every project
again (#586). If a project's revision cannot be read after a save, its
Corvus rows are left as they were and the error is logged, so they can be
stale until `scripts/backfill-corvus-embeddings.ts` runs; they are never
deleted without the guard (#591).
One held-out phrasing of the second account's question still misses
retrieval (#565).

## v2026.12.09

Staging and production keep their media in separate stores, and the daily
media backup reads each one's files from its own store.
Release PR [#577](https://github.com/brandonperfetti/bp-portfolio/pull/577) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.09).

**CMS admin**

- Replacing, cropping or deleting a file on staging no longer deletes
  production's copy, and the same edit on production no longer breaks
  staging. On 2026-12-05 a CV replaced in production's admin removed the file
  staging's Download CV linked to (#548). Staging and PR previews have used
  their own store, `bp-portfolio-media-staging`, since 2026-12-08, so a
  preview deployment no longer holds a token that can delete production's
  media. Production's store and settings did not change (#572).

**Developers**

- From its first scheduled run after this release, the media backup reads
  production's files from `bp-portfolio-media` and staging's from
  `bp-portfolio-media-staging`, one `--origin` after each `--refs`. A file
  both databases name is copied once, from production's store, or from
  staging's when production answers 404. The check fails a file that is
  missing from, or unanswered by, any store whose database names it, even
  when the other store serves it. Logs still print counts and opaque ids only
  (#572).
- A new manual `seed` command copies a database's files from the R2 backup
  into a store, create-only. It checks size and sha256 against the manifest
  before uploading, and asks the Blob API rather than the CDN whether a file
  is there. It needs its own `MEDIA_SEED_BLOB_READ_WRITE_TOKEN`, and the
  backup and check still hold no Blob credential. `@vercel/blob` 2.3.1 is now
  a direct dependency, for the seed only (#572).
- A staging database restored from a production dump names files the staging
  store lacks: seed them before staging serves it. A local restore reads from
  the origin of the environment whose dump it is. `docs/MAINTENANCE.md`
  records the seed runbook, the order of steps when re-pointing an
  environment, and the undo; `docs/WORKFLOW.md` and
  `docs/CONTENT_WORKFLOW.md` describe the two stores (#572).
- `docs/AI.md` § Persona scope says what Corvus does since v2026.12.08:
  Brandon is its main subject, and it still helps with software engineering,
  product, technology, entrepreneurship and general questions. #560 changed
  how Corvus introduces itself, not what it answers (#580).

**Known limits.** A `check` run on its own trusts the backup's last manifest
rather than asking each store again; the scheduled job always runs the backup
first. When no store serves a file, the check's reason can still say another
store does; the check fails the file either way (#584). The undo in
`docs/MAINTENANCE.md` is written down but has not been tried, since trying it
would put staging back on the shared store. Moving primary media storage to
R2 stays deferred under #328.

## v2026.12.08.1

Corvus answers a follow-up question from the page its earlier question was
about.
Release PR [#564](https://github.com/brandonperfetti/bp-portfolio/pull/564) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.08.1).

**Visitors**

- Ask Corvus a follow-up that leaves its subject in your previous question,
  such as "What did he do before that?", and it now usually answers from the
  page about that subject and cites it, where it often cited nothing. A
  question that finds enough on its own is answered as before (#562).

**Developers**

- When the latest turn alone finds fewer passages than the window holds,
  retrieval also searches the previous user turn with it and fills only the
  empty slots. Both lookups keep the viewer's access, so a signed-out visitor
  still gets no gated passage. Such a turn pays one more embedding and query
  before its first token, and a topic switch with a thin window gets the
  earlier topic's passages after all of its own. `docs/AI.md` § Follow-ups
  records the rule and its measurement (#562).
- A new two-turn site-facts eval, "a follow-up refers back to an earlier
  turn", scores the second turn. Its new `cites-the-answering-page` scorer
  passes only on a citation of the page that answers the question, not of any
  role. The eval floors are unchanged (#562).

**Correction to v2026.12.08.** Its known limits said #560's staging index
repair for the work-history pages and the career-question rerun remained
open. Both had finished before that release merged.

**Known limits.** Only the previous question is searched, and some
follow-ups still miss: "At which job did that start for him?" after an AI
question is missed by every strategy measured (#562). Asked for a career
overview, Corvus sometimes puts his Senior Frontend Engineer title in 2025, the
year Brandon stepped up to lead; the page dates the title from 2024.
Two of three staging trials did. #562 does not change that one-turn answer;
it is tracked on #560, and #552 covers the title disagreement behind it.

## v2026.12.08

Corvus introduces itself as knowing Brandon's work, and its subtitle wraps on
a phone instead of being cut off.
Release PR [#563](https://github.com/brandonperfetti/bp-portfolio/pull/563) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.08).

**Visitors**

- On `/corvus`, the subtitle wraps at narrow widths where it ended in an
  ellipsis. The empty chat no longer invites questions about anything else
  on your mind; the `/` shortcut hint stays (#561).
- Corvus describes itself as knowing Brandon's engineering work, career and
  writing. It still answers general software, product and technology
  questions (#561).

**CMS admin**

- The title **Corvus** and the subtitle "Ask about Brandon Perfetti and his
  work." wait in an unpublished draft of the Corvus page. Publish it once this
  release serves production; until then `/corvus` keeps the title, subtitle and
  search description the CMS sets now (#561).

**Developers**

- The prompt-injection eval scorer treats the new prompt's opening line as a
  leak, as it did the old one; the eval floors are unchanged. `docs/AI.md` and
  `docs/PRODUCT.md` record the new direction (#561).

**Known limits.** #560's staging index repair for the work-history pages, and
the career-question rerun that follows it, remain open.

## v2026.12.06

Project cards show the technologies linked in Payload.
Release PR [#557](https://github.com/brandonperfetti/bp-portfolio/pull/557) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.06).

**Visitors and CMS editors**

- Cards on `/projects` show the selected technologies in the order set by
  the editor. Renaming or removing a technology refreshes the labels (#556).
- The Corvus and Agent Working Agreements entries are prepared separately
  in the CMS workflow (#550).

## v2026.12.04

Updates three dependencies to versions that address published security
advisories.
Release PR [#547](https://github.com/brandonperfetti/bp-portfolio/pull/547) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.04).

**Developers**

- The lockfile now resolves `ws` 8.23.1, `cross-spawn` 7.1.2, and Terser 5.51.4
  within their consumers' existing version ranges (#546). Other dependency
  alerts remain tracked in Dependabot.

## v2026.12.03

Media creates require an uploaded file. The approved Media ingest route
continues to accept images from its allowlisted sources.
Release PR [#545](https://github.com/brandonperfetti/bp-portfolio/pull/545) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.03).

**CMS operators and MCP users**

- The Media editor removes Paste URL. Upload a local file in the CMS, or
  use the approved ingest route for a supported source URL. Standard REST
  and MCP Media creates reject URL-only requests (#533, #544).

## v2026.12.02.1

The contact form gets real labels, Corvus answers career questions from the
work history and can describe three private repositories, and new media
uploads can no longer overwrite an image the other environment serves.
Release PR [#532](https://github.com/brandonperfetti/bp-portfolio/pull/532) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.02.1).

**Visitors**

- The contact form's four fields have visible labels and names, so screen
  readers, autofill and agents can tell them apart. On a touch screen the
  field text stays 16px, so an iPad no longer zooms in on focus (#456).
- Nine links and buttons in the header, footer, article bylines, social links,
  tech cards and Corvus chat hover to a teal you can read in light mode
  (7.53:1 on white, where it was 2.42:1 or 3.66:1). A hovered header link no
  longer looks like the active one (#464).
- Broad career questions to Corvus ("what has he done in his career", "what
  roles has he held") cite the work history and its `/work` pages first, where
  they cited `/about` and the GitHub profile README. `/about` can still appear
  alongside (#529).
- Corvus can describe three of Brandon's private repositories (`alchemist-ui`,
  `claude-skills` and `build`) from a short summary he wrote, and still never
  sees their code. They reach Corvus at the next sync, Sunday's or one run by
  hand (#530).
- Error reports from the Clerk webhook no longer carry your Clerk user id
  (#506).

**CMS operators and MCP users**

- If you ask for a second password-reset email and that email fails to send,
  the link from the first email still works (#505).
- Updating a published page through the API or MCP with a `select` projection
  no longer takes it out of Corvus until its next full save (#524).
- Moving a section twice in one request moves its pages both times, and
  restoring a section to a version at another path works, where it failed with
  a 400 (#525).
- A new upload to the media store gets a name of its own, such as
  `cover-1-<random>.png`, so a staging upload can no longer replace an image
  production serves. Existing images keep their names. `POST /api/media/ingest`
  returns the stored `url` and `filename`, and a 500 with the new id if it
  cannot read them back (#528).

**Developers**

- The production build runs one migration: the `identity.job_title` column
  default becomes "Senior Frontend Software Engineer". No rows change, and
  `down` restores the old default (#521).
- The eight pagination e2e specs run in CI: the e2e seed writes 24 posts, 60
  tech rows, 60 uses rows and 48 projects. The page sizes move unchanged to
  `src/lib/listPageSizes.ts` (#526).
- The private-repository sync reads each entry's `description` and `topics`
  from GitHub's metadata endpoint, with its own read-only
  `CORVUS_GITHUB_PRIVATE_METADATA_TOKEN` Actions secret, and the owner's values
  win. Its counts line gains `githubMetadata=` and `githubMetadataFallbacks=`
  (#527).
- A section move's page updates run on their own `req.context`, so the
  cascade's flags no longer stay on the caller's (#525).
- `docs/cover-history.json` records the approved post 52 cover replacement
  (#531).

**Known limits.** Deleting a media row, replacing its file, or editing its crop
or focal point still deletes its old object, which the other environment may
use under the same name; separating the stores stays with #328. Re-uploading a
file stacks suffixes (`a-X.png` becomes `a-X-Y.png`). The career nudge also
reaches a few questions that only sound like career ones, such as "background
jobs" or "ARIA roles"; it changes their order, never what counts as grounded.
The career answers and the private-repository answers are not yet checked on
production (#236, #193).

## v2026.12.02

Future-dated posts stay out of article lists, a save whose commit failed is
reported as an error, and moving a published section keeps its pages' drafts
as drafts.
Release PR [#520](https://github.com/brandonperfetti/bp-portfolio/pull/520) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.02).

**Visitors**

- Articles Archive and Post Rollup blocks no longer list a post before its
  publish date, as `/articles` already did. A post can take six hours or more
  after its date to appear, until the cached list refreshes (#515).

**CMS operators and MCP users**

- A save that loses its database connection while it commits returns an error
  (HTTP 503) asking you to reload and check, where it used to report success
  for a save that may not exist. The connection can drop after the save was
  stored, so look before saving again (#516).
- Moving or renaming a published section keeps what its pages and placed posts
  show. A page with unpublished edits stays published with its published
  content, and its draft stays a draft, now with its new preview path. Before,
  the move published the draft or took the page offline (#517).
- If a page below is saved as a draft during the move, the move is refused
  with a 409 and undone; save again. A bulk update that moves several sections
  is undone when one fails. Check the pages afterwards: rarely, another page in
  the same call is still saved (Known limits) (#517).

**Developers**

- The job runner and Local-API scripts also get the error for a failed commit
  (#516).
- A move of published descendants with `disableTransaction: true` is refused
  before anything is written (#517).

**Known limits.** A Pages autosave during a section move can be refused, or
keep its draft's old preview path until the next save. In a failed bulk move,
Payload still lists the pages it undid as saved, and rarely another page in the
same call can be saved after the rollback. Moving a section twice with one
request object leaves its pages behind (#518), and restoring a section to a
version at another path fails while it has pages below it (#519); both are in
earlier releases too.

## v2026.11.30

Payload moves to 3.94.2, browser error reports redact more email addresses, and
scheduled publishes get a runner that stays off until the owner turns it on.
Release PR [#514](https://github.com/brandonperfetti/bp-portfolio/pull/514) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.30).

**Visitors**

- Browser Sentry events also redact email addresses in extra data, stack
  frames, exception types and trace headers (#507).

**CMS operators and MCP users**

- Schedule publish has a runner, and it is off: nothing scheduled runs by itself
  until the owner sets its secret, as before. Once on, it publishes and
  unpublishes what is due, as the account that scheduled it. It is called every
  15 minutes, but can start hours late, does not retry a schedule that failed,
  and refuses one more than six hours late. A future `publishedAt` is not a
  schedule. Read what is stored before turning it on: `docs/MAINTENANCE.md`
  § Scheduled publishes (#512).
- Saves, schedules and deletes of the same post wait for each other. Scheduling
  a post that is gone is refused. A change to an account that was deleted, or
  whose email or password changed meanwhile, is refused with a 409 (#513).
- An MCP request carries one message. A batch of more is refused (#497, #513).
- The drafts-only account role was built and removed again before this release.
  Every account has the whole CMS, as before (#497, #513).

**Developers**

- Payload is 3.94.2, React is 19.2.9, and Node must be `^22.23.5` or
  `>=24.22.3 <25`. A connection lost while a migration commits still stops
  `payload migrate` (#508).
- Two migrations. The first adds four columns and the second leaves them unused,
  with every account an owner and a check that keeps it so. The second refuses
  while an account is not an owner. See `docs/MAINTENANCE.md` § Account-role
  columns (#497, #513).
- A post update or delete needs a transaction: with `disableTransaction: true`
  and none of its own it is refused (#497, #513).
- Sentry events and spans leave out a list of request headers that hold
  credentials, the `Authorization` header and cookies among them (#512).

**Known limits.** Deploy while nobody edits: the migrations lock the users, posts,
post versions and media tables. Reads of them wait too, and a save can collide
with the first migration, which has no lock timeout. A migration that fails or is
cancelled before its commit leaves nothing of itself behind. If the connection is
lost during the commit, it may have been applied, together with its record.
Either way the build can be run again. When two saves of one post overlap, the
later one also stores the fields it read before the first, as in earlier
releases.

## v2026.11.29

Database pool waits are bounded, shared links to CMS pages preview as
themselves, and browser telemetry redacts email addresses.
Release PR [#503](https://github.com/brandonperfetti/bp-portfolio/pull/503) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.29).

**Visitors**

- A shared link to a CMS page previews as that page instead of the homepage
  (#493).
- `llms.txt` lists the newest articles by publish date. The RSS channel and
  identity fallbacks give the current job title. The Corvus composer stays
  clear of the consent notice on phones (#494).
- A cold proxy answers its first request before Sentry loads (#501).
- Browser Sentry events, logs and traces redact email addresses in the
  covered fields before they are sent (#487).

**CMS operators and MCP users**

- A request that cannot get a database connection within 10 seconds fails
  with an error instead of waiting (#502).

**Developers**

- The database pool has a wait limit, and the Corvus indexing hooks install
  even when the first database connection attempt fails. See
  `docs/PAYLOAD.md` (#502).
- `docs/ANALYTICS.md` records why the desktop Speed Insights p75 is not a
  reader target (#500).

**Known limits.** Under heavy load, a CMS save can end with the timeout error.
A Payload upgrade follows this release. The
deadline around Corvus refresh work, freshness-probe refinements and private
repo metadata remain tracked in #461, #485 and #470.

## v2026.11.28

Automatic Analytics grants now stay in memory, and the site improves
CMS reads, article navigation and Corvus context.
Release PR [#486](https://github.com/brandonperfetti/bp-portfolio/pull/486) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.28).

**Visitors**

- Automatic Analytics grants in regions that do not ask are now held in
  memory. Explicit cookie choices still persist. The release removes older
  stored automatic grants that match the recorded marker and grant shape
  (#375, #478, #484).
- Forms load Turnstile on first focus. The cookie dialog's updated
  subtitle names the services that load independently of Analytics. The
  production subtitle edit follows deployment of the #479 migration.
  The lead article cover loads
  eagerly, prose measures at most 65ch, and lighter-theme link and badge
  colours use updated contrast tokens (#477, #479, #469, #482, #466).
- Explorer filters follow links to the current URL. Corvus can name its
  host page and retrieve published page text and owner-written summaries
  of private repositories (#453, #460, #463, #465). Corvus refreshes only
  committed content, so a rolled-back publish or page move cannot introduce
  new text or citations (#462).

**CMS operators and MCP users**

- Full-list reads return all matching CMS rows. Publish-state changes
  refresh dependent cached reads, and non-moving drafts can be saved
  without tripping the unpublish guard (#441, #450, #467).
- The cover pilot uses the approved imagery profile. Cover history
  records the GPT Image 2 cover used for post 62 (#439, #474).
- Operators can run the REST and MCP publish-to-sitemap freshness probe.
  Both modes passed on staging. Production execution remains a separate
  owner decision (#473, #485).

**Developers**

- pnpm is pinned to 12.16.1 and local servers use ports 6001–6029.
  Syntax highlighting now uses refractor 5, and Partial Prefetching is
  explicitly disabled while the current behavior is retained
  (#472, #447, #471, #440).
- The Corvus OpenAI fallback is now `gpt-5.6-luna` when
  `AI_CHAT_MODEL` is unset (#457).
- The cut adds the read-only CMS Domain Agent and tightens several
  consent, explorer and integration test fixtures (#459, #442, #444,
  #445, #448, #449).

**Known limits.** A prefetched link can use the old region until a request
reaches the server. The owner accepted that window in #484. Browser Sentry
redaction, the shared Blob risk, freshness-probe refinements and private
repo metadata remain tracked in #480, #452, #485 and #470.
Production has an `AI_CHAT_MODEL` setting. The effective model still
needs confirmation after deploy (#238).

**Consent verification before release.** Checks 4 and 6 passed on staging
at `6734d3a0`. Check 6 used a simulated old browser record. Checks 1, 2, 3
and 5 passed on the same runtime in a local production build with simulated
regions and the real Google tag. The browser intercepted measurement requests.
Brandon accepted the combined evidence. Google Analytics is configured only
for production, so live staging Analytics remains unverified. Production
smoke checks follow the merge.

## v2026.11.24.1

This release ships the GitHub authentication code behind its server flag and
adds the BP release runbook.
Release PR [#437](https://github.com/brandonperfetti/bp-portfolio/pull/437) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.24.1) ·
carries #433 and #435.

**Visitors**

- Buttons honor reduced motion by disabling transitions when requested.
- The sign-in and sign-up forms support GitHub in environments where the
  connection and server flag are enabled. Production continues to offer
  Google and email at this cut (#431, #433).

**Developers**

- After Brandon merges a qualified release PR, the designated release lane
  can verify the merge, push its annotated tag and publish the GitHub Release
  under the documented standing grant (#432, #435).

**What this release leaves.** The production GitHub connection and flag stay
off. Partial Prefetching is a separate follow-up (#436).

**Not proven before release:** Fresh GitHub sign-up, continuity of the original
Clerk user ID, cancellation and recovery, sign-in that transfers to sign-up,
and live mailing-list consent. Brandon completed GitHub sign-in and returned
to the staging home page signed in on `642f416c`. Production smoke checks
follow the merge.

## v2026.11.24

Readers can sign in through the site's own form, and the cover workflow now
documents how to check for an existing upload and recover after an uncertain
response.
Release PR [#434](https://github.com/brandonperfetti/bp-portfolio/pull/434) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.24) ·
carries #428, #429 and #430.

**Visitors**

- **Sign in with password, an email code, or Google.** The new form matches
  sign-up and handles password reset and new-device verification on the site
  (#379, #428).

**Content operators and developers**

- Check the full Cloudinary public ID with the authenticated single-resource
  lookup while holding the writer assignment. The writer keeps that
  assignment through reconciliation. If the outcome remains unresolved,
  stop uploads to the folder and escalate to Brandon without retrying (#427, #429).
- The imagery guide now includes draft machine-readable settings for cover
  recipes (#430).

**What this release leaves.**

- The imagery guide remains draft and post 61's A2-1 candidate remains on hold.
  The cover rotation follow-up stays open (#423).

**Not proven before release:** Google sign-up from `/sign-up`, the
Google sign-in transfer to sign-up for a new address, and delivery of
the Device Trust code to Brandon's first test address. Device Trust
was exercised after password sign-in. The live Google callback did
not present a separate Device Trust challenge. Brandon completed email sign-up on staging from his phone after
receiving the verification code. Production sign-in and sign-up smoke
checks follow the merge.

## v2026.11.23

A subscriber whose address has a `#`, `?` or `/` in it now reaches their own
list entry, a sign-up that also wants a phone verified says at once that it
can't finish instead of after the code, and the CMS refuses a page saved
under `/account`, `/sign-in` or `/sign-up`, where it could never render.
Release PR [#426](https://github.com/brandonperfetti/bp-portfolio/pull/426) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.23) ·
carries #420, #422, #424 and #425.

**Visitors**

- **An address with `#`, `?` or `/` before the `@` reaches its own list
  entry.** Before this release, `reader#tag@example.test` was looked up as
  `reader`, so confirming the newsletter from the emailed link, ticking the
  contact form's subscribe box, or opting in at account sign-up could
  reach another reader's entry or none. Each now finds the address as
  given. A plain or `+` address behaves as before (#418, #422).
- **A sign-up that also needs a phone verified says so at once.** Where a
  sign-up asks for both the email and a phone number to be verified, the
  form used to show the email-code step anyway, and after the code it
  discarded the attempt; a Google visitor was then told to sign up with
  Google, the route that had just failed. Now the code step is shown only
  when the email is the one thing left to verify. Otherwise the email route
  says it couldn't finish before any code is sent, and a Google sign-up gets
  the message that points to email and a password. Phone is off on
  production, so no visitor can reach this today (#386, #425).

**CMS admin**

- **A page saved at or under `/account`, `/sign-in` or `/sign-up` is
  refused.** Each of those is an app route that serves every path beneath
  it, so a Pages document there used to publish, could be sitemapped, and
  never rendered. The save now fails with "“/account” is owned by the
  application, so a document saved under it could never be served. Pick a
  different first segment." The same check covers a post placed under a
  parent page. Other paths, such as `/tech/ai`, save as before (#400, #424).

**MCP clients**

- A page created or updated through the MCP server at or under the same three
  segments is refused with the same message, since it runs the same save
  check (#400, #424).

**What this release leaves.**

- **Draft-only pages under the three segments were not checked.** No
  published page sits there on production or staging (the public pages API,
  15 documents each), but a public read cannot see drafts or versions. A
  draft there would now fail on its next save (#424).
- **The cover guide is a draft.** `docs/CONTENT_IMAGERY.md` is
  `status: draft`, so it tells agents to generate no cover until Brandon
  approves it; #415 stays open until then, and posts 40, 46 and 52 over the
  rotation cap are #423 (#420).

**Not proven before release:** a live Resend request with an encoded
address; what is proven is the real SDK against a stubbed `fetch`, asserting
each exact path, and that Resend decodes the path is inferred from standard
routing and from the removal command that already relies on it. The sign-up
form against a Clerk instance that verifies phones; what is proven is the
form against a fake of Clerk's fields. The page refusal on a deployed admin.

**Developers**

- New `contactSelector(email)` in `src/lib/email/contactSelector.ts` is the
  one helper for every Resend call that addresses a contact by email, since
  `resend@6.18.1` puts the address into the request path unencoded:
  `captureContact`'s lookup, resubscribe update, read-back and segment calls,
  `findContactIdByEmail`, and `removeContactByEmail`, which drops #419's
  inline form. It encodes the address as one path segment and puts back
  only `+` and the last `@`, which Sentry's `redactEmailAddresses` matches,
  so the address in a breadcrumb or span path is still redacted whole;
  `sentryConfig.test.ts` checks that over every printable ASCII character. The create still sends the address raw in
  its JSON body. The removal path now sends `+` literally where #419 sent
  `%2B` (#418, #422).
- `SignUpForm`'s `needsEmailCode()` is true only when `email_address` is the
  only unverified field and nothing is missing, and `onVerify`'s fallback
  picks its message by route through `unfinishedMessage()`. `docs/AUTH.md`
  and the `docs/JOURNEYS.md` Sign up row say so (#386, #425).
- `CODE_OWNED_FIRST_SEGMENTS` (`src/fields/slug/documentPath.ts`) gains
  `account`, `sign-in` and `sign-up`; `RESERVED_PAGE_SLUGS` is unchanged but
  for its TSDoc. `docs/NAVIGATION.md` says the save is refused (#400, #424).
- Cover work has its own route: `docs/CONTENT_IMAGERY.md` (photographic
  covers; agents generate with GPT Image, never Midjourney; an exact-id
  pre-check before any Cloudinary upload, because `sign-upload` overwrites;
  Brandon approves every attach) and `docs/cover-history.json`, the 53 live
  covers with their final prompts; `AGENTS.md` routes cover work there. The
  code-rendered cover tooling moved from `tools/covers/` to
  `archive/code-rendered-covers/`, with an archive note in its README and
  the old §9 spec kept in its `HISTORY.md`, and `CONTENT_STYLE.md` §9 and
  `CONTENT_WORKFLOW.md` point to the new guide (#415, #420).
- No Payload schema change, no migration and no new env var.

## v2026.11.22

A form submitted before the spam check has loaded now waits for it instead
of failing, Corvus answers "Do you store messages?" from the retention
policy, a subscriber with no account can be taken off the list with one
command, and a plain `git add` no longer picks up a real env file. Release PR
[#421](https://github.com/brandonperfetti/bp-portfolio/pull/421) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.22) ·
carries #414, #416, #417 and #419.

**Visitors**

- **An early submit no longer gets a 403.** Before this release, pressing
  Send on the contact form or the "Stay up to date" form before the
  Turnstile widget had loaded sent the request without a token, and the
  server refused it where Turnstile is enforced. The form now waits for the
  widget, up to 5 seconds, and the whole check is bounded at 15 seconds from
  the press. If the check really does time out, the form sends nothing,
  keeps what was typed, and says "The spam check is taking longer than
  usual. Please try again in a moment." A blocked or failed script still
  sends without a token and the server decides, as before. Where chat
  protection is on, Corvus chat also waits for the widget; on a timeout it
  still sends without a token (#405, #417).
- **The contact form's messages are announced to screen readers.** Its
  feedback is now a polite live region that is always on the page, so the
  success, error and timeout messages are read out as they appear (#417).
- **Corvus answers "Do you store messages?" from the published retention
  policy.** That question, and others like it ("Does Corvus keep any
  data?", "How long do you keep…?"), now bring in the retention passage, so
  Corvus answers with what it keeps and for how long and cites `/privacy`.
  Before, the question reached Corvus with no policy passage at all (#410,
  #416).

**What this release leaves.**

- **There is still no unsubscribe page on the site.** A subscriber leaves
  through the unsubscribe link in each Resend broadcast, or by asking
  Brandon, who removes them with the new command below. Nothing has been
  sent to the list yet, so no delivered email has been checked for the link;
  `docs/AUTH.md` § Leaving the list says to test it before the first send
  (#365, #419).
- **Other Resend contact calls still put the address in the URL
  unencoded**: the contact lookup the Clerk webhook uses, and
  `captureContact`'s lookup, update and segment calls. An address with `#`,
  `?` or `/` in it can miss its contact there. That is #418; this release
  fixes only the new removal lookup (#419).
- **Corvus's retention routing is a pattern list**, so wordings it doesn't
  cover still miss the passage; `docs/AI.md` § What Corvus keeps names the
  rules and their accepted false positives (#416).

**Not proven before release:** the Turnstile wait on a deployed build with
the real widget; what is proven is the hook and both forms by component and
hook tests, with Cloudflare's timeout codes injected. A live removal against
Resend with the production key. Corvus's retention answer in production;
what is proven is the keyed eval against the production model (`eval:ci` 89%
before and after, against the 80% floor).

**Developers**

- `.gitignore` ignores `.env*` at any depth and in any case, re-including
  only the root `.env.example`. `scripts/env-files-ignored.test.ts` (unit
  tier) checks sample names with `core.ignorecase=false`, as on CI, and fails
  if any tracked file other than the root example starts with `.env`, which
  catches a `git add -f`. `docs/SECURITY.md` § Secret handling says what the
  rule does not cover: a deeper `.gitignore` can re-include a name, and
  `prod.env` is outside it (#261, #414).
- `useTurnstileToken` has a new `requestToken()` returning `token`,
  `inactive`, `unavailable` or `timeout` (Cloudflare's 1106xx codes count as
  `timeout`). Calls run one at a time, since tokens are single-use, and a
  timeout resets the widget. `getToken()` keeps its shape. The ten-second
  load timer that marked a slow script failed for the whole page is gone
  (#405, #417).
- New admin command for a "please remove me":
  `pnpm exec payload run scripts/remove-contact.ts -- <address>`, with that
  environment's `RESEND_API_KEY`. It prints `removed`, `absent` or
  `unconfirmed` (exit 1) and keeps the address out of its logs. Use
  `pnpm exec`, not `pnpm payload`, which prints the address. It calls the
  new `removeContactByEmail` in `src/lib/email/resendContacts.ts`. The
  existing `removeContact`, which the Clerk webhook uses, now returns true
  only on Resend's `deleted: true` and logs an error's name and status, not
  its message, which can echo the address. `docs/AUTH.md` § Leaving the list
  is the runbook (#365, #419).
- `isCorvusRetentionQuestion` gains three patterns (`src/lib/ai/aboutCorvus.ts`).
  The pattern check that #401's non-answer was scored by is replaced by an
  AI-graded check, `neverDeniesThePublishedPolicy` in
  `evals/graded-scorers.ts`, on Brandon's decision. It keeps the reported
  name `never-disclaims-the-published-policy`, and
  `evals/graded-scorers.test.ts` pins its question and score map without a
  model call. The what-Corvus-keeps block gains "Do you store messages?". No
  eval floor changed (#410, #416).
- No Payload schema change, no migration and no new env var.

## v2026.11.21.1

The newsletter form asks the reader to confirm by email before anything is
added, a reader who unsubscribed can rejoin that way, and a failed Resend write
no longer reads as subscribed. Release PR
[#413](https://github.com/brandonperfetti/bp-portfolio/pull/413) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.21.1) ·
carries #411.

**Visitors**

- **The "Stay up to date" form is double opt-in.** Submitting it adds
  nothing to the list. It sends one email to the address, with a link to
  `/newsletter/confirm`, and answers "Thanks. Check your inbox for a link to
  confirm." Opening the link changes nothing either, because mail scanners
  open links; the address joins only when its owner presses **Confirm** on
  that page. Each link works once and stops working after 3 days. Brandon
  chose double opt-in for every Newsletter Signup sign-up, new or returning,
  on #411, replacing the single opt-in of v2026.11.21 (#411).
- **A reader who unsubscribed can rejoin.** Confirming from the emailed link
  clears an earlier unsubscribe, and the site reads the contact back before
  saying "You're subscribed." Only the confirmation does this; an old link
  confirmed again after an unsubscribe answers "This link has already been
  used." and changes nothing (#407, #411).
- **A failed write says so.** When Resend refuses or cannot be reached, the
  form answers "Couldn't sign you up right now. Please try again later.", and
  the confirm page says it couldn't confirm, instead of a success. Every
  address still gets the same answer, so no reply shows who is on the list
  (#409, #411).
- **Signing up, the contact form's opt-in and the newsletter all add an
  existing contact to the list's segment.** Before this release only a new
  contact got the segment (#406, #411).
- **No capture path creates an existing contact blind.** On v2026.11.21
  the newsletter form, Clerk sign-up and the contact form's opt-in all
  created the contact without looking it up. A live Resend test after #411
  merged found that creating a contact that already exists returns the same
  contact and flipped an unsubscribed one back to subscribed; the connector
  used may have sent `unsubscribed: false` by default, so a plain create may
  not do that. If it does, anyone could put an unsubscribed address back on
  the list through the newsletter form, which asked for no proof of owning
  the address, and sign-up or the contact form could override a past
  unsubscribe without a confirmation. The newsletter form now only sends a
  confirmation email; sign-up and the contact form look the contact up
  first, create only an absent one, and never re-subscribe anyone (#406,
  #411).
- **Sentry no longer records email addresses from requests.** Resend puts
  the address in its URL path and Sentry records request paths and bodies,
  so error and performance reports from the forms could carry it. The server
  and edge configs now redact addresses from the request on error and
  transaction events, and from breadcrumbs and spans, for every route. An
  exception message or log line is not redacted (#411).

**What this release leaves.**

- **`/privacy` still describes the single opt-in form.** Its "Stay up to
  date" paragraph says the address is added on submit. The replacement text
  is on #407 and #411; Brandon replaces it in the CMS after the merge. This
  release does not edit the page.
- **Someone can still send one confirmation email to an address that isn't
  theirs.** Only the owner can confirm it. The submit route's per-IP rate
  limit, and Turnstile where its key is set, bound how often; there is no
  per-recipient cooldown (#411).
- **Two links for one address.** An address that signs up twice within 3
  days holds two links, each usable once, so the second can still re-subscribe
  after an unsubscribe until it expires (#411).
- **Each capture makes 2 to 5 Resend calls where it made 1** (more when a
  contact has many pages of segments), so a burst is likelier to hit
  Resend's rate limit, which the form answers with the 503 above (#411).
- **A submit made before the Turnstile widget has loaded** can still get a
  403 where Turnstile is enforced (#405).

**Not proven before release:** a real submit, email and confirmation through
the site on a deployed build; Resend is never configured in CI. What is proven
is the routes, the token, the capture helper and the confirm page by unit and
component tests, and Resend's behavior by the live test on #407 (2026-11-21,
through the Resend connector, not the site's code): `unsubscribed: false`
re-subscribes a contact. Segment adds were not tested live.

**Developers**

- New `/api/newsletter/confirm` and the `noindex` page `/newsletter/confirm`.
  `/api/newsletter` now sends the confirmation email (`emails.send` from
  `CONTACT_FROM_EMAIL`) and makes no contact call. The confirm route has its
  own limiter bucket, `newsletter-confirm:<digest>`, and no Turnstile; the
  token is the proof. `guardPublicForm` takes `{ turnstile: false }` (#411).
- New `src/lib/email/newsletterConfirmToken.ts`: a stateless token holding the
  address and a 3-day expiry, sealed with AES-256-GCM under a key
  HKDF-derived from `PAYLOAD_SECRET`. **No env var is added**, and rotating
  `PAYLOAD_SECRET` voids unconfirmed links (`.env.example`). Only the
  canonical base64url spelling verifies (#411).
- New `src/lib/email/newsletterTokenUse.ts`: each link is claimed once in
  Upstash (`SET NX` on a digest of the token). **In production without
  Upstash the confirm route answers 503**, with no per-instance fallback;
  staging and preview run as production, so they need Upstash too. A join
  that fails before the list could change frees the claim for a retry; a
  later failure keeps the link used (#411).
- `captureContact` looks the address up, creates only an absent contact,
  adds an existing one to the segment if missing (every page of segments is
  read), and with `rejoin` updates and reads back an unsubscribed contact. It
  returns an outcome and never throws. The two newsletter routes report a
  failure as `NewsletterCaptureError`, tagged by stage, with no address; the
  webhook and the contact form ignore the outcome (#406, #407, #409, #411).
- `src/lib/observability/sentryConfig.ts` holds the address redaction for
  `beforeSend` and `beforeSendTransaction` (the event's `request`),
  `beforeBreadcrumb` and `beforeSendSpan`, including JSON bodies, addresses
  written with unicode escapes and internationalized addresses
  (`reader@bücher.de`, plain or percent-encoded). The pattern scans in linear
  time; before this release's review it was quadratic on a long run with no
  `@` (#411, #413).
- No Payload schema change and no migration. `docs/AUTH.md`,
  `docs/FEATURES.md`, `docs/SECURITY.md`, `docs/JOURNEYS.md`,
  `docs/ARCHITECTURE.md` and `docs/NAVIGATION.md` describe the two-step path
  (#411).

## v2026.11.21

The Newsletter Signup form subscribes again, Corvus answers what it keeps of
a conversation and cites `/privacy`, and the contact form's rate limiter no
longer stores a visitor's raw IP. Release PR
[#408](https://github.com/brandonperfetti/bp-portfolio/pull/408) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.21) ·
carries #402, #403 and #404.

**Visitors**

- **The "Stay up to date" form works.** The Newsletter Signup block's form
  posted to `/api/mailinglist`, a route that no longer existed, so every
  submit failed. It now posts to `/api/newsletter`, which adds the address
  to the same Resend list as the sign-up and contact-form opt-ins.
  Submitting the form is the opt-in; there is no confirmation email. Every
  valid address gets the same answer, whether it was new or already on the
  list. The form runs the same invisible Turnstile check as the contact
  form, its submit button is named "Subscribe" for screen readers, and its
  result is announced as a polite status (#367, #404).
- **Corvus says what it keeps of a conversation.** Asked "Does it store my
  conversation?" or "What do you keep?", Corvus now answers from the
  privacy page and links `/privacy`: messages go to OpenAI and are not saved
  to a database, OpenAI may keep them for a limited time to check for abuse,
  and a message count is kept against a scrambled IP for 30 days, or against
  the account when signed in. Before this release it said it had no verified
  retention policy (#401, #403).
- **The contact form's rate limit stores no raw IP.** Its Redis key is now
  the same HMAC digest of the IP that chat already uses. The limit itself is
  unchanged; each visitor's one-minute window starts over once, on deploy
  (#364, #402).

**What this release leaves.**

- **`/privacy` does not mention the newsletter form yet.** Its Turnstile
  sentence names only the contact form. #404's PR body has suggested text
  for the CMS; the page is not edited by this release.
- **Single opt-in, by Brandon's choice** (2026-11-21, #404). Like the contact
  form's box, the newsletter form does not prove the visitor owns the
  address, so someone could subscribe an address that isn't theirs.
- **A failed Resend write still reads as subscribed.** The form gives one
  answer for every valid address so it never reveals who is on the list,
  and that answer is also given when Resend refuses the write or cannot be
  reached; the address is then not captured (#409).
- **A reader who unsubscribed may stay off the list** after submitting the
  form again: the route never asks Resend to clear an earlier opt-out, and
  how Resend treats that create is not verified. Brandon decided such a
  reader should be able to rejoin; that is #407. An address already
  in Resend is not added to the segment (#406), and a submit made before the
  Turnstile widget has loaded can get a 403 where Turnstile is enforced
  (#405).
- **Corvus's retention passage is a copy of the privacy page**, kept in step
  by hand: a change to the page's "Corvus, the AI assistant" section needs
  the same change to `ABOUT_CORVUS_PRIVACY_PASSAGE`. Questions that name no
  object, such as "Is this private?", still miss it (#403), and so does "Do
  you store messages?", whose object has no "my" (#410).

**Not proven before release:** a newsletter submit from a published page
reaching the real Resend list; what is proven is the route and the form, by
route and component tests and a `next dev` server with a fake key, which
Resend refused. Corvus's retention answer on a deployed build; what is proven
is the keyed eval against the production model
(`eval:ci` 88% against the 80% floor). The contact limiter against a real
Upstash store; its key and rate were proven against the real limiter module
with the Upstash client faked.

**Developers**

- New `src/lib/security/publicFormGuard.ts`: `guardPublicForm` holds the
  public-form guards in `/api/contact`'s order: same-origin, a per-IP limit
  at `mailingListRatePerMinute` keyed on `anonIpKeyDigest(ip)`, a fail-closed
  503 with a redacted Sentry report when the limiter store fails, and
  Turnstile when `TURNSTILE_SECRET_KEY` is set. `/api/contact` and the new
  `/api/newsletter` both call it, with keys `contact:<digest>` and
  `newsletter:<digest>`; `LimiterSurface` gains `newsletter` (#402, #404).
- `/api/newsletter` answers 503 when `RESEND_API_KEY` is unset, and 200 with
  one constant message for every valid address. `CORVUS_MAILINGLIST_RATE_LIMIT_PER_MINUTE`
  now sets the rate for both forms, one bucket each, and `.env.example` says
  to set the Turnstile keys as a pair. No env var is added (#404).
- New `ABOUT_CORVUS_PRIVACY_PASSAGE` (collection `about-corvus-privacy`,
  source `/privacy`) and `isCorvusRetentionQuestion`, wired into
  `withAboutCorvusSnippet`; when both passages apply, this one goes first.
  `docs/AI.md` § What Corvus keeps records the hand-sync duty, and a new eval
  block in `evals/corvus-subjects.eval.ts` grades the facts and the `/privacy`
  citation. No eval floor changed (#403).
- `docs/SECURITY.md` gets a "Redis keeps no raw IP" rule naming every
  IP-derived key (#402, #404).

## v2026.11.20

Account sub-pages load directly, the cookie dialog's Analytics sentence is
served as the CMS stores it, and Corvus learns whether Clerk is on from the
page it renders in. Release PR
[#399](https://github.com/brandonperfetti/bp-portfolio/pull/399) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.20) ·
carries #396, #397 and #398.

**Visitors**

- **Account pages open from a link.** A signed-in reader can reload,
  bookmark or follow a link to an account sub-page such as
  `/account/security` and get the page. Before this release only a click
  inside the profile reached it; a direct load was a 404. The URLs are
  unchanged (#391, #397).

**CMS admin**

- **The cookie dialog's Analytics sentence is shown as saved.** The site no
  longer swaps the sentence shipped before #361 ("Google still receives an
  anonymous, cookieless signal") for the current default; a non-blank
  sentence stored in the `cookie-consent` global is served as written, and a
  blank one falls back to the default, like every other consent string.
  Staging and production were edited before this release, so the dialog
  does not change. The Analytics subtitle field's default is
  now the current sentence, and its note about the swap is gone (#372, #396).

**What this release leaves.**

- **A CMS page saved under `/account/…` is now hidden by the account
  route.** Before this release the CMS catch-all served one; `/sign-in/…` and
  `/sign-up/…` already worked this way. Saving such a page, from the admin or
  an MCP client, is not refused, and the sitemap would still list it. None is
  known to exist; `docs/NAVIGATION.md` notes the shadowing (#397).

**Not proven before release:** the signed-in profile and its sub-pages on a
served page, since no spec signs in; a signed-out direct load of `/account`
and `/account/security` is proven in CI. The signed-in Corvus greeting on a
served page, for the same reason; it has a story. The cookie dialog was not
checked in a browser: that it shows the stored sentence is proven by unit
tests, and that both environments store the current one by their public API
on 2026-11-19. The migration's down step was run on a scratch database only.

**Developers**

- `/account` is now `src/app/(frontend)/account/[[...account]]/page.tsx`,
  an optional catch-all like `[[...sign-in]]` and `[[...sign-up]]`, and
  `<UserProfile>` is pinned to `path="/account" routing="path"`. Gating is
  unchanged. `e2e/account-routes.spec.ts` loads both URLs signed out (#397).
- `SUPERSEDED_ANALYTICS_SUBTITLE` is removed. The migration
  `20261119_211457_issue_372_analytics_subtitle_default` moves the column
  default of `cookie_consent.categories_analytics_subtitle` to the current
  sentence; its `down` restores the old one. It touches no stored row and
  creates no table (#396).
- New `src/components/auth/ViewerFirstName.tsx`: `ClerkViewerFirstName`,
  mounted inside `<ClerkProvider>`, fills a first-name context, and
  `CorvusChat` reads it with `useViewerFirstName()`. It no longer reads
  `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` or calls Clerk's `useUser()`, so
  a deploy with the publishable key but not the secret key no longer throws
  where Corvus renders. Stories supply a name with `ViewerFirstNameProvider`
  (`AI/CorvusChat` › `SignedInGreeting`) (#381, #398).
- `pnpm test:storybook` passes with the publishable key in the
  environment, locally and in CI, whose Storybook interaction-test step now
  gets it; the secret key stays on the Build and E2E steps only. A test that
  mounts `ClerkClientProvider` with `@clerk/nextjs` mocked now mocks
  `useUser` too (#398).

## v2026.11.19.1

Corvus stops asking OpenAI to keep conversations, chat and the contact form
refuse cleanly when their rate limiter is down, and the mailing-list backfill
follows the sign-up opt-in. Release PR
[#395](https://github.com/brandonperfetti/bp-portfolio/pull/395) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.19.1) ·
carries #388, #389 and #392.

**Visitors**

- **OpenAI is no longer asked to keep what you type to Corvus.** Every
  chat request Corvus sends to OpenAI now sets `store: false`; before this
  release OpenAI logged each chat by default. The site itself keeps no copy,
  as before. A follow-up question now resends Corvus's earlier replies as
  text instead of pointing at OpenAI's stored copy, so a conversation keeps
  its context (#366, #389).
- **When the rate limiter is down, Corvus says so.** If the store that
  counts messages fails or stalls, chat refuses the message and shows
  "Corvus is temporarily unavailable. Please try again in a few minutes."
  Before this release it answered with an error the page showed as
  "Something went wrong reaching Corvus" (#392).
- **The contact form does the same.** With the limiter down it does not
  send, and says "The contact form is temporarily unavailable. Please try
  again later — or email me directly." It fails closed on purpose: an open
  form during an outage would be an unlimited sender into Brandon's inbox
  (#392).

**What this release leaves.**

- **A Corvus tab opened before this release** holds replies whose reasoning
  has no encrypted copy. On that tab's next question the reasoning is dropped
  with a server warning and the reply text still goes, so nothing breaks
  (#389).
- **The privacy page's Corvus wording** ("OpenAI may keep it for a limited
  time for abuse monitoring") is CMS content and is left to the privacy-page
  work (#366).

**Not proven before release:** the 503 on a real deployment against a
failing limiter; it is proven by route, fetch and component tests with the
limiter faked. Corvus with `store: false` was checked by hand over three
turns on #389's preview, with no OpenAI error; not yet on production.

**Developers**

- `corvusProviderOptions` (`src/lib/ai/corvus.ts`) always returns
  `openai.store: false`, and adds `reasoningEffort` only for a reasoning
  model; the chat route and the eval harness both build their options
  through it. `docs/AI.md` has a section on what the provider is sent and
  asked to keep, including the retrieval query that goes to OpenAI
  embeddings, which have no `store` option (#389).
- New `src/lib/security/limiterOutage.ts`: `reportLimiterOutage` sends one
  Sentry event per refused request, grouped into one issue per surface and
  tagged by surface and operation, with a redacted
  copy of the upstream error (client IP, anon digest, limiter key and any
  IPv4 address removed). The chat route returns 503 with
  `code: 'chat_unavailable'` when `checkChatLimits` or either chatGate call
  fails; a failed increment refuses rather than streams, since an uncounted
  message is an unlimited one. `checkChatLimits` treats an
  `@upstash/ratelimit` `reason: 'timeout'` as an outage. `corvusChatFetch`
  turns the 503 into a code `CorvusChat` matches (#392).
- The Clerk↔Resend backfill (`scripts/backfill-clerk-resend-mapping.ts`)
  maps an unmapped account only when its sign-up recorded the opt-in
  (`unsafeMetadata.mailingListOptIn === true`), the rule the webhook has
  applied since #362. Others are reported `not-opted-in` and left unlinked;
  already-mapped accounts keep their link and mirror repair. The backfill
  no longer re-links an unmapped pre-#362 account. Linking one is now a
  manual `external_id` edit in the Clerk dashboard and then a backfill run,
  which writes the Redis mirror that `user.deleted` reads first; the edit
  alone does not write it (`docs/AUTH.md`). No backfill was run for this
  release; Brandon decided no legacy run is needed (#374, #388).
- `docs/JOURNEYS.md`'s "Contact Brandon" row now names the contact route's
  test; `docs/SECURITY.md` says a configured but failing store makes the
  limited routes fail closed.

## v2026.11.19

Three privacy fixes and a sign-up form of the site's own, so the site does
what its consent banner and its sign-up screen say. Release PR
[#382](https://github.com/brandonperfetti/bp-portfolio/pull/382) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.19) ·
carries #373, #378, #380, #385 and #387.

**Visitors**

- **Google Analytics loads only after you allow Analytics.** In a region that
  asks for consent, or one the site cannot place, nothing is requested from
  or sent to Google until you accept (one exception, for a visitor granted
  automatically elsewhere, is below). Before this release Google's tag loaded
  for every visitor and sent one cookieless page view before any choice. If
  you later refuse, the page reloads and loads nothing from Google (#361).
- **Unchanged where consent is not required:** Analytics is still granted
  automatically there and the tag loads on the first page.
- **The cookie dialog's Analytics sentence says what now happens:** Google
  Analytics loads only while Analytics is allowed. The banner sentence
  ("Google Analytics only with your consent") is unchanged.
- **Signing up no longer adds you to the mailing list unless you tick the
  box.** The box is the contact form's opt-in, unticked, inside the sign-up
  form and above both ways of signing up, so you pass it before "Continue
  with Google" as well as before the email fields. Your answer is read when
  you press the button, and the form locks until Clerk replies, so a box
  changed after the click cannot change what was sent. An account made
  without passing that box (a social sign-in started on `/sign-in`, an
  account made in the Clerk dashboard, a Google sign-up that turns out to be
  an existing member) is not added. People already on the list stay on it
  and nothing is sent to anyone (#362, #377).
- **`/sign-up` is the site's own form.** Email and password with an emailed
  code, or Google, in one card; Clerk still owns passwords, the code,
  sessions and the bot check. A `redirect_url` is followed only to a page on
  this site. Sign-in and the account page are still Clerk's own screens; a
  matching sign-in form is
  [#379](https://github.com/brandonperfetti/bp-portfolio/issues/379) (#377).
- **The form says where you stand** (#384):
  - Already signed in, `/sign-up` sends you on instead of showing the form:
    to the on-site path in the link's `redirect_url` when it has one,
    otherwise to the home page.
  - If a Google sign-up still needs something the form has no field for,
    the form says it could not finish with Google and offers email and a
    password, where it used to show the first step again with no message.
    You see this once you are back on the form; the page Google returns to
    may first say it is taking longer than expected and offer "Start
    again".
  - The code step says "Enter the code we sent" only when this page sent
    one. If the send failed it says so, and if the page cannot know (a
    reload, a return from Google) it asks for the code and points to "Send
    a new code".
- **The footer can carry extra links** after the navigation items and before
  "Manage Cookies". None is set today, so the footer looks the same (#363).

**What this release leaves, all in
[#375](https://github.com/brandonperfetti/bp-portfolio/issues/375).** Every
case concerns a visitor whose Analytics was granted automatically, in a region
that does not ask, who then meets a region that does. A visitor who has made a
choice is not affected.

- **A returning visitor's first page.** Loading the site from a region that
  asks, with an automatic grant stored from one that does not, gets Google's
  tag on that first page before the existing region check revokes the grant
  and the page reloads. Later pages load nothing.
- **The same visitor where the region cannot be read at all** (the geo
  cookie is absent or malformed). The stored automatic grant is restored and
  the tag loads, and here nothing revokes it: the region check does nothing
  until it knows the region is one that asks, so there is no reload, the
  banner stays hidden, and the tag keeps loading while the region stays
  unknown.
- **A region change in the middle of a visit.** Unchanged from before:
  Analytics goes off, a denial is recorded for the visitor, and the banner
  does not come back, so they are never asked. The tag that was already
  loaded can report the one route they land on before it is stopped.
- **Two rare races in that mid-visit path,** both needing the region to
  change within milliseconds of the automatic grant, both present before this
  release and neither widened by it: an automatic grant still being saved can
  finish after the denial and win; and a denial saved between a grant's two
  storage writes can be overwritten in storage, so a later fresh load could
  restore the grant for one page.

**Two limits recorded while this release was built do not ship.** The opt-in
first sat above Clerk's own sign-up card, outside its frame, and a tick
changed in the moment after Continue could have been sent as it was at the
click, adding someone whose box read unticked. That version (#373) never
reached production; the site's own form (#380) replaces it, with the box
inside the form and locked from the click. The lock is proven in a browser
and in component tests, for the email route and the Google route.

**Not proven before release:** anything on production. The form, the bot
check, and what a ticked and an unticked sign-up each do to the mailing list
were run by hand by Brandon on staging, whose Clerk instance is a
development one, before the #384 fixes were added. Of those fixes, the
signed-in redirect is proven by tests with the session mocked, not on a
served page, and a real return from Google with a missing field has never
been seen: it needs a sign-up field switched on in the Clerk dashboard,
which was not done.

**The CMS admin**

- **Footer → Links is live.** A link saved there shows in the footer without
  a deploy. Links are added to the row, never substituted for the navigation;
  one whose address is already in the row is not repeated. An address must be
  a site path, an `http(s)` URL or a `mailto:` address, or the link is not
  rendered.
- **Cookie Consent → the Analytics subtitle field keeps showing the old
  sentence** until it is edited by hand
  ([#372](https://github.com/brandonperfetti/bp-portfolio/issues/372)). The
  site serves the new sentence whenever the stored value is exactly the old
  one; any other stored text is served as written. The field's description
  says so.
- **Accounts created in the Clerk dashboard are not added to the mailing
  list.**
- **Turning on a sign-up field in the Clerk dashboard can outrun the form,**
  which has fields for email and password only. With names, phone or legal
  consent required and still missing, the form says it could not finish:
  at once on the email route, and on the Google route when the visitor is
  back on the form, by "Start again" on the page Google returns to or by
  the address. The field has to be built first.
- No collection, global or field changes shape; there is no migration.

**MCP clients**

- Nothing changes: no tool, parameter or schema description differs.

**Developers**

- `/sign-up` is `SignUpForm` and `SignUpFormView` on Clerk's `useSignUp()`
  hooks, with `/sign-up/sso-callback` for the return from Google.
  `safeRedirectPath` (`src/lib/auth/safeRedirect.ts`) is now what checks
  `redirect_url` on those two pages (`docs/SECURITY.md`). The password hint
  is a constant, `PASSWORD_MIN_LENGTH`, to keep equal to the Clerk
  dashboard's minimum.
- The sign-up page redirects a signed-in visitor on the server, through
  `getViewer()` and `safeRedirectPath` with no origin, so there an absolute
  `redirect_url` goes to the home page even when it is this site's.
  `SignUpFormView` takes `codeDelivery` (`sent`, `failed` or `unknown`) for
  the code step's line (#384).
- `@clerk/nextjs` 7.5.22 to 7.10.2, which brings `@clerk/backend` 3.30.0 at
  runtime. From 3.28.0 a session token must carry a `cat` header field or
  the visitor reads as signed out; production's token carries it.
- **Clerk's provider mounts from a client module** (`ClerkClientProvider`,
  #387). On a cold start the first request for a prerendered page could
  fail React's resume check: the shell recorded Clerk's provider under one
  name and the fresh server rendered it under another, so React dropped the
  shell and rendered the whole page in the browser (Sentry BP-PORTFOLIO-S,
  seen once on staging at `0a6ce9a`; whether production does it today is
  not known). The provider now has the same name in the build's shell and
  on a cold server, which is what the resume check compares; that is proven
  by a test over React's real prerender and resume, not on a deployment.
  Nothing a visitor sees or can do is meant to change. The cause is
  `@clerk/nextjs` renaming the provider as one of its modules loads, still
  so in 7.10.4; `ClerkClientProvider.resume.test.tsx`
  fails when a release drops the rename and the wrapper can go. It was not
  reproduced end to end locally and no resume has been watched on staging
  since the fix.
- Two new shadcn primitives, `ui/input` and `ui/label`. `--destructive` is
  now a rendered text colour and is contrast-pinned in both themes.
- CI's Build · E2E job builds with `NEXT_PUBLIC_VERCEL_ENV=production` and a
  placeholder `NEXT_PUBLIC_GA_MEASUREMENT_ID`, so the build under test
  registers Google Analytics. Every browser the Playwright suite launches
  cannot resolve Google's tag and measurement hosts
  (`e2e/support/google-hosts.ts`); no hit leaves CI.
- The same job builds with Clerk on, from two repository secrets holding the
  Clerk development instance's keys, set on the Build and E2E steps only.
  `e2e/sign-up-opt-in.spec.ts` fails without them, and intercepts every
  write to Clerk. The Storybook interaction-test step runs with Clerk off
  until [#381](https://github.com/brandonperfetti/bp-portfolio/issues/381)
  (`docs/TESTING.md`).
- New e2e spec `consent-google-analytics.spec.ts`, with a hand-run mode
  against the real tag (`GA_E2E_LIVE=1`, `docs/ANALYTICS.md`).
- New reader `getCmsFooterLinks` under the `global_footer` cache tag, purged
  by the Footer global's `afterChange` hook.
- The `user.created` webhook captures a contact only when the opt-in in the
  user's `unsafe_metadata` is a literal `true`
  (`src/lib/email/mailingListOptIn.ts`), and acknowledges a signed
  delivery whose `data` is not an object. `docs/AUTH.md` no longer says a
  replayed `user.created` repairs a legacy mapping; the backfill does.
- This changelog, the release procedure in `docs/WORKFLOW.md`, and a pre-push
  hook that skips a push of tags only (#369).

## v2026.11.17

Access control in the three CMS global readers, cached reads that follow a
page's publish state, and developer hygiene. Release PR
[#357](https://github.com/brandonperfetti/bp-portfolio/pull/357) ·
[tag](https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.11.17) ·
carries #349, #351, #352, #354, #355 and #358.

**Visitors**

- **Security:** the navigation, site-settings and cookie-consent readers
  enforce access control. A privacy-policy relation that points at a
  never-published page is no longer populated, so the consent dialog shows no
  link to it (#262). On production nothing visible changed: no privacy
  relation was set.
- **Caching:** after a page is published, unpublished or deleted, the consent
  dialog's link to it, links to it inside an article's layout blocks, and
  redirects that target it follow within seconds instead of up to six hours
  (#358).

**The CMS admin**

- The Slug field's help text now says that only the admin form re-derives a
  slug before first publish; an API or MCP write that omits `slug` keeps the
  stored one (#263).
- Payload usage telemetry is off in every environment (#331).
- No collection, global or field changes shape; there is no migration.

**MCP clients**

- The `slug` property's description in the tool schema changes. Clients that
  cache tool schemas see new text only; no parameter changes.

**Developers**

- The dependency override rule and its table of four standing pin crossings
  (#349, #352).
- `@storybook/addon-mcp` 10.6.7, with the global `valibot` override dropped
  (#351).
- Postgres-tier fixtures scoped to their own rows (#354).
- `agentRules: false` for `next dev`, a pre-push hook that skips
  deletion-only pushes, hermetic Corvus unit tests, and docs corrections
  (#355).
