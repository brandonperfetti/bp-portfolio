# Content workflow

## The split (locked decision)

- **Notion = planning only**: drafting ideas, outlines, editorial calendar.
  No runtime integration, no sync jobs, no webhooks. Never rebuild them.
- **Payload = the CMS**: writing, editing, publishing, SEO, media.

## Publishing flow

1. Draft in `/admin` → Posts (autosave + versions are on).
2. Fill SEO tab (plugin-seo checks) and Meta tab (categories/tags).
3. Publish (or schedule, see [Scheduling](#scheduling)) — `revalidatePost` makes the article's detail
   page live at `/articles/[slug]` immediately. List surfaces converge on
   their TTLs, not instantly (measured 2026-08-10, docs/MAINTENANCE.md →
   Watchpoints): `/articles` and the search palette within ≤5 minutes.
   **Corrected 2026-09-10 (#209):** the sitemap is no longer one of them, and
   never did have "an hourly revalidate" — #76 removed `revalidate = 3600`.
   **Corrected again 2026-09-27 (#209):** the 2026-09-10 line went on to say
   the hooks "now purge `/sitemap.xml` on publish, unpublish and delete", which
   read as though that purge made the sitemap immediate; do not rely on it.
   `[measured, prod 2026-09-26, #209 comment]` pages and articles published
   after it shipped stayed out of the sitemap until a redeploy.
   The sitemap route is now assembled per request with no route-level cache
   (`getSitemapData` is gone); its two inner reads stay `'use cache: remote'`
   scopes tagged `posts`/`pages`, and the hooks' tag purge is expected to
   reach the next request on every instance — `[inference]`, not yet
   verified: a post-deploy production check under #209 is still pending. See
   `docs/SEO.md` § Indexing surfaces.
4. Slugs lock after creation (`slugLock`). Changing a published slug breaks
   the URL contract — add a redirect via plugin-redirects if truly needed.
   A new draft created via MCP with an explicit `slug` must also pass
   `slugLock: false` — with the default `slugLock: true` the slug keeps
   following the title until first publish and the chosen slug is dropped
   [source: the Posts collection schema, first agent content run
   2026-09-10]. The server keeps an explicit slug on create either way;
   what re-derives it before publish is the admin form, where
   `SlugComponent` follows the title while `slugLock` is `true` and nothing
   is published, so reviewing the draft in `/admin` would rewrite it
   [source: `src/fields/slug/SlugComponent.tsx`]. Send `slugLock: true`
   back in the publish write (or any write once the slug is final): a
   stored `slugLock: false` is a standing unlock — `enforceSlugFreeze`
   defers to it, so a later write that carries a different `slug` moves the
   published URL (the old path redirects, but the URL contract is broken)
   where a stored `true` would have reverted it. A title-only write moves
   nothing either way: Payload seeds an absent `slug` from the stored
   document, so the slug hooks keep it [source:
   `src/fields/slug/enforceSlugFreeze.ts`, `src/fields/slug/formatSlug.ts`,
   `src/hooks/createPathRedirect.ts`, payload 3.88 `getFallbackValue`;
   pinned by the "title-only PATCH with the unlock" cases in
   `evals/post-placement-integration.test.ts` and
   `evals/pages-hierarchy-integration.test.ts`].

## Scheduling

**Schedule publish** in `/admin` (the menu beside Publish, on a post or a page)
stores a job that publishes or unpublishes it at a time you pick. A GitHub
workflow has production run what is due every 15 minutes (#510), but GitHub
starts it late: usually within the hour, occasionally about four hours. Do not
schedule something that must be out at an exact minute. What starts it and how
to stop it is in
[`docs/MAINTENANCE.md`](MAINTENANCE.md) § Scheduled publishes.

- **Check the type before you save.** For a post or page that was never
  published, the menu preselects Unpublish, which would change nothing.
- It publishes the draft as it is **stored when the job runs**, as the account
  that scheduled it, with that account's access at that moment.
- Cancel before the time, not at it: one that has started publishes anyway.
- A schedule that did not run within **six hours** of its time never runs. One
  that failed is not retried. Schedule it again in either case.
- It does not wait for anyone who is editing. With the document open in `/admin`
  its half-finished draft is published, and the editor's lock is removed.
- Staging has no clock: nothing scheduled there runs by itself.

**A future `publishedAt` is not a schedule.** A published post with one is kept
off `/articles`, search, the sitemap, the feed, `llms.txt` and Corvus until
that date, but it is published: its own page opens, and the API and some blocks
show it. To keep a post private until a date, leave it a draft and schedule it.

## Draft preview

Admin Live Preview / Preview buttons hit `/next/preview?path=…` and render
draft content; `/next/exit-preview` clears. The route turns draft mode on only
for a signed-in owner or agent account (its session, #489), and only for a path
on this site. The URL carries no secret: it used to carry `PREVIEW_SECRET`,
which put it in request logs and browser history (#275).

## Migration provenance

The v3 archive was migrated from Notion by
`scripts/migrate-notion-to-payload.ts` (one-time): slugs preserved and
locked, bodies converted to Lexical, covers uploaded to Blob, everything
landed as drafts for review-then-publish. It stays for reference; it is not
part of any recurring workflow. The one-off `Posts.authors` backfill now
lives in the applied migration
`src/migrations/20260813_154606_authors_collection.ts` (the spent
`scripts/fix-migrated-posts.ts` audit script was removed in W5).

## Payload MCP

`/api/mcp` (plugin-mcp, API-key auth) lets agents CRUD content
programmatically — the supported automation path now that Notion sync is
gone.

**An MCP write purges what the same write from `/admin` purges**
([#274](https://github.com/brandonperfetti/bp-portfolio/issues/274), fixed
by `src/plugins/bufferMcpResponses.ts`). A deployment built before that fix
purges nothing on an MCP write; on one, send one `POST /api/revalidate` after
each write — see
[Stopgap: purge after every MCP write](#stopgap-purge-after-every-mcp-write-274).

See `docs/PAYLOAD.md` → **Operating via MCP** for the invariants agents
must respect (Lexical node set, locked slugs, live writes, home
`photoStrip`) and the bulk-edit recipes.

## Agent accounts (drafts only)

A CMS account has a `role` (#489). An **owner** has the whole CMS, as every
account did before. An **agent** writes drafts and uploads images, and cannot
make anything public. An account with no role has no access at all.

**An MCP key acts as the account it is linked to**, with that account's role at
the moment of the call. A key linked to an owner publishes. So a key handed to
an agent must be linked to an agent account: the key's own tool checkboxes
narrow what it can call, and are not a substitute for the role.

| An agent account               | Can                                                                                                                  | Cannot                                                                                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Posts                          | read all, drafts and gated bodies included; create a draft; edit a post that has never been published, one at a time | publish, unpublish, schedule, set `publishedAt`, delete, duplicate, read or restore a version, edit a post that is or ever was public, update by `where`, use a slug another post has, refer to an account or key |
| Media                          | upload JPEG, PNG, WebP, AVIF or GIF; edit the alt text of its own uploads                                            | upload SVG or PDF, replace or re-crop a file, change anything else on a row, edit anyone else's upload, delete                                                                                                    |
| Pages, taxonomy, globals, rest | read what a visitor reads                                                                                            | write anything, read a page draft or version by API                                                                                                                                                               |
| Accounts and keys              | sign in and refresh its own session                                                                                  | read any account, its own included, change its own role, email or password, reset it by email, create, read or change a key                                                                                       |
| `/admin`, jobs, search reindex | nothing                                                                                                              | enter, schedule, run                                                                                                                                                                                              |
| Draft preview                  | open `/next/preview?path=/articles/<slug>` signed in (a login token or cookie; an MCP key cannot)                    |                                                                                                                                                                                                                   |

Rules that surprise:

- **"Never published" is for ever.** A hidden marker, `everPublished`, is set by
  the first publish and survives an unpublish. A draft somebody put a publish
  date on is closed to agents too, and so is one with a pending scheduled
  publish, until the owner cancels it: the job publishes whatever the draft
  says when it runs.
- **`draft: false` does not publish.** `updatePosts` defaults to it. An agent's
  write must end as a draft, whichever flags it used.
- **An agent's save is always a complete, valid post.** `draft` and `autosave`
  are ignored for it, so a post without a title or content is a `400`, not a
  half-saved draft.
- **Scheduling does not capture the text on the owner's screen.** `/admin`
  sends only the post's id, and the job publishes whatever is stored when it
  runs. Once it is scheduled, agents cannot edit the post; what an agent saved
  before that goes out, seen or not. A bulk publish in the list and a publish
  over MCP also use what is stored. Reload an agent's draft and read it before
  any of these. The Publish button in an open post sends what is on screen.
- **The MCP cannot upload a file**, for an agent as for anyone (§4). An agent
  uploads over REST: log in (`POST /api/users/login`), then
  `POST /api/media` as multipart with `file` and `_payload`, and attach the id
  with `updatePosts`. The stored file name gets a random suffix, so an upload
  never lands on an existing file.

**Setting one up** (an owner, in `/admin`): create the user with role _Agent_,
then create an MCP key and pick that account as its user. Use a mailbox the
owner controls. Delete its keys before deleting the account. Giving an agent
account the Owner role gives its existing keys the whole CMS: revoke them first.
To cut an agent off, delete its keys and then the account. An owner's delete,
role change or password change wins over a sign-in, refresh or save already
running, which gets a `409` (an error in GraphQL's `200`, a `400` in an update by
`where`; `src/access/guardAccounts.ts`). Logging an account out does not win:
change its password. A form opened before the change is a new save: reload an
account before you save it.

**What the role does not cover:**

- **`POST /api/media/ingest`** authenticates with the shared
  `CMS_REVALIDATE_SECRET`, not an account, so whoever holds that secret can
  create Media whatever their role. Narrowing it is
  [#241](https://github.com/brandonperfetti/bp-portfolio/issues/241). Do not
  give an agent on a drafts-only key that secret.
- **Deployments built before the role** run the old rules on the same
  database, where any account can do everything: an old production deployment,
  a Preview of an older branch, or an alias still pinned to one. Vercel
  Authentication covers generated URLs; it does not cover every alias.
  **Gate: create no agent account or key in production until** every address
  that reaches production without Vercel Authentication runs a build with the
  role (list every alias and domain of the Vercel project, compare each one's
  deployment with the current one, and request it signed out; remove or repoint
  the rest; check again each time), and the agent holds no
  `VERCEL_AUTOMATION_BYPASS_SECRET`. The same for staging and its Previews.
  **Before rolling back or promoting a build from before the role, remove every
  account that is not an owner, and its keys** (`docs/MAINTENANCE.md` § Rolling
  back past account roles).
- **Alt text of an agent's own upload** stays editable after a post that uses
  it is published, also when an owner has replaced the file since. The image
  itself does not: an alt-text edit that a replacement overtakes gets a `409`.
  To take that away, the owner uploads their own copy and attaches that.
- **A draft can hold a slug or path** an owner wants; the owner renames or
  deletes it.
- **Draft preview shows every draft on the site**, pages included, although
  the API refuses an agent a page draft: draft mode is one cookie for the site.

`evals/agent-role-integration.test.ts` pins all of it over REST, GraphQL and
MCP, and `evals/agent-upload-blob-integration.test.ts` the upload with the Blob
adapter on. How it is enforced: `docs/SECURITY.md` § Payload access control.

## The Content Run (agent SOP)

One agent session produces one article end to end. This replaces the
legacy Notion pipeline (Content Database + Image Jobs queue + three
workers) — a single session that can draft, generate, _look at_ its
candidates, and publish needs none of that coordination machinery. The
2026-08-09 staging run predates the current cover upload procedure. The
exact-ID Admin API check and uncertain-upload recovery have yet to run on
staging.

### 0. Prerequisites

- Payload MCP connector (find/create/update/delete over content
  collections + createMedia/find/update).
- Cloudinary MCP connector (asset management) — the archive of every
  cover's original and the source of the 16:9 JPEG derivation the ingest
  route pulls (`sign-upload`/`upload-asset`). Cover uploads also require an
  authorized Cloudinary Admin API connection for the exact-ID pre-check.
  Cover direction, generators and the upload rules:
  **docs/CONTENT_IMAGERY.md**.
- An image generator for the cover. Agents use GPT Image (`openai/gpt-image-2`,
  OpenClaw `image_generate` on the OpenClaw OAuth route); Midjourney is Brandon's paste path
  (docs/CONTENT_IMAGERY.md §10). _History, 2026-11-22 (#415):_ this bullet
  used to say AI cover generation was retired as of 2026-08, when covers
  were code-rendered SVG. That stopped being true on 2026-09-27, when all
  53 live covers became Midjourney photographs.
- `CMS_REVALIDATE_SECRET` — auths `/api/revalidate` AND
  `/api/media/ingest`. The **app** reads this bare name for whichever
  environment it is deployed to (Preview + the custom `staging`
  environment share one value; production has its own). A **script never
  reads the bare name** — that is the local dev server's gate and 401s
  against any remote route. It sources the target environment's value
  from the script-only pair in `.env.local`, `CMS_REVALIDATE_SECRET_STAGING`
  or `CMS_REVALIDATE_SECRET_PRODUCTION`, selected explicitly and paired
  with that environment's base URL (documented in `.env.example`; values
  live in 1Password). The value in Vercel and the script copy are separate
  stores — nothing copies one to the other — so rotating an environment's
  value is three steps: rotate it in Vercel, update the script copy in
  both places (1Password is the record; `.env.local` is what a script
  actually sends), then redeploy that environment (a running deployment
  keeps the value it was built with). Skip either later step and the route
  answers the script with its JSON 401 — the same response whichever side
  is stale; skip both and the pair stays matched only until the next deploy.
  **Never give it to an agent that works on a drafts-only account** (see
  [Agent accounts](#agent-accounts-drafts-only)).
- `VERCEL_AUTOMATION_BYPASS_SECRET` (script-only, `.env.local`) — sent as
  the `x-vercel-protection-bypass` header. Vercel Authentication on this
  project is `prod_deployment_urls_and_all_previews` [measured
  2026-09-17], so the header is required against **any `*.vercel.app`
  URL** — staging, previews, _and_ production's own deployment URL — and
  unnecessary only against the custom domain `brandonperfetti.com`.
  Target production by its custom domain and the header question goes
  away; target staging (a `*.vercel.app` alias) and it is mandatory.
- **Runtime for the ingest step.** Only a shell that can load `.env.local`
  can run it — in practice a Claude Code session on the owner's machine.
  A Cowork session can do neither: its sandbox cannot reach the
  Vercel-protected hosts (egress proxy 403 on CONNECT) and it never holds
  the secrets [measured 2026-09-10/11]. When the agent runs in Cowork,
  the ingest is owner-run (or the human path in §4). Loading note: a bare
  `export NAME` does not read `.env.local` — load the file into the shell
  first; an empty bypass header shows up as Vercel's
  `401 Protected deployment`, not as the route's JSON error.

### 1. Pick

Select the next item from the Content Calendar (Notion, planning-only:
topic, angle, audience, publish date — nothing else lives there).

### 2. Draft

Write the article in-session per **docs/CONTENT_STYLE.md** (voice,
article types, quality gates, revision loop — distilled from the retired
Notion SOPs); create it as a **draft** Post via MCP
(`createPosts`, `draft: true`, `_status: "draft"`). Full bodies fit in
one call — a 35,495-byte, 64-node Lexical body round-tripped intact in a
single `createPosts` and read back node-for-node (measured 2026-09-10,
staging post 56). The earlier ~12 KB figure was a lower bound, not a
limit; the true limit is unknown, so do not split a body below that
measured size. (The historical ~2KB truncation applied to
JSON-in-a-string params only, not structured `content`.) Respect the
Lexical node registry (docs/PAYLOAD.md); ≥1500 words for technical
posts; never put image prompts in the body.

### 3. Covers

Follow **docs/CONTENT_IMAGERY.md** in full; this section only places it
in the run. Generate → pick → upload → ingest → attach:

1. **Recipe.** Write the cover's recipe (§2 there), each dial with a
   one-line reason, and check it against the cover history for rotation
   (§9 there, `docs/cover-history.json`).
2. **Generate.** Agents use GPT Image with the tuned prompt form;
   Midjourney is Brandon's paste path (§10 there). Review each candidate
   against the rules, on the light and the dark card, and run the
   distinctiveness gate.
3. **Pick.** Upload the candidates under `…/{slug}/candidates/` and hand
   them to Brandon. He picks; match the pick by its job id, never by
   prompt wording or by eye.
4. **Upload** the pick to the next provider-aware series id (§11 there):

       bp-portfolio/images/articles/{slug}/cover-<provider>-<letter>

   For example `cover-gpt-B` for an agent's second cover on a post, or
   `cover-mj-B` for Brandon's Midjourney paste. `cover-mj-A` is the live
   history; `cover-a/b/c` and `cover-ds-A` are retired namespaces. Follow
   the exact-ID lookup and uncertain-upload instructions in
   `docs/CONTENT_IMAGERY.md` §11 Upload. `sign-upload` forces
   `overwrite: true`, so a collision is silent.
   Keep the native PNG unresized, with a same-size JPEG (about quality 90) beside it that is under 10,485,760 bytes (docs/CONTENT_IMAGERY.md
   §11 Upload). The GPT Image pilot stays local until #415 lands and
   Brandon approves the attach (§11 Pilot hold).

5. **Ingest** the 16:9 derivation
   (`c_fill,ar_16:9,g_auto,w_2048/q_auto:good,f_jpg`) through the route
   in §4. No Cloudinary generative or AI transform (`e_upscale` included)
   is part of the flow.
6. **Attach** in §5, once Brandon approves it: `heroImage` and
   `meta.image`, recording each field's previous media id for rollback.

Publishing stays separate: no cover step publishes, unpublishes or
reschedules a post.

### 4. Ingest the winner

Two paths, one outcome: a Media row in Blob with real bytes behind it.

**Human path (simplest when a person is at the keyboard):** download the
16:9 JPEG derivation (docs/CONTENT_IMAGERY.md §11 Ingest URL), check it is
2048×1152, and upload that file, not the original PNG, in the admin Media
collection or straight from the post's Hero Image field. Then attach the
resulting media id via MCP `updatePosts` (§5). No secret, no curl.

**Agent path:** the MCP cannot upload files (`createMedia` requires
multipart; admin "Paste URL" is a client-side fetch — spiked
2026-08-09). Worse, the wrong shape does not fail: `createMedia` with
metadata-only fields (`filename`, `mimeType`, `width`, `height`,
`filesize`) is **accepted** but fetches nothing — it mints a row whose
Blob URL is derived from `filename` with no bytes behind it, a dead row
that only appears to render if some other upload already put a file at
that exact path (measured 2026-09-23, staging media 176; staging and
production share one Blob store). **Refused since #242 (2026-09-27):**
a Media create that carries `url`, `filename`, `mimeType`, `filesize`,
`width` or `height` with no file now fails with a 400 whose message names
`POST /api/media/ingest` [source: `refuseCreateWithoutUpload` in
`src/collections/Media.ts`; live on an environment only once that
environment has deployed it]. **Corrected 2026-09-27:** "fetches nothing"
and "no bytes behind it" above are not what the code does — do not rely
on them. **Corrected again 2026-09-27 (same day):** the first correction
said Payload fetches the `url` "and then stores nothing, because the Blob
adapter uploads only a file sent with the request"; that is also wrong —
do not rely on it either. What the code does, given a `filename` and a
`url` and no file: Payload's create fetches the `url` server-side, from any
public host (`generateFileData` → `getExternalFile`, payload 3.88.0 — none
of the ingest route's guard rails apply); if the fetch fails the create
throws (`FileRetrievalError`); if it succeeds the fetched bytes become the
request's file under the caller's `filename`, with overwriting forced on,
and the storage adapter uploads them [source: `generateFileData.js`
`:68,76,190,262,285`; `plugin-cloud-storage` `hooks/afterChange.js:10`].
`[measured, local disk, 2026-09-27]` with the guard removed and no Blob
token, a fileless create carrying a Cloudinary `url` and a `filename`
wrote a 109669-byte file at exactly that filename (the source's
`content-length`); with the guard it was refused. That the Blob adapter
does the same on staging or production is `[inference]` from the source —
not measured, since a Blob write is a third-party write. For staging media
176 this means the row rendering at a path production also uses is
consistent with the fetched bytes having been written to that path in the
shared store, rather than with a row that has nothing behind it; what
actually happened there is not established. The guard refuses before the
fetch. **Updates too (added 2026-09-27):** a fileless `updateMedia` (by id
or by `where`) does not fetch or write, but one carrying a new `filename`
re-points the row at a path that is not its own file and orphans the old
one, and one carrying `mimeType`/`filesize`/`width`/`height` rewrites them
to whatever was sent `[measured, local disk, 2026-09-27]`; on Blob the
re-pointed URL shows whatever object sits at that path in the shared store
`[source; inference, unmeasured]`. Such an update is now refused with a
400 naming `POST /api/media/ingest` when any of those five fields
_differs_ from the stored value and no file is sent
[source: `refuseFilelessFileRewrite` in `src/collections/Media.ts`].
`alt`, focal point and the file fields sent back unchanged still pass; to
replace an image, ingest a new Media row and attach its id. _Corrected
2026-09-27 (CodeRabbit round 1 on #271, #270):_ this said an update
carrying an `?uploadEdits` query was "not covered, unmeasured"; do not rely
on that. `[measured, local disk, 2026-09-27]` under that query Payload
re-fetches the file from the body's `url` and `filename`; such an update is
now refused unless both match the stored row
[source: `refuseUploadEditsRefetch` in `src/collections/Media.ts`; the
receipts are in `docs/SECURITY.md` § Media uploads]. What still passes is a
separate claim: `[measured, local disk]` an admin-shaped crop and
focal-point edit (the doc as read, plus `uploadEdits`) pass;
`[inference]`, unmeasured, that the real admin form posts that shape; not
measured on Blob. Never attach a cover with `createMedia`. Use the ingest route — a **media-creation** route
(Cloudinary source → Media doc), not a cache-revalidation call; it only
reuses the secret's name:

    POST https://<host>/api/media/ingest
    Content-Type: application/json
    x-vercel-protection-bypass: <VERCEL_AUTOMATION_BYPASS_SECRET>   # any *.vercel.app host; omit on brandonperfetti.com
    { "secret": <that host's value: CMS_REVALIDATE_SECRET_STAGING or _PRODUCTION>,
      "url": <Cloudinary 16:9 JPEG derivation URL, docs/CONTENT_IMAGERY.md §11>, "alt": <alt text> }
    → { ok, media: { id, url, filename } }

Auth is the **JSON body** (`secret`), never an `Authorization` or custom
header [source: `src/app/api/media/ingest/route.ts`]. The route compares
it to its own `CMS_REVALIDATE_SECRET`; only the script's _source_ of the
value is environment-named (§0). Pick the environment once and derive
both the host and the secret variable from it — never mix. Fail fast if
the variable is unset, build the body with `jq --arg`, and never echo the
value into output, handoffs, or receipts. Tell the two failures apart: a
wrong or missing bypass header fails at the Vercel edge _before_ the
route runs (a non-JSON `401 Protected deployment`); a wrong secret
reaches the route and returns `{"ok":false,"error":"Unauthorized"}`.

The Media guard rule and the ingest route's rails: `docs/SECURITY.md` § Media uploads.

Server-side fetch → Media doc in Blob via the Local API (dimensions,
sizes, and the whole image pipeline apply); the stored filename is the
source URL's last two path segments joined with `-`, i.e.
`<slug>-cover-mj-A.jpg`. Guard rails: https + `res.cloudinary.com`
allowlist only; JPEG, PNG, WebP, AVIF or GIF only (the route itself
rejects a non-`image/*` response and SVG with 415, and any other
`image/*` — TIFF, say — passes that check but fails the Media
collection's allowlist with 422); 12MB cap (413) [source:
`src/app/api/media/ingest/route.ts`, `src/collections/Media.ts`].
Cloudinary = archive of the original + the 16:9 derivation; Blob = serving copy.

### 5. Attach, publish, verify

1. `updatePosts` → `heroImage` and `meta.image: <media id>`, SEO meta,
   categories/tags.
2. Publish now (`_status: "published"`), or leave it a draft and have an
   owner schedule it in `/admin` ([Scheduling](#scheduling)). A future
   `publishedAt` does not schedule anything: it publishes the page now. An
   agent account can do neither (#489): it stops here and asks the owner.
   Steps 3 and 4 wait for a scheduled publish until it has run.
3. **No hand purge needed** on a deployment that carries the
   [#274](https://github.com/brandonperfetti/bp-portfolio/issues/274) fix:
   the publish write purges like `/admin` does. On a deployment built
   before it, see [Stopgap: purge after every MCP write](#stopgap-purge-after-every-mcp-write-274)
   below, and send the call after the publish write, before you verify.
4. Verify the live article at `/articles/[slug]` and its entry in
   `/sitemap.xml`. Not verified = not done. _Corrected 2026-10-28 (#274):_
   this step said the revalidation hooks "make it live in seconds — no
   deploy". That holds for a write from `/admin` only. Through the MCP the
   hooks' purges are dropped, so without step 3 the article can stay out of
   the sitemap and `/llms.txt` for up to about 6 h. _Fixed 2026-10-28
   (#274):_ the MCP now purges like `/admin`, on deployments built with the
   fix `[measured on a local production build; the preview and production
checks are #274's AC 3 and AC 4]`.

### Stopgap: purge after every MCP write (#274)

**No longer needed on a deployment that carries the
[#274](https://github.com/brandonperfetti/bp-portfolio/issues/274) fix**
(`src/plugins/bufferMcpResponses.ts`). It stays here only for deployments
built before that fix: production, until the release that carries it.
Delete this section and its cross-references (§5 step 3, the Payload MCP
section above, and `docs/PAYLOAD.md` → Operating via MCP) once production
does.

**Why.** `[source: mcp-handler 1.1.0, next 16.3.4, traced in #274]`
`/api/mcp` returns its streaming response before the tool runs, so Next
sends the route's pending purges before the hooks have queued theirs
`[measured, local production build, 2026-10-28, #274]`: the MCP handler
resolved 279 ms before the page hook queued its purges. The hooks
still log "Revalidating …", and nothing is purged. `[measured, production 2026-10-28, #274
issuecomment-6474751173]` an article published through the MCP stayed out
of `/sitemap.xml` and `/llms.txt`; a page and a post unpublished through
it kept serving 200 from the edge. The same writes from `/admin` purge at
once. `/api/revalidate` is a separate request that awaits its own purges,
so it is not affected by that timing.

**When.** After every publish, unpublish, edit or delete of
already-published content made through the CMS MCP —
`createPosts`/`updatePosts`/`deletePosts` and
`createPages`/`updatePages`/`deletePages` alike. One call per write, or one
call after a batch of writes, covering every entry the batch touched. A
draft-only write needs no call: nothing public changed.

**The call.** `POST /api/revalidate` on the environment you wrote to
[source: `src/app/api/revalidate/route.ts`]:

    POST https://<host>/api/revalidate
    Content-Type: application/json
    x-vercel-protection-bypass: <VERCEL_AUTOMATION_BYPASS_SECRET>   # any *.vercel.app host; omit on brandonperfetti.com
    { "secret": <that host's value: CMS_REVALIDATE_SECRET_STAGING or _PRODUCTION>,
      "tags": ["posts", "pages"],   # plus "redirects" when the write changed a published path
      "paths": ["<public path>", "/articles", "/api/search", "/sitemap.xml"] }
    → 200 { "ok": true, "revalidated": { "tags": [...], "paths": [...] } }

- **Secret.** The same rules as the ingest route (§0, §4): pick the
  environment once and derive both the host and the secret variable from
  it, auth in the JSON body only, fail fast if the variable is unset,
  build the body with `jq --arg`, and never echo the value.
- **`paths`.** The entry's public path as `publicPathFor` computes it —
  `/articles/<slug>` for an unplaced post, `/<path>` for a post placed under
  a page (#153) and for a page (`/` for the home page) [source:
  `src/fields/slug/slugPaths.ts`] — plus `/articles` and `/sitemap.xml`.
  `/api/search` mirrors what the post hook purges (`purgePostSurfaces`);
  include it for a post. For an unpublish, a delete, a slug change or a
  placement move, send the **old** path too: it is the one still being
  served. Read it (`find` with `select: { slug: true, path: true }`)
  _before_ the write — after a move or rename the document no longer
  carries it, and after a delete there is no document to read. For a page
  move or rename that has descendants, also send every descendant page's
  and placed post's old and new path. Their purges are lost the same way:
  the subtree cascade purges each vacated path, and each descendant's own
  hook purges its new one [source:
  `src/collections/Pages/hooks/pageHierarchy.ts`, `cascadePagePaths`]. Read
  them before the write too (`find` on `path` under the old prefix).
- **`tags`.** Always both `posts` and `pages`. For a slug change or a
  placement move of published content, add `redirects` too.
  `createPathRedirect` writes a `redirects` row for the old path, and that
  row's own `redirects` purge (`revalidateRedirects`) runs inside the same
  MCP request, so it is lost the same way. Without it, the cached redirect
  list (`src/lib/cms/redirectsRepo.ts`) can keep missing or misrouting the row
  [source: `src/hooks/createPathRedirect.ts`,
  `src/hooks/revalidateRedirects.ts`]. Never send an empty or missing
  `tags`: the route then purges its whole fallback list, which works but
  hides a malformed body.
- **Read the response.** The route drops any entry that is not a non-empty
  string without saying so, so check that `revalidated.tags` and
  `revalidated.paths` echo what you sent.
- **A 401.** `{"ok":false,"error":"Unauthorized"}` comes from the route
  itself: the `secret` did not match that environment's
  `CMS_REVALIDATE_SECRET`, or the body did not parse as JSON (the route
  reads an unparseable body as `{}`, so a `jq` mistake looks exactly like a
  wrong secret). Usually the wrong environment's variable, an unset
  variable, or a script copy left stale after a rotation (§0).
  **Nothing was purged** — fix the secret and send the call again; the
  write itself already landed. A non-JSON `401 Protected deployment` is
  different: the bypass header was missing or wrong, and the request never
  reached the route.
- **Then verify** (§5 step 4). A 200 means the purges were sent, not that a
  visitor sees the change. `/sitemap.xml` reads the `posts`/`pages` cached
  reads per request, so it should show the entry on the next read
  `[inference]`. The same purge from `/admin` put an entry in within 15 s
  `[measured, prod 2026-10-28, #209 issuecomment-6473800226]`.
  `/llms.txt` sends its own `s-maxage=3600, stale-while-revalidate=86400`,
  a CDN TTL no purge reaches, so it can lag by about an hour more [source:
  `src/app/(frontend)/llms.txt/route.ts`; the `purgePostSurfaces` docblock
  in `src/collections/Posts/hooks/revalidatePost.ts`].

### Known limits (measured, dated)

- Media deletion is NOT exposed via MCP (deliberate) — test/orphan media
  cleanup is an admin action.
- Bulk `where`-updates on versioned collections can partially fail;
  retry failures individually (2026-08 bulk-publish lesson).
- Body size verified to ≥35 KB in a single call (2026-09-10, staging
  post 56); the true limit is unknown — re-measure before assuming
  anything larger.
- Staging and production Payload id sequences coincide (post 56 and
  media 175 exist in both) [measured 2026-09-17], and the two environments
  share one Blob store. Always name the environment alongside any id in
  a receipt, handoff, or ticket — a bare "media 175" is ambiguous.
  _Corrected 2026-11-22 (#415):_ the media sequences no longer coincide
  past 176. On 2026-09-26 staging media 177 became a cover rehearsal and
  production media 177 an unrelated image [measured, first-9 rollout
  receipt on #415]. Naming the environment is now the only safe form.
