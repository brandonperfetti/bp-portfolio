# Security

The security standard for this repo: the rules a change is held to, by its
author and by review. Each rule is true of the tree as measured on
2026-09-27 — re-measured that day on the whole wave-9 branch at `60d0db3`,
first written against `9007b5a` — unless it is marked **Intended**,
and each names the file or check that holds it. **Operational** rules govern
handling outside the repo — platform settings, credentials, data — so the
tree cannot show them; they are `[stated]` and held by whoever operates the
service.

The repo is **public**: code, docs, commits, CI logs and issue text are
readable by anyone.

**How this doc relates to the topic docs.** It states each security rule
once. The _mechanism_ behind a rule stays in the doc that owns its topic,
and the rule links there: `docs/AUTH.md` (gating, email capture),
`docs/ANALYTICS.md` (the consent runtime), `docs/AI.md` (Corvus guardrails
and retrieval), `docs/PAYLOAD.md` (access helpers, the RLS migration
procedure), `docs/DEPENDENCIES.md` (supply-chain policy). A security rule
another doc carried in passing lives here instead, and that doc points back.

## HTML injection through React escape hatches

- **No raw `__html`.** Every `dangerouslySetInnerHTML` takes its `__html`
  from `toSafeJsonLd()` in `src/lib/seo/jsonLd.ts`, imported under its own
  name from `@/lib/seo/jsonLd`, or from a single-assignment `const` that
  holds its result. `toSafeJsonLd` escapes `<`, `>`, U+2028 and U+2029, so
  the serialized JSON cannot close its `<script>` tag or break a legacy
  parser. `[measured 2026-09-27]` 21 sites across 9 files, all JSON-LD
  `<script>` tags: 20 call the helper inline and 1 reads a hoisted `const`
  (`scriptPayload` in `src/app/(frontend)/articles/page.tsx`).
- **The gate is lint (#248).** `pnpm lint` fails a violation, locally and
  in CI. Two rules from the local plugin `scripts/lib/eslint-safe-html.mjs`,
  registered in `eslint.config.mjs` and tested in
  `scripts/lib/eslint-safe-html.test.ts` (`RuleTester` cases, plus the
  ESLint Node API run against the repo's own config):
  - `local/no-unsanitized-html` — `__html` must come from an approved
    helper (the `sanitizers` option; today only `toSafeJsonLd` from
    `@/lib/seo/jsonLd`). A props object that is not an inline literal, or
    that spreads, is rejected because its value cannot be checked, and a
    **duplicate `__html` key** is reported on its own: the last key wins,
    so a raw value could silently override a sanitized one.
  - `local/no-unjustified-html-disable` — the escape hatch. A directive
    that silences the gate, by name or blanket, needs a written reason
    after `--`, with a space on each side, in this form:

    ```ts
    // eslint-disable-next-line local/no-unsanitized-html -- <why this HTML is safe>
    ```

- **An equivalent helper is the only other route.** HTML that is not
  JSON-LD gets its own named, tested sanitizer, added to the rule's
  `sanitizers` option so the gate recognizes it — not a disable comment.

## Secrets and the server-only boundary

- **Of the environment variables, only `NEXT_PUBLIC_*` reaches the browser,
  so nothing secret carries that prefix — and no secret goes in
  `next.config.mjs`'s `env` option or `compiler.define`, which Next.js
  inlines into client bundles whatever the name.** Next.js inlines
  `NEXT_PUBLIC_` variables into client bundles at build time.
  `[measured 2026-09-27]` the names in use are all public by design: the
  Clerk publishable key and sign-in/up paths, the GA4 measurement id, the
  Sentry DSN, environment and Spotlight flag, the site name and URL, the
  Turnstile site key and chat-protection flag, and Vercel's own
  `NEXT_PUBLIC_VERCEL_ENV`. `[measured 2026-09-27, at 9120247]` the repo's
  own config object (`next.config.mjs:4-111`) sets neither `env` nor
  `compiler`: its top-level keys are `allowedDevOrigins`, `cacheComponents`,
  `cacheLife`, `images` and `redirects` (the instrument: the file imported
  with `withPayload` stubbed to the identity, then `Object.keys` on the
  default export; an earlier line-grep for `key:` missed the `redirects()`
  method). The wrappers add non-secret entries only:
  `withPayload` sets `env.PAYLOAD_CACHE_COMPONENTS_ENABLED = 'true'`
  [source: `@payloadcms/next` 3.88.0 `dist/withPayload/withPayload.js:26-28`],
  the only `env` key in the resolved config when no Sentry DSN is set
  (measured by importing the config); with a DSN, `withSentryConfig` adds
  Sentry's build-time path and release variables
  [source: `@sentry/nextjs` 10.70.0
  `build/cjs/config/withSentryConfig/buildTime.js:12-48`].
- **A secret is read on the server only** — route handlers, server
  components, Payload hooks and config, scripts. `[measured 2026-10-29]`
  none of the 46 modules whose directive is `'use client'` reads a variable
  other than `NEXT_PUBLIC_*` or `NODE_ENV` (the count was 47 once wave 9 added
  `src/components/tech/HistoryWriteGuard.tsx`, which read none; #268 moved
  the guard to `src/lib/history/historyWriteGuard.ts`, which carries no
  directive and reads none, so the count is 46 again). The 46 was re-measured
  2026-10-29 with `git grep` for a leading `'use client'` directive under
  `src`, and the env reads in those files were listed the same day: only
  `NEXT_PUBLIC_*` names. Passing a secret to a client component as a prop
  sends it to the browser just the same; that half is held by review.
- **Shared-secret routes compare with `isValidSecret()`**
  (`src/lib/security/timingSafeSecret.ts`: SHA-256 of both sides, then
  `timingSafeEqual`), **and fail closed** — it returns `false` when the
  expected secret is unset or empty. `[measured 2026-09-27]` the
  shared-secret routes use it (`/api/revalidate`, `/api/media/ingest`;
  `/next/preview` was the third until #275 moved it to the admin's Payload
  session; since #510 also `/api/scheduled-publishes`, with a secret of its
  own that opens nothing else, in a header Sentry events leave out:
  `sentryRedactEventRequest`), and nothing in `src` or `scripts` compares a
  `*SECRET`/`*TOKEN`/`*KEY` variable with `===` or `!==`.
- **Inbound webhooks verify before they act.** `/api/clerk/webhook`
  verifies the svix signature over the raw body with
  `CLERK_WEBHOOK_SIGNING_SECRET` before reading the event: 503 when
  unconfigured, 400 on a bad signature
  [source: `src/app/api/clerk/webhook/route.ts`]. A new webhook route
  follows the same order. Mechanism: `docs/AUTH.md` § Email capture.
- **A credential goes only to the origin it is for** — never as a header
  set on every request a browser context or client makes. For the Vercel
  protection-bypass secret (#252): send it only to the deployment's own
  origin, including across redirects (each hop is judged on its own origin:
  a same-origin hop carries it, an off-site `Location` is followed without
  it), never as a browser-context-wide header, which hands it to every
  third-party origin the page loads — image CDNs, Blob storage, avatars.
  `routeWithBypass` in `scripts/lib/page-diff.mjs` is the worked shape; on
  every hop off the captured origin it also strips `cookie`,
  `authorization` and `proxy-authorization`
  [source: `scripts/lib/page-diff.mjs:72-77`, `hopHeaders` at `:89-96`].
  _Moved from `docs/CONTENT_STYLE.md` §9 (#247 addendum)._
  The Playwright config's context-wide `extraHTTPHeaders` carries only the
  non-secret `x-vercel-ip-country` geo header
  [source: `playwright.config.ts`].

## Secret handling

Rules another doc used to carry, moved here verbatim (#247). The first is
held by the root `.gitignore` and pinned by a test (below); the second is held by review (and by GitGuardian on PRs,
`docs/WORKFLOW.md` § Review); the rest are **operational**.

- `.env*` never enters git; `.env.example` documents every variable.
  Brandon populates Vercel/GitHub secrets as features land. _Moved from
  `docs/WORKFLOW.md` § Secrets._ `.gitignore` ignores every `.env*` name,
  in any case and at any depth, except `.env.example` at the root (#261).
  `scripts/env-files-ignored.test.ts` (unit tier, so the gate) fails if any
  env name it samples (`.env`, `.env.local`, `.env.production`, `.envrc`,
  `.ENV.production`, a nested `.env.example` and others) stops being
  ignored, or if any tracked file other than the root example has a name
  starting `.env`, in any case and a `git add -f` included. What it does not
  hold: a deeper `.gitignore` can re-include a name before it is staged, and
  a name that only ends in `.env` (`prod.env`) is outside the rule.
  `[measured 2026-11-22]` `.env.example` is the only tracked `.env*` file.
- Only the NAMES appear anywhere in this repo. _Moved from
  `docs/MAINTENANCE.md` § Local database from backups, where it followed
  "Values live in the password manager"; `docs/ANALYTICS.md` § Sessions in
  Sentry restated it ("no DSN or id value belongs in this repo") and now
  points here._
- Real secret values live in Vercel (per environment) and GitHub Actions,
  and **staging and production never share values**. _Moved from
  `README.md` § Environment variables (#269)._ One known exception, not yet
  closed: staging and production use one Vercel Blob store, so a
  `BLOB_READ_WRITE_TOKEN` for it writes to production media from either
  (#328; `docs/WORKFLOW.md` § Local database).
- **MCP API keys** (an admin-equivalent secret, `docs/PAYLOAD.md`
  § Operating via MCP): Scope keys with the plugin's
  per-collection/per-operation permission checkboxes (adding a collection
  to the plugin config adds permission COLUMNS — a schema change requiring
  `migrate:create`, and new permissions default to unchecked). A custom
  tool adds one more checkbox, under **Tools** in the key's sidebar:
  `ingestMedia` (#241). The plugin builds a custom tool's checkbox with
  `defaultValue: true`; `defaultMcpCustomToolsOff`
  (`src/plugins/mcpCustomToolDefaults.ts`) sets it to `false` and fails the
  config build if it cannot find the field, so that tool is unchecked on
  every existing and new key too [measured on Postgres 16, 2026-12-21:
  existing rows read `false` after the migration]. It is its own grant: a
  key with `ingestMedia` ticked can create Media from a Cloudinary URL
  even with every Media checkbox clear. Store keys
  in project-scoped keychain entries, rotate on any suspicion, and never
  grant delete where find+update suffices. _Moved from `docs/PAYLOAD.md`
  § Operating via MCP, "Key posture (review m8)"._
  **Since Payload 3.90 (#257) a key is shown once, when it is generated**:
  the admin and Payload operations no longer return a stored key (the
  generated types gained `hasAPIKey` in its place). Copy a new key into the
  keychain entry at creation; a lost key is rotated, not recovered.
  `[source: Payload v3.90.0 release notes, "API keys are no longer readable
after initial generation"]`
- `SENTRY_AUTH_TOKEN` is a build-only secret (source-map upload); rotate it
  like Resend/Blob if exposed. _Moved from `docs/MAINTENANCE.md`
  § Recurring, the Sentry entry._

**Applied in place, not moved.** These procedure steps carry a secret rule
inside an operational step, where lifting it out would break the step; they
stay where they are:

- `docs/CONTENT_STYLE.md` §9 — a Blob store id is read from the token's
  middle segment without printing the token.
- `docs/CONTENT_WORKFLOW.md` §0 and §4 — how a script sources and rotates
  the revalidate secret, and never echoes it into output, handoffs or
  receipts.
- `docs/MAINTENANCE.md` § Promotion checklist — fresh production values for
  `CMS_REVALIDATE_SECRET`, never the staging ones. (`PREVIEW_SECRET` is no
  longer read, since #275. Delete it from each environment once that
  environment runs the fix; the checklist has the step. Retiring rather
  than rotating, and leaving pre-fix deployments as they are, is
  Brandon's decision of 2026-11-14.)

## Payload access control

- **Every collection and global declares `access` explicitly.**
  `[measured 2026-09-27]` all 11 collections in `src/collections/` and all
  5 globals in `src/globals/` do. The posture (helpers in `src/access/`):
  - **Writes** — `create`, `update`, `delete`, and a global's `update` —
    are `authenticated`: a signed-in account of the Users collection
    (`isStaff`, `src/access/authenticated.ts`). There are no roles: every
    account has the whole CMS. The one exception
    is Users: `update` and `delete` are restricted to the caller's own
    account (#255), so one staff account cannot change another's email or
    password, or delete it.
  - **Reads** are `anyone` for public reference content (Authors,
    Categories, Media, Tags, TechStack, Uses, WorkHistory, every
    global); `authenticatedOrPublished` for the drafts-enabled Posts,
    Pages and Projects (#581), which gives an anonymous reader only
    `_status: 'published'`; and
    `authenticated` for Users, whose `unlock` is restricted to the user's
    own account.
  - **Plugin collections keep their plugins' defaults**: `redirects` and
    `search` read publicly, `search` refuses `create`, and the MCP
    plugin's API-key collection lets a user manage only their own keys
    [source, `node_modules/@payloadcms/*` 3.88.0:
    `plugin-redirects/dist/index.js:91-94`,
    `plugin-search/dist/Search/index.js:54-58`,
    `plugin-mcp/dist/collections/createApiKeysCollection.js:49-56`]. An
    operation a plugin leaves unset falls back to Payload's default, a
    signed-in user [source: `payload/dist/auth/defaultAccess.js:4`,
    `payload/dist/collections/config/defaults.js:6-9`].
  - **Never test `Boolean(user)`.** Payload 3.94 registers no strategy for the
    MCP key collection [source: `payload/dist/index.js:426`], so a key acts only
    as its linked account, on `/api/mcp`; a test pins the registered strategies,
    and `isStaff` keeps it true if an upgrade adds one.
  - **Never relate a publicly readable collection to `users` or an auth
    collection.** A public read can sort and filter through a relationship, and
    which fields that reaches is Payload's to decide (a test enumerates them).
  - The jobs endpoints have no collection access; `jobs.access` in
    `src/payload.config.ts` holds them to staff.
- **What access functions cannot see is guarded around `payload.db`**
  (`src/access/guards.ts`), installed on every connect and not in `onInit`.
  `guardAccounts` refuses a write of an account row that was deleted, or whose
  email or password changed, since the request read it (a `409`): Payload's
  login, refresh and logout write the whole row back, and would undo a password
  change or bring a deleted account back. Its writers queue for an advisory
  lock, so an account's own requests cannot hold off its deletion. Logging an
  account out does not end a request that is running: change its password.
  `guardScheduling` and `guardPostDeletes` order a schedule and a delete of the
  same post, and report a schedule that was not stored. **A new write path that
  goes around Payload's operations goes around the access functions and hooks:**
  `payload.db` meets only the methods the guards wrap, and direct SQL none of
  them.
- **Clerk identity never grants CMS access.** Payload Users are the only
  principals for `/admin`, REST, GraphQL and `/api/mcp`; Clerk guards none
  of them [source: `src/access/authenticated.ts`, `docs/AUTH.md` § Setup].
- **A gated body is hidden at the field, not only in the app.**
  `Posts.content` carries field-level `read` access that returns it only to
  a Payload user or when the post is not `gated`, so an anonymous REST,
  GraphQL or MCP read omits it
  [source: `src/collections/Posts/index.ts`, the `content` field]. A new
  field that holds gated text needs the same rule.
- **Visitor-facing reads of Posts and Pages pass `overrideAccess: false`**,
  through a repo module (`src/lib/cms/*Repo.ts`, `src/lib/content/`).
  Payload's Local API defaults `overrideAccess` to `true`
  [source: payload 3.88 `collections/operations/local/find.js`], so leaving
  it out is a bypass, not a default. `[measured 2026-09-27]` every
  published read in `articlesRepo`, `pagesRepo` and `content/posts` passes
  `false`. The deliberate `true` reads are Payload hooks and sync jobs that
  must see every row; the draft readers, reached only in Next draft mode,
  which `/next/preview` enables only for a signed-in Payload user (the
  admin's session; no URL secret since #275); and `getGatedPostContent()`, called only after
  `canAccess()` passes (next section).
- **Database: default-deny RLS on every table in `public`.** A migration
  that creates a table enables Row Level Security on it and on its `_v` /
  `_rels` companions in the same file; CI fails the build otherwise
  (`scripts/check-migrations-rls.mjs`, #117). Never set
  `FORCE ROW LEVEL SECURITY`. Procedure and the grant revocations behind
  it: `docs/PAYLOAD.md` § New-table RLS convention.

## Media uploads

- **A file enters Media only through an upload or the ingest path.** The
  ingest path is one function, `ingestMediaFromUrl`
  (`src/lib/media/ingestMediaFromUrl.ts`), with two callers: the
  `ingestMedia` MCP tool (#241) and `POST /api/media/ingest`.
  A Media **create** with no uploaded file may not carry `url`, `filename`,
  `mimeType`, `filesize`, `width` or `height`, and a Media **update** with no
  uploaded file may not change `filename`, `mimeType`, `filesize`, `width`
  or `height` from the stored value (sending them back unchanged, and
  `alt` or focal-point edits, pass). **Two layers for the create, by trust
  path (corrected 2026-12-02, #533).** Since payload 3.94.2 an
  access-enforced create — REST, the MCP `createMedia` tool, any
  `overrideAccess: false` call — keeps `{ filename, url }` aside as a fetch
  source and strips both from `data` before any collection hook runs
  [source: payload 3.94.2 `collections/operations/create.js:34-52`,
  `uploads/sanitizeUploadData.js:5-13` (set aside), `:76-78` (stripped)], so the app's create hook cannot see
  them there, and until this fix such a create made Payload fetch the
  caller's URL (`[measured, pg tier, in-memory Blob, 2026-12-02]`). Media
  therefore sets `upload.pasteURL: false` (Brandon, 2026-12-02): Payload
  refuses any create that carries a URL to fetch with its own 400, "Uploading
  files from URLs is disabled for this collection.", before any fetch
  [source: `uploads/generateFileData.js:78-81`]. This also hides the admin's
  "Paste URL" button, which no content workflow uses. The app's hook still
  refuses, naming the ingest route, the fields Payload leaves in `data`
  (`mimeType`, `filesize`, `width`, `height`) on those paths, and all six on
  the privileged Local API (`overrideAccess: true`), where `data` arrives
  unchanged. Pinned on the pg tier
  (`evals/media-url-create-guard-integration.test.ts`, REST shape and the
  real MCP tool). `url` needs no update rule: a caller-sent
  `url` is never stored, because the `url` field's `beforeChange` recomputes
  it from `filename` on every write (`[measured, local disk, 2026-09-27]`,
  pinned on the pg tier; with Blob, `[source]` `plugin-cloud-storage`
  `hooks/beforeChange.js:11-29` at 3.94.2: the filename at `:11-13`, the URL
  generated from it at `:16-29`). An update carrying an `uploadEdits`
  query (crop, resize or focal point) and no file may not send a `url` or
  `filename` that differs from the stored row's, and a `where` update under
  `uploadEdits` may not send either: Payload re-crops by re-fetching the file
  from those two body fields, from any public host or from another row's
  path on local disk, and the fetched bytes set `req.file`, which would pass
  the update guard (corrected 2026-12-02, #533: that re-fetch mechanism is
  payload 3.88.0's; in 3.94.2 an update re-fetches from the stored row, not
  the body [source: `uploads/generateFileData.js:65`], so the guard is now a
  second layer, kept). An update that sends the row's own `url` and `filename`
  as read passes: `[measured, local disk, 2026-09-27, payload 3.88.0]` an
  admin-shaped crop and focal-point edit (the doc as `findByID` returns it,
  plus `uploadEdits`) pass and apply, and a crop sending neither field
  changed nothing. The rest of this sentence is historical too: at 3.88.0
  the admin form had to post the hidden `url`/`filename` for a crop to
  re-fetch at all `[inference]`; at 3.94.2 a crop re-fetches the stored row
  whether or not the body carries them `[source: generateFileData.js:65]`,
  unmeasured. **Unmeasured on Blob.** The app's three guards refuse with a
  400 naming the ingest route. An access-enforced create carrying only
  `filename` + `url` passes the create hook (Payload stripped both) and is
  refused after it, inside `generateFileData` and before any fetch, by
  `pasteURL: false`, with Payload's own 400 text, which does not name the
  route; one that also carries `mimeType`, `filesize`, `width` or `height`
  gets the hook's text first [source: payload 3.94.2
  `collections/operations/create.js:75` (hook), `:135` (`generateFileData`),
  `uploads/generateFileData.js:78-81` (refusal); `src/collections/Media.ts` — `beforeOperation` hook
  `refuseCreateWithoutUpload` at `:105-126` over the fields at `:25-32`;
  `upload.pasteURL: false` at `:578`;
  `beforeValidate` hook `refuseFilelessFileRewrite` at `:213-239` over the
  fields at `:147-153`, compared by `sameStoredValue` at `:160-163`;
  `beforeOperation` hook `refuseUploadEditsRefetch` at `:489-542` over the
  fields at `:427`; registered at `:592-602`; lane D, #242; #270; #533; line
  numbers corrected 2026-12-02 with #533]. The
  update guard also passes the storage adapter's own metadata write-back,
  which runs with the server-only `context.skipCloudStorage`.
- **Media storage is flat: no write sets or changes `prefix` or
  `_objectKey` (#339).** Since Payload 3.90 (#334) the Blob adapter builds a
  file's object path and served URL as `prefix/_objectKey/filename`, and both
  fields are only `admin.hidden`/`readOnly`, with no field access
  [source: plugin-cloud-storage 3.90.2 `fields/getFields.js:15-31`]. The
  release review (2026-11-15, F1) measured with the real adapter hooks in
  memory that a privileged fileless update of either one alone passed the
  guard above and moved the row's URL to `/<value>/<filename>`. **Two layers,
  by trust path** (corrected 2026-11-15, independent re-review 4 on #340):
  with access enforced — REST, the MCP media tools, any Local API call
  with `overrideAccess: false` — Payload 3.90.2 (re-read 2026-11-15 at 3.93.0,
  #342: byte-identical) sanitizes upload data before any
  collection hook (`uploads/sanitizeUploadData.js`): it drops `_objectKey`
  always and `prefix` on update, keeping a submitted `prefix` only with a
  file or on create. A dropped coordinate is **ignored, not refused**: the
  write succeeds and the row stays flat. Everything that survives that step,
  and every coordinate on the privileged Local API (`overrideAccess: true`, the
  Local API's default:
  scripts, seeds, server code), reaches the app's hooks, where a create may not
  carry a non-empty value of either, file or no file; an update may not
  change either to a non-empty value and, without a file, may not change
  either at all; sending them back as stored, `alt` edits and a normal
  upload (`prefix: ''`, no `_objectKey`) pass. A 400, by id and per document
  in a `where` update. An update that carries a file, or an `uploadEdits`
  query, is checked one step earlier, because Payload deletes the stored file
  before `beforeValidate` runs: a refusal there would leave the row naming a
  deleted file on local disk (measured 2026-11-15, CodeRabbit round 1 on
  #340); a `where` update with a file is refused for any non-empty coordinate
  [source: `src/collections/Media.ts` — `beforeValidate` hook
  `refuseStorageCoordinateWrite` at `:323-348` and `beforeOperation` hook
  `refuseStorageCoordinateUpload` at `:375-421`, over the fields at `:247`;
  pinned on the pg tier, including with the adapter enabled,
  `evals/media-storage-coordinates-integration.test.ts`,
  `evals/media-storage-schema-integration.test.ts`]. The media backup relies
  on the same invariant and fails closed on a row that breaks it
  (`docs/MAINTENANCE.md` § Media backups).
  _Corrected 2026-09-27 (CodeRabbit round 1 on #271):_ this bullet named the
  `uploadEdits` path a "known gap, not a rule that holds … unmeasured"; do
  not rely on that text — the path is now measured and refused. `[measured, local disk, 2026-09-27]` without the
  new hook, a crop with a body `url` of `http://127.0.0.1:9/…` failed only
  because Payload's `safeFetch` refuses loopback addresses, and a crop whose
  body `filename` named another row's file overwrote that file's bytes on
  disk. A public-host fetch is `[source]` (`generateFileData.js:54-77`,
  `getExternalFile.js`), not measured.
- **Why.** Given a `filename` and a `url` and no file, Payload's create
  fetches the `url` server-side from any public host and stores the bytes
  under the caller's `filename` with overwriting forced on — a server-side
  fetch of an arbitrary URL written to a caller-chosen path, past every
  ingest rail. `[measured, local disk, 2026-09-27]` a fileless create wrote
  the fetched bytes at exactly that filename. On Vercel Blob the same is
  `[inference]` — read from source (`plugin-cloud-storage`
  `hooks/afterChange.js:10`), unmeasured, since a Blob write is a
  third-party write. `[measured, local disk, 2026-09-27]` a fileless update
  fetches nothing, but a new `filename` re-points the row at a path that is
  not its file; on Blob, what the re-pointed URL then shows is
  `[inference]`, unmeasured. The guard's TSDoc carries the full receipts; the
  measurements are in `docs/CONTENT_WORKFLOW.md` §4.
- **The ingest path's rails** [source:
  `src/lib/media/ingestMediaFromUrl.ts`; each is pinned in
  `ingestMediaFromUrl.test.ts`]. Both callers get all of them, in this
  order: `alt` is required; the source must be `https:` on
  `res.cloudinary.com` with BP Portfolio's Cloudinary cloud name as the
  first path segment. Both callers refuse a different cloud before any
  fetch. The route returns HTTP 400 and MCP returns a tool error (#643).
  The cloud name is pinned in `ingestMediaFromUrl.ts`.
  The source is fetched with `redirect: 'error'`, so a
  3xx cannot leave the allowlist, and under a 30-second bound; the claimed
  type must be `image/*` and not SVG; the body is at most 12 MB, refused on
  the declared length and again while reading, which stops at the cap
  rather than buffering the rest; the bytes must be a PNG, JPEG, GIF, WebP
  or AVIF by signature, and AVIF also needs readable AV1 image metadata
  before Media creation. The detected type is passed to Payload for its
  upload validation. The time bound, the stop at the cap and the file
  checks are new with #241. Refusals can include sanitized source metadata
  or the id of a row created before a failed read-back. Exception messages
  stay in server logs.
  **Who may call it.** The route: the shared secret, through
  `isValidSecret`. The tool: an MCP key with `ingestMedia` ticked, whose
  account is a CMS user (`isStaff`). The create itself runs on the Local
  API with access overridden for both, so the tick or the secret is the
  whole gate, and the tool passes nothing from the MCP request to the
  create.
- SVG uploads through the admin stay allowed for legacy content, and SVG
  can carry scripts, so only trusted staff hold editor accounts
  [source: `src/collections/Media.ts:551-552`, the collection's TSDoc].
  **Operational.**

## End-user authorization (Clerk)

- **Gating is decided on the server, in one function.**
  `canAccess(isAuthenticated, doc)` (`src/access/canAccess.ts`) is the only
  check, fed by `getViewer()` (`src/lib/auth/getViewer.ts`), which reports
  unauthenticated whenever Clerk is unconfigured. The proxy
  (`src/proxy.ts`) only makes the session available and gates nothing;
  `<Protect>`-style client components are UX, never the check. Mechanism:
  `docs/AUTH.md` § Gating model.
- **A gated body leaves the server only after `canAccess` passes.**
  `toDetail` in `src/lib/cms/articlesRepo.ts` runs the check first and only
  then calls `getGatedPostContent()`, the one read that overrides the field
  gate [source].
- **Every surface that emits article text applies the same gate**, and a
  new surface must too. Today [source]: the article page (`toDetail`); the
  search index (`getCmsSearchArticles` calls `canAccess(false, post)`, so a
  gated post contributes only its excerpt); Corvus retrieval (the SQL
  predicate in `src/lib/ai/retrieval.ts`, bound into both the vector and the
  keyword query, `docs/AI.md` § What an anonymous
  visitor can retrieve); and `/llms-full.txt`, which emits each article's
  description, never its body (`src/app/(frontend)/llms-full.txt/route.ts`).
  For the LLM discovery endpoints the rule is: per-article metadata +
  summaries (deliberately NOT full bodies — full-corpus emission would leak
  gated content; keep it that way). _Moved from `docs/SEO.md` § Indexing
  surfaces (#247)._ And across every public surface: Never index gated
  bodies: teasers only in any public payload, feeds included. _Moved from
  `docs/SEO.md` § Rules (#247 addendum 3)._ A feed item carries the
  article's `description`, not its body
  [source: `src/app/(frontend)/feed.xml/route.ts:54`].
- **Identity is resolved server-side, never taken from the request body.**
  Rate limits, the anonymous free-message gate and retrieval grounding key
  on the Clerk session and the trusted IP [source:
  `src/app/api/ai/chat/route.ts:104-105` (IP and viewer resolved from the
  request headers and the Clerk session), `:115-117` (limiter key: Clerk
  `userId`, else the HMAC of the IP), `:163` (free-message count by IP),
  `:272` (retrieval gets `viewer.isAuthenticated`);
  `src/lib/security/guardrails.ts:272` (`getRequestClientIp`: `x-real-ip`,
  else the rightmost `x-forwarded-for` hop, never the leftmost)].
  Mechanism: `docs/AI.md` § Guardrails.
- **Redis keeps no raw IP.** Every IP-derived key in Upstash carries
  `anonIpKeyDigest(ip)`, an HMAC-SHA256 of the IP keyed by `PAYLOAD_SECRET`,
  never the address itself: chat's anonymous limiter key
  (`ip:<digest>`), the free-message counter (`chat:anon-free:<digest>`)
  and the two public forms' limiter keys, the contact form's
  (`contact:<digest>`, #364) and the newsletter form's
  (`newsletter:<digest>`, #367). An
  outage report redacts the IP, the digest and the key [source:
  `src/lib/security/chatGate.ts:57` (`anonIpKeyDigest`),
  `src/app/api/ai/chat/route.ts:115-117` (key), `:126` (redaction),
  `src/lib/security/publicFormGuard.ts:70` (both forms' key), `:82`
  (redaction); each key is pinned to the digest in its route's
  `route.test.ts` (`src/app/api/contact/`, `src/app/api/newsletter/`)]. Both
  forms still pass the raw IP to Cloudflare Turnstile as `remoteip`, which
  stores nothing in Redis. A new IP-keyed store follows the same rule.
- **`redirect_url` after sign-up is followed only to this site.** The custom
  sign-up form (#377) sends a new member on to `redirect_url` itself, where
  Clerk's prebuilt form used to. The value is parsed the way a browser parses
  it and accepted only as a path on this origin, on the form and again on the
  callback page Google or GitHub returns to (#431); anything else (another origin, `//host`, `/\host`,
  `javascript:`, a same-origin URL whose path is `//host`) falls back to the
  home page [source: `safeRedirectPath`, `src/lib/auth/safeRedirect.ts`;
  cases pinned in `safeRedirect.test.ts`]. A new surface that follows a
  `redirect_url` uses the same function.
- Until Clerk Billing is enabled, `gated` means signed in and nothing more:
  `requiredPlan` and `requiredFeature` are dormant fields `canAccess`
  ignores [source: `src/access/canAccess.ts`].

## Corvus (AI chat)

Rules moved verbatim from `docs/AI.md` (#247 addendum 3); the mechanisms
stay there.

- Never trust or forward client roles other than user/assistant history.
  _Moved from § Server enforcement._ The route drops every `system` message
  before the model call, and the system prompt is built server-side
  [source: `src/app/api/ai/chat/route.ts:179-180`, `:241`].
- **The page a turn names is a reference, resolved server-side.** (#217
  phase 2.) The body's only field beside `messages` is a strict
  `{ collection, id }`; the title and path the prompt carries are read from
  the published CMS document, a gated post is named only to a viewer
  `canAccess` admits, and a crafted body with its own title is refused. The
  CMS title itself is treated as data: it cannot form a Markdown link and is
  never a link label, so the one link the line offers is always the
  server-resolved path (a bare URL in a title still appears as quoted text)
  [source: `src/lib/ai/pageContext.ts`, `src/lib/ai/groundedSystem.ts`,
  `src/app/api/ai/chat/route.test.ts`].
- **A reply's markup is sanitized, loads nothing, and links through our
  classifier (#626).** Model-written HTML passes Streamdown's sanitize
  schema, which drops scripts, frames, `style` and `on*` handlers.
  `rehype-harden` is not in the pipeline: `resolveCorvusLink` decides every
  link, on the URL the browser resolves (`new URL(href, page URL)`), not on
  the raw string, since the parser strips tabs, newlines and leading
  controls that a prefix check cannot see. Anything not positively this
  site keeps a confirmation, and so does a same-site URL whose normalized
  pathname starts with `//` (Next's full-page fallback would load the bare
  pathname as protocol-relative) or that carries a username or password.
  An internal link renders and navigates to that resolved URL, never the raw
  `href`, and `router.push` only ever receives a string that starts with
  exactly one `/`, or with `?` or `#`, and that parses on a fixed origin to
  the same origin with no `//` pathname (`isRouterPath`); the call asserts it
  and falls back to the confirmation. What is tested is two things. The unit
  tests run every string the router could get through a hand-written model
  of Next's fallback, not Next itself. `e2e/corvus-reply-links.spec.ts`
  clicks internal and hostile reply links on a production build, through
  Next's real `router.push`, and fails on any request to the hostile host or
  any top-level navigation off the app's origin. The confirmation shows the
  resolved host and URL and opens the resolved URL. A reply
  image, `data:` included, renders as its alt text, so a reply never makes
  the reader's browser fetch from any server. Mechanism: `docs/AI.md` § No
  `rehype-harden`, and images as alt text [source:
  `src/components/corvus/replyMarkdown.tsx`; pinned in
  `src/components/CorvusChat.linkSafety.test.tsx`; the link clicks and the
  confirmation's host also in `e2e/corvus-reply-links.spec.ts`].
- **bpOS cross-origin contact form (#571).** `/api/contact` alone reads
  `BPOS_CONTACT_ALLOWED_ORIGINS`, a comma-separated subset of the approved
  bpOS `https:` origins, matched verbatim against the `Origin` header with
  Corvus's matcher; an entry outside that set, a wildcard or a Referer grants
  nothing. A match passes the source check in place of
  `isAllowedRequestSource`, which stays unwidened, so Corvus and the
  newsletter still refuse the origin. The per-IP limiter bucket
  (`contact:<digest>`), Turnstile, Zod validation and the escaped mail all
  still run, in order. CORS echoes only the matched origin, with
  `Vary: Origin`, no credentials, and a preflight for a JSON `POST`; every
  other caller gets today's responses, without CORS headers. bpOS renders its
  own Turnstile widget with this site's key, so the bpOS hostname must be in
  the widget's allowed hostnames [source: `src/app/api/contact/route.ts`,
  `src/lib/security/publicFormGuard.ts`; pinned in
  `src/app/api/contact/route.test.ts`, the chat route's `route.test.ts` and
  `src/proxy.test.ts`].
- **bpOS cross-origin chat (#573).** The proxy sends only exact,
  configured bpOS origins directly to the chat route's own auth path.
  CORS echoes that origin and permits a Clerk bearer without browser
  credentials. The route verifies a Clerk session token against the
  deployment's configured issuer and the exact requesting origin. The
  shared anonymous quota and existing authenticated quota still apply.
  bpOS uses a separate OpenAI key for both chat and retrieval embeddings.
  See [AI](AI.md#bpos-corvus-573) for the response contract and proof scope.
- **The chat route may read Build's prepared public showcase (#585).** The
  server offers two fixed reads on the Vercel production and staging targets.
  Production uses `BUILD_CORVUS_TOKEN` for the production Build origin, and
  staging uses `BUILD_CORVUS_STAGING_TOKEN` and a short-lived Vercel workload
  token for its protected origin. The cross-project Trusted Sources rule
  allows Portfolio staging to reach Build staging. The workload token stays
  on the server, and Sentry strips its request header and span attribute.
  Other targets have no Build tools. The existing viewer and quota checks
  run before a tool is offered. Each answer can spend one outbound lookup, with a three-second deadline and
  a validated response. Endpoints are fixed and redirects are refused.
  Client-supplied tool history is stripped before model conversion. A
  private shipment row can carry the showcase short name and title when
  Build discloses them, with no repository identifier or link. The chat
  route never requests GitHub, repository files or raw private records.
- **Nothing is ever read from a private repository's files** (#193). A
  private repository reaches the index only as a summary on the allowlist in
  `src/lib/ai/privateRepoSummaries.ts` (named entries only, no wildcard),
  validated so no URL, owner or GitHub address can enter it. The name and
  blurb are owner-written; since #470 a `description` or `topics` the owner
  left empty is read from `GET /repos/{owner}/{repo}` and nothing else, with
  `CORVUS_GITHUB_PRIVATE_METADATA_TOKEN`: a separate fine-grained token,
  read-only **Metadata** permission, allowlisted repositories only, never
  shared with the public sync. Unset, the sync makes no request for a private
  repository. Mechanism: `docs/AI.md` § Private repositories.
- A repository made private or deleted must stop being retrievable.
  _Moved from § Never-leak_, which describes the three mechanisms that carry
  it (`assertIndexableRepo` in `src/lib/ai/githubRepos.ts:109`, among them).

## Consent and analytics data

- **Nothing that needs consent runs before it where consent is required.**
  GA4 is the only consent-gated vendor. It is registered only on production
  with a measurement id, through c15t's Google tag with its always-load flag
  turned off [source: `src/components/consent/consent-config.ts`]. Where the
  geo cookie says consent is required, or geo is unknown (fail-closed,
  `src/lib/consent/jurisdiction.ts`), `measurement` stays denied until the
  visitor grants it, and until then nothing is loaded from or sent to a
  Google host (#361; before it, the always-loaded tag sent a cookieless
  consent-mode ping). **One exception, open in #375:** a visitor whose
  `measurement` was granted automatically in a region that does not ask, and
  who then loads the site from one that does or from an unknown one, has that
  stored grant restored as the page starts, so the tag loads on that page
  (`docs/ANALYTICS.md`, "What is not covered"). Mechanism:
  `docs/ANALYTICS.md`; browser proof: `e2e/consent-google-analytics.spec.ts`.
- **No other script that sets non-essential cookies or identifies a visitor
  loads.** `[measured 2026-09-27]` the frontend's third-party scripts are
  Vercel Analytics and Speed Insights (cookieless), Cloudflare Turnstile
  (security, essential) and GA4 through c15t. A new analytics or marketing
  vendor ships as a consent-gated script in a consent category.
- **Error reports carry no identity.** No `sendDefaultPii`, no Clerk
  identity in `Sentry.setUser`; the one user field is the random per-tab id
  from `src/lib/observability/sessionId.ts`. `[measured 2026-09-27]` the
  only `Sentry.setUser` call is in `src/instrumentation-client.ts`, and
  `sendDefaultPii` appears nowhere in the tree. Changing that
  is a change to `isSessionIdAllowed()` and to `docs/ANALYTICS.md`
  § Sessions in Sentry. The client-side Sentry **Logs** calls carry no
  identity either `[measured 2026-09-27, at ac9a0d0]`:
  - `reportHistoryWriteRefusal` (`clientTelemetry.ts`), the logger for the
    history-write guard that `src/instrumentation-client.ts` installs on every
    route (#268; it was `/tech` only, as `tech.history.write_dropped`, before),
    logs `history.write_dropped` with `{ method, outcome, path }` only, where
    `path` is `window.location.pathname` (no query string, no user data) and
    `outcome` is `retrying`, `gave_up` or `retry_failed` (a refused replace
    is retried since #272, so `dropped` is no longer logged), once
    per method, outcome and route per page load (#306).
  - The guard (`src/lib/history/historyWriteGuard.ts`) contains only the
    browser's history-throttle `SecurityError` (matched on name and message,
    so the cross-origin `SecurityError` is not mistaken for it)
    [source: `isHistoryThrottleError`]. Any other error from a call on the
    caller's stack is rethrown untouched; one from a timer retry has no caller
    to reach, so it is logged `retry_failed` and the retry stops, not
    rethrown [source: `installHistoryWriteGuard`'s `scheduleRetry`].
  - The server and edge runtimes redact email addresses from breadcrumbs
    and spans (`beforeBreadcrumb`, `beforeSendSpan`) and from the
    request an error or transaction event carries (`beforeSend`,
    `beforeSendTransaction`), because Resend's SDK puts a contact's
    address in its URL path, which Sentry's fetch instrumentation records,
    and Sentry's HTTP integration captures incoming request bodies, where
    the newsletter and contact forms post one (#409). An address is
    matched plain, with its `@` as `%40`, or JSON-escaped as `\u0040`.
    Strings are redacted four levels deep, an `Error` keeps its name,
    message and stack, functions are dropped, and a container nested
    deeper is replaced with `[redacted]` [source:
    `src/lib/observability/sentryConfig.ts`, `redactEmailAddresses`].
  - The server sends its `console.warn` and `console.error` lines to Sentry
    Logs, so on the Clerk webhook's path (`src/app/api/clerk/webhook/route.ts`,
    `src/lib/email/resendContactMirror.ts`) those lines carry no Clerk user
    id, and the id is withheld from any error message they quote
    (`boundedErrorMessage`'s `withheld`; #506). Those that have a Resend
    contact id keep it, to name the contact to repair by hand. The mirror's
    read and delete failures on `user.deleted` carry neither id: find that
    delivery by its time in the Clerk dashboard's webhook log and redeliver
    it. The `console.info` lines, which are not sent, keep the Clerk id. The
    webhook tests pin it.
  - The browser applies the same request, breadcrumb and span redaction.
    It also redacts email addresses from event messages, exceptions (type,
    value, mechanism and each stack frame's strings), `extra` data,
    debug-image file names, transaction names including the envelope trace
    header, and log messages and attributes (#480). The client code sets no
    tags, contexts or fingerprint, and its user is the random session id, so
    those fields are sent as they are.
  - `clientTelemetry.ts` sends a speech-recognition error code and a
    boolean [source: `src/lib/observability/clientTelemetry.ts:36-39`].
- **A mailing-list contact is captured only with consent.** The contact
  form captures only when its unchecked-by-default opt-in is set and the
  message was delivered [source: `src/app/api/contact/route.ts`]; sign-up
  capture comes through the verified Clerk webhook, and only for an account
  whose sign-up ticked the same unchecked-by-default opt-in (#362) [source:
  `src/app/api/clerk/webhook/route.ts`, `hasMailingListOptIn`]. The
  Newsletter Signup block's form is **double opt-in** (#411): a submit only
  emails the address an encrypted, expiring link, and the address joins the
  list, or rejoins it after an unsubscribe (#407), only when its owner
  presses Confirm on the page the link opens. Each link works once, so a
  link already used cannot undo a later unsubscribe; an unused link issued
  before the unsubscribe can still confirm until it expires (3 days), which
  only the inbox's owner, or someone the link reached, can do. Single use
  is shared across instances through Upstash; a production deploy without
  Upstash refuses every confirmation (503) rather than hold it per
  instance. So no one can put another
  person on the list, or back on it; the form can still send a
  confirmation to someone else's address, which its rate limit bounds, and
  Turnstile too when `TURNSTILE_SECRET_KEY` is set. Every success reply is
  the same and every failure reply (503, when Resend fails) is the same
  (#409), so neither says whether the address was already on the list
  [source: `src/app/api/newsletter/route.ts`,
  `src/app/api/newsletter/confirm/route.ts`,
  `src/lib/email/newsletterConfirmToken.ts`]. Mechanism:
  `docs/AUTH.md` § Email capture.
- **Broadcasts:** Respect the marketing consent field, and honor
  per-contact unsubscribe state before any broadcast ever sends. _Moved from
  `docs/AUTH.md` § Email capture (#247 addendum 2)._ Every broadcast carries
  Resend's Unsubscribe Footer, which is how a subscriber with no account
  leaves, and the first send to the list is tested for the link first
  (`docs/AUTH.md` § Leaving the list, #365).

## Dependency advisories

- **The bar: a PR into `develop` does not introduce a runtime dependency
  with a high- or critical-severity advisory.**
  `.github/workflows/dependency-review.yml` fails such a PR
  (`fail-on-severity: high`, default `runtime` scope); moderates and
  dev-only paths are reported, not blocking. On `develop → master` the
  check is warn-only, because that diff re-evaluates the whole tree.
  `[measured 2026-09-27, GitHub rules API]` `dependency-review` is a
  required status check on `master`, where warn-only lets it pass; `develop`
  requires no checks, so a red run on a `develop` PR is held by review, not
  by branch protection. Rationale: `docs/DEPENDENCIES.md` § Supply-chain
  policy.
- **Residual advisories are tracked in #100**; `pnpm audit` and
  `pnpm audit --prod` are the check (`docs/DEPENDENCIES.md`). Fix one with an
  in-range bump where one exists. An override is the lever when none does.
- **An agent may add an override that crosses a declared range, without
  asking Brandon, when all of these hold** (Brandon, 2026-11-15, #347):
  - it clears a known advisory or a documented bug;
  - it is capped at the fixing version within the same major: an exact
    version, `~`, or a bounded range, never an open `^` that keeps floating;
  - the build and tests pass;
  - one row in the table below records it.
- **Brandon decides** an override that crosses a major version, one with no
  advisory or bug behind it, and anything the dependency-review check or
  `pnpm audit` flags.
- **An override is dropped once its parent catches up.** The Dependabot
  cleanup (the agent sweep of open Dependabot alerts, as in #345) checks
  each row's exit, and so does any bump of a row's parent package.

| Override                           | Advisory or bug                                                                                                           | Parent and declared range                                                            | Crossed path                                                                                       | Exit                                                                                                                                                       | Decided                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `@modelcontextprotocol/sdk` 1.32.2 | GHSA-f897-62hf-6gxq, -6qxp-vccf-f47h, -46jr-4wx8-v453, -rvq5-wwqv-78pq, -6prh-2h8m-c8cw, -22jm-h49p-29qw                  | `@payloadcms/plugin-mcp` 3.94.2: exactly 1.32.0; `mcp-handler` 1.1.0: exactly 1.26.0 | prod                                                                                               | a Payload release pins ≥1.32 and the `mcp-handler` it resolves declares a range that admits ≥1.32.0 (evidence: `docs/DEPENDENCIES.md` § Known unmet peers) | Brandon, 2026-11-14 (#312)          |
| `dompurify` `^3.5.0`               | Dependabot alerts #289, #371, #391, #392, #393; floor raised to 3.5.0 for #445 (GHSA-hrxw-jjj6-2g2j) on 2026-12-28 (#649) | `monaco-editor` 0.56.0 (Payload's admin code field): exactly 3.4.8                   | prod (admin)                                                                                       | a `monaco-editor` release the tree resolves pins ≥3.5.0 (0.58.0 pins 3.4.17)                                                                               | Brandon, 2026-11-15 (#345)          |
| `better-sqlite3` `^13.0.3`         | v11 aborts the Evalite job at worker teardown (exit 134; `pnpm-workspace.yaml` comment)                                   | `evalite` 0.19.0: `^11.6.0` (crosses a major)                                        | dev and CI; the prod graph also holds it as `drizzle-orm`'s optional peer, never loaded (Postgres) | an `evalite` release declares `^13`                                                                                                                        | Brandon, 2026-11-15 (#347)          |
| `postcss-selector-parser@6` 6.1.6  | GHSA-rj75-hqrm-r3gf, GHSA-67xj-gfww-g738 (Dependabot alerts #413, #452)                                                   | `@tailwindcss/typography` 0.5.20, its latest: exactly 6.0.10                         | build (the typography plugin parses its own selectors when CSS is compiled)                        | a typography release the tree resolves declares ≥6.1.6                                                                                                     | agent rule above, 2026-12-28 (#649) |

- **Floors inside every declared range need no row above.** The 2026-12-28
  pass (#649) added eight: `es-toolkit@1` `^1.53.1` (GHSA-mc5p-3gj7-h877),
  `glob@13` `^13.0.7` (GHSA-3g3m-2fjr-6pw4), `semver@6` `^6.3.2` and `semver@7`
  `^7.8.6` (GHSA-rfgr-cjwv-66j6), `hono` `^4.13.26` (GHSA-fchq-xxfc-3c5m),
  `happy-dom@20` `^20.14.6` (GHSA-5fpq-26gf-qwcr, the medium only; its highs
  are below), and `hast-util-raw@9` `^9.2.1` with `parse5@8` `^8.1.1`
  (GHSA-wp8c-jm64-5g84).
  The last pair works through the parent: Streamdown's `rehype-raw` admits
  `hast-util-raw` 9.2, which declares `parse5` `^8.1.0` where 9.1.0 declared
  `^7`, so `parse5` 7 left the tree with no range crossed. Each is in
  `pnpm-workspace.yaml` with its requesters.
- **Residuals from that pass**: everything `pnpm audit` still reports. Each
  needs a major version, or a `0.x` minor that a caret range treats as one,
  so each is Brandon's to decide. The one exception is `katex`, which a
  Streamdown bump inside its declared range would remove (#651). Where an
  in-range release cleared part of a package's advisories, that floor is
  above and the row lists only what is left. "Where it runs" is read from
  the installed tree on 2026-12-28; an entry marked _inferred_ was reasoned
  from the requester's role, not traced to a call.

| Package, installed      | Advisory (alert)                                                                                                                 | Fixed in       | Requester and declared range                                                                                                                                 | Where it runs                                                                                                                                                                                                                                                                                                                                | Exit                                                                                                                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zod` 3.25.76           | GHSA-mrhx-c7xc-m3w5, high (#397)                                                                                                 | 4.6.6          | `@payloadcms/plugin-mcp` 3.94.2: `^3.25.50`; the MCP SDK and `zod-to-json-schema` resolve the same copy; so does the SDK under Spotlight's `@hono/mcp` (dev) | prod: validates authenticated `POST /api/mcp` messages and tool input. The advisory is one issue object per failing array element with no cap; `limitMcpRequests` refuses a body over 2 MiB or 200,000 JSON values before the SDK parses, so the count is bounded, not removed. The rest of the app runs `zod` 4.6.7                         | a Payload release whose MCP plugin declares a `zod` range that admits ≥4.6.6                                                                                                                                                                                   |
| `happy-dom` 20.14.6     | GHSA-834v-8h66-3h79, high (#407); GHSA-c8p4-j97h-3vg8, high (#428)                                                               | 21.0.4         | `@lexical/headless` 0.50.0 (Payload's rich text): `^20.9.0`; `vitest` 4.1.12's optional peer `happy-dom: *` resolves the same copy                           | not loaded: only the package's `@lexical/headless/dom` entry imports it, and nothing in Payload's built files or this repository imports that entry; Vitest loads it only under `environment: 'happy-dom'`, which nothing sets. The 20.x line ends at 20.14.6, the floor above, which cleared the medium (#427) and still carries both highs | a Payload release on a Lexical whose headless package declares `^21.0.4` (0.54.0 does)                                                                                                                                                                         |
| `glob` 13.0.7           | GHSA-qxr8-q827-836c, medium (#440)                                                                                               | 14.0.6         | `@sentry/bundler-plugins` 10.78.0: `^13.0.6`; the Storybook docgen plugin: `^13.0.1`                                                                         | build, _inferred_: both requesters run when the site or Storybook is built, on patterns from this repository's configuration                                                                                                                                                                                                                 | both requesters declare `^14`. `@sentry/bundler-plugins` does from 11.x only, a Sentry major: its 10.x line ends at `^13.0.6`                                                                                                                                  |
| `glob` 11.1.0           | GHSA-3g3m-2fjr-6pw4, medium (#439)                                                                                               | 13.0.7         | `@fastify/static` 8.3.0 under `evalite`: `^11.0.0`                                                                                                           | dev: the eval harness's local server (#100)                                                                                                                                                                                                                                                                                                  | `evalite` moves its `@fastify/static` (#100)                                                                                                                                                                                                                   |
| `@fastify/static` 8.3.0 | GHSA-83w8-p2f5-377r, high (#219); GHSA-x428-ghpx-8j92 (#212), GHSA-pr96-94w5-mx2h (#213), GHSA-8pvw-jcv7-9cmj (#220), all medium | 10.1.2         | `evalite` 0.19.0: `^8.2.0`                                                                                                                                   | dev, _inferred_: the eval harness's local results server, on a developer's machine or in the Evalite CI job (#100)                                                                                                                                                                                                                           | `evalite` declares `^10` (#100)                                                                                                                                                                                                                                |
| `file-type` 19.6.0      | GHSA-5v7r-6r5c-r473, medium (no open alert)                                                                                      | 21.3.1         | `evalite` 0.19.0: `^19.6.0`                                                                                                                                  | dev, _inferred_: the eval harness reads the type of a file an eval attaches. Payload's own copy is 21.3.4 (#100)                                                                                                                                                                                                                             | `evalite` declares `^21` (#100)                                                                                                                                                                                                                                |
| `minimatch` 10.2.5      | GHSA-g3hv-75wg-m249 (#430), GHSA-c859-jr93-m5j4 (#442), both medium                                                              | 11.0.1, 11.0.8 | `glob` 11 and 13: `^10.1.1`, `^10.2.2`; `@typescript-eslint/typescript-estree`: `^10.2.2`                                                                    | build and lint, _inferred_: patterns come from this repository's configuration, never from a request                                                                                                                                                                                                                                         | all three paths move: `glob` 13 declares `^11` (13.0.7 still declares `^10.2.2`); `@typescript-eslint/typescript-estree` does from 8.75.0; and `glob` 11 leaves with `evalite`'s `@fastify/static` (#100). One alone clears nothing while another holds a copy |
| `katex` 0.16.47         | GHSA-238p-pmpm-9mq7, low (#370)                                                                                                  | 0.18.2         | `mermaid` 11.17.0 under Streamdown: `^0.16.47`                                                                                                               | not loaded in the app: Streamdown 2.5.0 draws a diagram only through a `plugins.mermaid` its caller passes, `CorvusChat` passes none and `@streamdown/mermaid` is not installed, so a mermaid fence shows as source (`docs/AI.md`). One test loads `mermaid` itself (`duplicateBuildChart.mermaid.test.ts`), on charts with no math          | Streamdown ≥2.6.0, inside the declared `^2.5.0`, declares no `mermaid`: `mermaid` and `katex` leave the tree, and that test needs another way to reach a Mermaid parser (#651). Or a `mermaid` 11 release admits ≥0.18.2 (11.17.2 does not)                    |
| `esbuild` 0.18.20       | GHSA-67mh-4wv8-2f99, medium (#210)                                                                                               | 0.25.0         | `drizzle-kit` under `@payloadcms/db-postgres`, through the deprecated `@esbuild-kit`                                                                         | prod tree, not exploitable here: the advisory is about esbuild's development server, which nothing starts (#100)                                                                                                                                                                                                                             | `drizzle-kit` drops `@esbuild-kit` (#100)                                                                                                                                                                                                                      |

- **A mitigation does not clear an advisory.** Before #312's override, the
  MCP SDK's advisories stayed open behind a local mitigation, and the
  mitigation stays in place after it: 1.32's own tool-input limit
  (`maxToolInputElements`) cannot be turned on through the Payload plugin.
  `src/plugins/limitMcpRequests.ts` is a **partial** local mitigation for
  authenticated `POST /api/mcp` bodies: it bounds body size, batch size, JSON
  value count and nesting depth, refusing limit violations with a 413 before
  `mcp-handler` runs. The named constants and their rationale are linked from
  `docs/PAYLOAD.md` § Operating via MCP, "Request limits". It reads the body
  only inside the plugin's `overrideAuth`, after the plugin's own API-key
  check, apart from a `Content-Length` header check that reads nothing. It
  does **not** bound every request: Payload's method-override handling
  (`X-HTTP-Method-Override: GET` or `X-Payload-HTTP-Method-Override: GET` on
  a `POST`) reads the body with no limit before any endpoint or key check, on
  every `/api` route, and that remains open. Behaviour through the deployed
  Node adapter has not been measured.
- **New versions wait a day.** `minimumReleaseAge: 1440` in
  `pnpm-workspace.yaml` (#222); an exception in `minimumReleaseAgeExclude`
  needs a written reason beside it. Details: `docs/DEPENDENCIES.md`
  § Release-age gate.

## Operational data and infrastructure

**Operational** rules, moved here verbatim (#247) — from
`docs/MAINTENANCE.md` unless an entry says otherwise; the procedures around
them stay in the source doc.

- **Database backups** (`.github/workflows/db-backup.yml`): It is never an
  Actions artifact: this repo is PUBLIC, and a public repo's artifacts are
  downloadable by any logged-in GitHub user. The dump stays encrypted in the
  private bucket too — encryption is load-bearing, not optional. _Moved from
  § Recurring, the database-backups entry._
- **Restored data is real.** It holds live content and the users table.
  Never commit it, never attach it to an issue, never upload it anywhere.
  _Moved from § Local database from backups._
- **Local database container:** keep the loopback prefix — the container
  holds real content behind the well-known `postgres` password, so it must
  never listen beyond the machine. _Moved from § Local database from
  backups, the port-conflicts note._
- **Rate limiting (Upstash):** Without Upstash env, dev fails open (never
  ship that state to production). _Moved from `docs/AI.md` § Guardrails
  (#247 addendum 2)._ `[source: src/lib/security/limiter.ts:13-26]` a
  production build without it logs a loud error and degrades to
  per-instance memory limits. **When Upstash is configured but failing**
  (a plan cap, an outage, a malformed reply such as #390's
  `s.map is not a function`, or a stall past `@upstash/ratelimit`'s 5 s timeout, which it would otherwise answer as a success), chat and the two public forms (contact, newsletter; one shared guard, `src/lib/security/publicFormGuard.ts`) **fail closed**:
  one Sentry capture per request (`LimiterUnavailableError`, cause kept, IP
  and limiter key redacted) and a 503 — chat's carries
  `code: 'chat_unavailable'`, which the chat UI shows as "temporarily
  unavailable". Chat closes because every turn spends model tokens; the
  contact form closes because open, it would be an unlimited sender into
  Brandon's inbox and the Resend quota, and the newsletter form because it
  would be an unlimited writer into the mailing list. `[source:
src/lib/security/limiterOutage.ts]`
- **Supabase Data API:** Do NOT add `public` (or any schema containing real
  tables) to the exposed-schemas list, and do NOT create tables in `api`;
  re-check both on the production project at promotion. _Moved from
  § Recurring, the Supabase entry._
