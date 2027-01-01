# Maintenance

## Recurring

- **Payload upgrades**: bump `payload` + every `@payloadcms/*` to the same
  version in one commit; run `pnpm generate:types` + `pnpm generate:importmap`;
  run migrations locally; smoke the admin (editor renders a migrated post,
  SEO tab populated) before pushing. Two checks the 3.90 bump (#257) showed
  are needed:
  - **Run `migrate:create --skip-empty` with a dummy `BLOB_READ_WRITE_TOKEN`
    as well as without one.** CI's drift check runs tokenless, so a field a
    storage adapter adds only when enabled is invisible to it; the Blob
    adapter's `alwaysInsertFields` keeps the two the same, and the tokened
    run proves it still does.
  - **Do every upgrade action in the release notes on staging and
    production.** For 3.90.0, a queued scheduled publish or unpublish from
    before the upgrade fails when it runs. Before the deploy, list the
    pending ones in each database:

    ```sql
    select id, input, wait_until from payload_jobs
    where task_slug = 'schedulePublish' and completed_at is null;
    ```

    After the deploy, re-create each one in the admin (the document's
    schedule menu); no migration is involved. Leave out those with `has_error`:
    they have already failed or been refused (§ Scheduled publishes).

  - **The adapter guards rely on Payload internals** (`src/access/guards.ts`):
    `payload.db.create` is how `jobs.queue` inserts a job, `payload.db.updateOne`
    is how a login or a logout writes an account, `payload.db.deleteVersions`
    is how a delete starts, and `db.sessions` holds a request's transaction. Run
    `pnpm exec vitest run --root evals adapter-guards` on the new version.
- **Next/React upgrades**: majors are deliberate events; check Payload's
  supported Next range first (Payload pins minimums).
- **Node version policy (#69, #342)**: `engines` is
  `^22.23.5 || >=24.22.3 <25`, Payload's own floor (3.94+) inside the 22/24
  majors, so a current Node never trips the unsupported-engine warning and
  an older patch does.
  `.nvmrc` and CI's `NODE_VERSION` (ci.yml plus the three workflows that copy
  it) pin the same full patch, 24.22.3 since #342. Vercel's project-level
  Node setting (`24.x`, dashboard) only chooses the major and is overridden
  by `engines`; Vercel picks the newest 24.x patch it ships, which no setting
  pins. `vercel.json`'s build command starts with `node --version`, so each
  build log records the patch it ran on. Bump all of these together, and read
  that log line after a floor change.
- **GitHub tech-signal token**: fine-grained PAT (Contents: read) expires on
  the schedule chosen at creation — rotate in Vercel env
  (`GITHUB_TOKEN`). Scan knobs: `GITHUB_TECH_*` in `.env.example`.
- **Corvus GitHub repo sync (weekly, #147)**:
  `.github/workflows/corvus-github-sync.yml` indexes every public
  `brandonperfetti` repo into `corvus_embeddings` under `collection:
'github-repos'` at 12:23 UTC on Sunday, and PRUNES repositories that have
  gone private or been deleted — not pruning is the failure mode on this
  collection, so a run that skips the sweep logs a warning worth reading.
  Secrets: `SUPABASE_DB_URL_PROD` + `OPENAI_API_KEY` (both already exist for
  `corvus-backfill.yml`), plus the OPTIONAL `CORVUS_GITHUB_SYNC_TOKEN` — a
  fine-grained PAT with Public Repositories read, set ONLY if a run reports
  403/404 on public repos; the workflow falls back to its own automatic
  `GITHUB_TOKEN` otherwise. Distinct from the tech-signal PAT above: different
  job, different lifecycle. A third, OPTIONAL secret,
  `CORVUS_GITHUB_PRIVATE_METADATA_TOKEN` (#470), lets the private-summary pass
  read `description` and `topics` for allowlisted private repositories: a
  fine-grained PAT with read-only Metadata on those repositories only, set as
  a GitHub Actions secret (and in a local `.env` for a terminal run). Rotate
  it on its expiry, and add each newly allowlisted repository to its
  repository list; a repository it cannot read falls back to the owner's
  fields and logs `metadata read failed`. Run by hand with
  `pnpm corvus:sync-github` (add `-- --dry-run` to see what a run would index
  without writing). Details in `docs/AI.md`.
- **Supabase/Blob**: staging DB is Supabase project `bp-portfolio`
  (`wgzvcjhaltevthnxnack`, us-east-1, Sans Faux org — co-located with the
  iad1 functions; migrated from Neon 2026-08-10); production gets its own
  project at promotion. App traffic uses the Supavisor TRANSACTION-mode
  pooler string (port 6543); pg_dump/restore uses SESSION mode (5432).
  Free-tier projects pause after ~1 week without traffic — if staging
  500s after a quiet stretch, unpause in the Supabase dashboard (Pro
  removes pausing; revisit at promotion). Supabase's auto-generated REST
  Data API is UNUSED by this stack (Payload speaks Postgres directly).
  Current arrangement (decided 2026-08-12, superseding the 2026-08-11
  keep-it-disabled note): the Data API is enabled but its ONLY exposed
  schema is `api` — a deliberately empty schema created for this purpose
  (see its COMMENT in the DB). This gives PostgREST a valid schema to
  load, which silences the former log noise (`schema
"pg_pgrst_no_exposed_schemas" does not exist` every ~30s + a bogus
  ~54% "database error rate" in Observability), while the `public` tables
  (Drizzle-managed) remain unexposed — and, as of #72, additionally locked
  with default-deny RLS plus revoked `anon`/`authenticated` grants (see the
  new-table RLS convention in `docs/PAYLOAD.md`), so even adding `public` to
  the exposed schemas could no longer leak rows on its own. What must never
  be exposed or created there: `docs/SECURITY.md` § Operational data and
  infrastructure.
  Blob stores, both public-read (#548): `bp-portfolio-media` for production,
  `bp-portfolio-media-staging` for the `staging` custom environment and the
  Preview target (PR previews).
- **Sentry (#73)**: env vars `NEXT_PUBLIC_SENTRY_DSN` / `SENTRY_DSN` /
  `SENTRY_AUTH_TOKEN` / `SENTRY_ORG` / `SENTRY_PROJECT` (+ optional
  `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, `SENTRY_TRACES_SAMPLE_RATE`) live in Vercel's
  per-environment settings; the Sentry Vercel integration populates the
  auth-token/org/project automatically once connected, leaving only
  `NEXT_PUBLIC_SENTRY_DSN` to set by hand per environment. On a deployed
  environment or in CI, no DSN → Sentry is fully inert (no import, no init).
  **Local development is the exception since #194**: there a DSN is ignored
  outright and `NEXT_PUBLIC_SENTRY_SPOTLIGHT` is the gate — armed, the SDK
  inits with _no_ DSN and forwards to a local Spotlight sidecar; unarmed, it
  stays inert as before. So **a DSN belongs in deployed environments only** —
  see “Local errors go to Spotlight” below. `SENTRY_AUTH_TOKEN` rotation:
  `docs/SECURITY.md` § Secret handling.
- **Database backups (nightly, encrypted)**: Supabase free tier has NO
  automated backups, and the DB is the canonical copy of all content —
  `.github/workflows/db-backup.yml` runs a nightly `pg_dump` (session
  pooler, pg17 client) at 09:17 UTC, encrypts with AES-256, and uploads it
  to the **private Cloudflare R2 bucket `bp-portfolio-db-backups`** (#181),
  kept off Supabase so a backup survives losing its source. Where the dump
  may never go, and its encryption: `docs/SECURITY.md` § Operational data and
  infrastructure. Retention is
  the bucket's lifecycle rule `expire-backups-30d` (objects deleted after 30
  days), the one retention mechanism; the workflow never deletes. The upload
  uses the runner's AWS CLI against R2's S3 API with the Actions secrets
  `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY` and
  `R2_BACKUP_ENDPOINT` (a bucket-scoped Object Read & Write token), and reads
  the object's size back before the run counts as a backup.
  TWO targets on one schedule (a `fail-fast: false` matrix, so one
  target's failure never cancels the other's backup): **staging**
  (`SUPABASE_DB_URL` + `BACKUP_PASSPHRASE`, key
  `staging/YYYY-MM-DD/db-staging-YYYY-MM-DDTHHMMSSZ.dump.enc`) and
  **production** (`SUPABASE_DB_URL_PROD` + `BACKUP_PASSPHRASE_PROD`, key
  `prod/YYYY-MM-DD/db-prod-YYYY-MM-DDTHHMMSSZ.dump.enc`). The two passphrases are deliberately
  different values; both are kept in the password manager — losing one
  makes that target's backups unreadable. The nightly connection doubles
  as the free-tier keep-alive for both projects. Restore commands are in
  the workflow header; for a local restore use `pnpm db:local:refresh`
  (see § Local database from backups). Watch for GitHub's
  60-days-of-repo-inactivity cron disable; re-enable from the Actions
  tab if it trips.
- **Media backups (daily, incremental)**: the dumps above keep the rows,
  and rows name media by Blob pathname, so a restored database whose media
  is gone renders broken pages (#328). `.github/workflows/media-backup.yml`
  runs daily at 10:23 UTC, after the dumps: it reads the media table's files
  in the staging and production databases (each row's filename and any size
  variant's; `scripts/media-backup-references.sql`, in a `READ ONLY`
  transaction the SQL asserts itself, since the Supabase pooler drops
  `PGOPTIONS`), copies the new and changed ones from their
  **public** Blob URLs, each database's from its own store (#548:
  production first, so a file both name is copied from production's store,
  or from staging's when production answers 404; an error or any status
  but 200 or 404 from production fails that file, and staging's copy is
  never used in its place. Every store that names a file must serve it, or
  the check fails), into
  the **private R2 bucket `bp-portfolio-media-backups`**, writes a dated
  manifest, then checks that
  every media file is in that manifest with its bytes in R2 (each database
  must name at least one file). It fails closed: a file the store now answers
  404 for fails, even when its earlier R2 copy is kept (`retained`), since a
  media row points at it and a person decides. A last good copy found gone
  stays an error until a new copy is made, including runs where no media row
  names the file (each manifest carries such files in `unreferenced`, with
  their last entry); R2 failing to answer is not recorded as a loss. Scope,
  the owner's decision (#328): **the media table's files only**. Store URLs
  typed into text or JSON columns are not read, and a store object no media
  row names is not backed up.
  **Media storage is flat, and the backup depends on it (#339).** Since
  Payload 3.90 (#334) the Blob adapter stores and serves a file at
  `prefix/_objectKey/filename`, so a filename is the Blob pathname only while
  both are empty. Media keeps them empty: `refuseStorageCoordinateWrite`
  (`src/collections/Media.ts`) refuses any create or update that sets or
  changes either, and no collection prefix or client upload is configured.
  The backup does not derive the longer path; instead the references query
  reports any media row with a non-empty `prefix` or a set `_objectkey`, and
  the job then stops with exit 2 (backup and check both) rather than copy or
  vouch for the wrong object. If that fires, a row was written around the
  guard (SQL, a restore of a non-flat dump); find it with
  `select id from media where prefix <> '' or _objectkey is not null`.
  Adopting a prefix or client uploads means teaching the backup the full
  path first. Random upload suffixes (#452) need nothing here: the adapter
  stores the suffixed name the store chose as the row's filename, so it is
  still the pathname.
  It holds **no Blob credential**: Vercel Blob has no read-only token, and the
  read-write one can overwrite or delete the store. Keys mirror the Blob
  layout: `objects/<pathname>` for the first copy,
  `versions/<pathname>/<etag>` for a changed one, `manifests/YYYY-MM-DD/…`
  for the run record. Every write is create-only (`If-None-Match: *`), so the
  job never overwrites or deletes. Retention: the lifecycle rule
  `expire-manifests-30d` on `manifests/`; a media copy is kept while a
  database names its file and for **90 days** after (**Pruning**, below).
  Secrets `R2_MEDIA_BACKUP_ACCESS_KEY_ID` and
  `R2_MEDIA_BACKUP_SECRET_ACCESS_KEY` (a token scoped to that bucket), plus
  the existing `R2_BACKUP_ENDPOINT`, `SUPABASE_DB_URL` and
  `SUPABASE_DB_URL_PROD`. A failed scheduled run opens or comments on one
  issue labelled `media-backup-failed`. The repository and its Actions logs
  are public, so the job prints counts and opaque ids (the first 12 hex of
  the sha256 of a pathname, or of a manifest's key) only; pathnames, keys and
  error detail are in the manifest, in the private bucket. To restore a file,
  read its key from the newest manifest (`entries`, or `unreferenced` for a
  file whose media row is gone) and copy that object back to its pathname; an
  entry whose `key` is `null` has no verified copy.
  **Pruning (#642).** A copy whose file no database names any more is kept
  for **90 days**, then may be pruned (Brandon, 2026-12-28). Database backups
  live 30 days, so a database that can still be restored finds its media. The
  90 days are counted by the backup itself: each manifest's
  `unreferencedSince` records when a file stopped being named, and the next
  run keeps that time only while the file stays unnamed and the runs are no
  more than seven days apart. A file named again, even for one run, starts
  over, and so does every file after a longer silence or after a manifest
  written before #642. The first prune can therefore find nothing before 90
  days after the first run that carries #642. One case the count cannot see:
  a file named and dropped again entirely between two runs. That needs no
  missed run: a file named after one daily run and dropped before the next is
  in neither manifest, so its earlier time is kept, and a database dump taken
  in between could name a file pruned less than 30 days later.
  Nothing prunes on a schedule. The workflow runs `backup` and `check` only
  and holds no key for it (`scripts/media-backup-workflow.test.ts`). By hand,
  with `R2_MEDIA_BACKUP_BUCKET` and the AWS variables the workflow sets
  (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL` and
  `AWS_DEFAULT_REGION=auto`):
  `node scripts/media-backup.ts prune --out <dir>` reads the newest manifest
  and the bucket's listing, writes `<dir>/prune-plan.json` (pathnames and
  keys, so keep it off any public log) and prints counts and the plan's id.
  It deletes nothing and writes nothing to the bucket. A plan names only the
  copies of an `unreferenced` entry whose 90 days have run: its recorded
  copy and, for a file that changed while backed up, every other stored copy
  of it (below). It never names a copy a current entry points at, a
  manifest, a prune record, or a stored object no entry names that is no
  such file's other copy. It refuses to plan at all when the newest manifest is not
  one this version reads, when it is older than 36 hours (run the backup
  first), when the listing lacks a copy a current entry names, or when it
  would remove more than 20% of the stored objects. For the last, plan again
  with `--max-share` raised to see the list, and pass the same `--max-share`
  to the apply.
  **Apply only when no `media-backup` run is queued or in progress**, and not
  around its 10:23 UTC schedule. A run in flight that names a file again
  records the very copy the plan is about to delete, and the apply cannot
  see a run that has not yet written its manifest.
  **Restore no database and change no media reference between writing the
  `--refs` files and the end of the apply.** The apply reads the references
  once, before it plans. A production or staging restore started after that
  read can name a planned file again, and the apply would still delete its
  copies. The case above, a file named and dropped between two runs, is
  the one a 30-day dump can name.
  To delete, write each database's references afresh, as the workflow
  does (production and staging, `scripts/media-backup-references.sql`), and
  run it again with `--apply --expect <the id the plan printed>`, a
  `--refs <file>` for each, and the prune's own key pair in
  `MEDIA_PRUNE_R2_ACCESS_KEY_ID` and `MEDIA_PRUNE_R2_SECRET_ACCESS_KEY`, in
  that process's environment only,
  never `.env.local` or an Actions secret. The pair in the AWS variables
  must be able to write as well as read: it writes the two records. It must
  be in `AWS_ACCESS_KEY_ID` itself, not in a profile, so the two pairs can be
  told apart. Without the prune pair, without `AWS_ACCESS_KEY_ID`, or with a
  prune pair that is the one already there, `--apply` stops before it reads
  anything; so does an apply with no `--refs`. It then plans afresh and
  stops unless the id is unchanged: a backup run that wrote a manifest, or a
  copy gone since the plan, changes it. It stops if the references name any
  planned file again, which the manifest cannot show when the backup run
  since has failed. It reads the newest manifest once more and stops if a
  backup has written one in the meantime. It writes the plan, from a file
  of its own in `<dir>`, to
  `prunes/YYYY-MM-DD/media-prune-<time>.json` in the bucket (create-only;
  the one lifecycle rule names `manifests/`), deletes a file's copies only
  if R2 still holds each at the size the plan recorded (all of them are left
  when one differs), stops at the first failure, and
  writes each key's outcome to `<dir>/media-prune-<time>-result.json` and
  beside the plan in the bucket. Exit 0 means every planned copy went and the
  result is recorded; 1 means some copy was left or the result was not
  recorded, so read the result file; 2 means it stopped before deleting
  anything. A plan record in the bucket with no `-result` record beside it
  means the run ended during the deletes: plan again to see what is left.
  **A pruned copy is gone: nothing restores it.** The next backup leaves an
  entry out of the manifest once it is past its 90 days and R2 holds neither
  its recorded copy nor the file's first copy (`objects/…`), and reports the
  number as "past retention with no copy left"; it does not check why the
  copy went.
  **Not issued:** no key pair is set aside for pruning, so nothing has been
  deleted and nothing will be until one is [#642, the owner's call]. The
  refusal of the AWS pair guards against a slip and is not a permission: the
  backup's token is described as Object Read & Write, and whether that lets
  it delete has not been measured (Cloudflare's token page names read, write
  and list for it, and does not say). Treat it as able to. When a pair is
  issued, scope its token to this one bucket and revoke it after the run.
  **A changed file's copies go together, or not at all [#657].** A changed
  file's new bytes go to `versions/…` and the manifest then names only
  those; the earlier bytes stay at `objects/…`, named by no entry and with no
  recorded time. Pruning the recorded copy alone would leave the older bytes
  as the file's only backup, and a media row naming the file again would be
  handed them. So once the file has been unnamed for 90 days the plan names
  every stored copy of it, each with its key and its size: the recorded
  copy's from the manifest, the others' from the listing, so a copy
  rewritten since the plan changes its id. The other copies are deleted
  first and the recorded one last, and an apply that stops part way leaves
  the copy the manifest still names. A copy that another entry names, or
  that the listing gives no size for, keeps the whole file (the plan counts
  it under `other-copies`). Any other stored object no entry names is
  counted and left.
  **Seeding the staging store (#548).** After a production dump is restored
  into staging, or whenever the backup reports a staging file its store does
  not serve, copy staging's files into `bp-portfolio-media-staging` from the
  backup: write staging's references (`psql "$SUPABASE_DB_URL" -q -At -f
scripts/media-backup-references.sql > refs-staging.jsonl`), run the backup
  once if a file is new since the last run, then `node
scripts/media-backup.ts seed --refs refs-staging.jsonl --origin
https://6h0szc1qzcsstrxa.public.blob.vercel-storage.com --out <dir>
--dry-run`, and again without `--dry-run`. It needs R2 read credentials
  in the AWS variables and `R2_MEDIA_BACKUP_BUCKET`, plus
  `MEDIA_SEED_BLOB_READ_WRITE_TOKEN`, the staging store's token: the
  Preview target's `STAGING_MEDIA_BLOB_READ_WRITE_TOKEN` in Vercel, put
  into that process's environment only, never `.env.local`. It is
  create-only: a file already there is left alone, nothing is deleted, and
  bytes that disagree with the manifest are refused. First run 2026-12-08:
  177 files, 177 in place [#548].
  **Order when pointing an environment at a store:** seed the store first,
  then switch that environment's `BLOB_READ_WRITE_TOKEN` and redeploy, then
  run the backup; switched first, its images 404 until the seed lands.
  **Undo the separation:** set the `staging` environment's and the Preview
  target's `BLOB_READ_WRITE_TOKEN` back to `bp-portfolio-media`'s read-write
  token (Vercel → Storage → bp-portfolio-media), redeploy staging, set the
  workflow's `MEDIA_BLOB_ORIGIN_STAGING` back to production's origin, drop
  the distinct-stores assertion (`expect(production).not.toBe(staging)`) in
  `scripts/media-backup-workflow.test.ts`, and correct the staging origin
  named in `docs/WORKFLOW.md` § Local database and above.
  Before switching the token, copy into `bp-portfolio-media` every file
  staging names that it lacks: the seed above, with that store's token and
  origin, against staging's current references (create-only, so production's
  files are never touched). Staging's own uploads since 2026-12-08 are only in
  the staging store. And any file production replaced or deleted since is
  gone from `bp-portfolio-media`, though staging may still name it. Copying
  one back puts a file production deleted on that store's public URL again;
  staging already serves it publicly, but check the list first if any such
  delete was meant to unpublish it.
- **Served-prefix audit (weekly, #206)**:
  `.github/workflows/audit-served-prefix.yml` runs
  `scripts/audit-served-prefix.sql` against production every Monday 06:41 UTC
  (`SUPABASE_DB_URL_PROD`, step-scoped) and **fails** on a published document
  under an unpublished ancestor — exit 1 for a violation, exit 2 for an audit
  that never completed, 0 for clean. The fix is editorial; see `docs/PAYLOAD.md`
  § "Where the audit runs, and what to do when it fires".
- **Scheduled publishes (every 15 minutes, #510)**:
  `.github/workflows/scheduled-publishes.yml` posts to
  `/api/scheduled-publishes` on production, which runs the schedules that are
  due (`src/lib/jobs/scheduledPublishes.ts`). It is a GitHub workflow and not a
  Vercel cron because a cron's frequency depends on the Vercel plan (once a day
  on Hobby) and one the plan does not allow fails the deployment; this works on
  any plan and is stopped without a deploy. Cost of that choice: runs start
  late (measured 2026-11-29 on the six scheduled workflows here, 184 runs since
  2026-03-14: median 3 to 28 minutes by workflow, the latest 233) or are dropped
  now and then, and the
  60-days-of-inactivity disable applies. Setup, red runs and
  stopping: § Scheduled publishes.
- **Email deliverability (Resend domain auth)**: brandonperfetti.com is
  verified in Resend (us-east-1 — co-located with the iad1 functions,
  same logic as Upstash) via DNS records at Hover: an MX + SPF TXT on the
  `send` return-path subdomain and a DKIM TXT (`resend._domainkey`).
  Exact values live in Resend → Domains. Lesson carried over from the
  SendGrid era (fixed 2026-08-10 after a DNS migration silently dropped
  the auth CNAMEs and every email junked): any future DNS/registrar move
  must carry these records, then re-verify in the Resend dashboard —
  and never trust a dashboard's cached "verified" badge over `dig`.
- **Upstash Redis (rate limiting)**: `bp-portfolio-limiter` in AWS
  us-east-1 — deliberately co-located with the Vercel functions (iad1,
  measured via x-vercel-id) and the Supabase DB, NOT near the maintainer.
  Eviction stays OFF (eviction would silently reset limit counters);
  no read regions (eventually-consistent reads are wrong for limits).
  Holds transient counters only. Env: `UPSTASH_REDIS_REST_URL/TOKEN`,
  Preview + staging scoped; production values at promotion.
- **Storybook**: keep stories in sync with component changes (CI builds
  storybook, so breakage fails fast).
- **TypeScript 7**: blocked (attempted 2026-08 on Next 16.3). The 10x
  native `tsc` works (`pnpm add -D typescript@^7`; tsconfig is already
  `baseUrl`-free for it), but typescript-eslint's latest stable (8.66,
  peer `typescript <6.1`) hard-errors "does not support TS 7.0" and
  `next build` requires TS7 to be the workspace `typescript` dep — no
  clean dual-version path. Revisit when typescript-eslint ships TS7
  support, then it's a one-line bump.

## Local errors go to Spotlight, never to the shared project (#194)

Before wave 8, DSN presence was the only send gate, so a `pnpm dev` server
posted laptop errors into the same `bp-portfolio` project as production —
and roughly 110 envelopes per `pnpm test:e2e` run, mostly session/pageload
traffic rather than error capture. Local capture is still intentional;
[Spotlight](https://spotlightjs.com) is simply the sink now.

**The rule**, implemented once in `getSentryInitDecision`
(`src/lib/observability/sentryConfig.ts`) and obeyed by all three runtime
entrypoints: in a local run (`NODE_ENV=development` **and** no deployment
signal) any configured DSN is **ignored** — the SDK either initialises with
no DSN and forwards to the Spotlight sidecar, or does not initialise at all.
Deployed environments are untouched: DSN present → init with it, Spotlight
never on. A stray `SENTRY_SPOTLIGHT` in a Vercel environment cannot arm
anything.

**Setting it up (one-time).**

1. Remove `NEXT_PUBLIC_SENTRY_DSN` and `SENTRY_DSN` from `.env.local`. If you
   leave one in, every runtime prints a startup line naming the variable and
   ignores it.
2. Set `NEXT_PUBLIC_SENTRY_SPOTLIGHT=1` in your own `.env.local`. It ships
   **empty** in `.env.example` on purpose: this is opt-in, so a contributor
   who has never installed Spotlight gets the pre-#194 behaviour — local dev
   initialises no Sentry SDK at all — and the "leave every var empty and zero
   Sentry code paths run" promise at the top of that block stays true.
3. Run the sidecar. Either the Spotlight desktop app (v4.11.x), or
   `pnpm exec spotlight` from the repo — `@spotlightjs/spotlight` is a
   devDependency. It listens on `http://localhost:8969`; the overlay/app
   reads `http://localhost:8969/stream`.
4. `pnpm dev`. Server, edge-free client and Node errors, plus
   `console.warn`/`console.error` logs and sampled traces, appear in
   Spotlight within a second or so.

**What you see where.** Browser and Node errors, logs and traces land in
Spotlight. Errors thrown in `src/proxy.ts` (the Edge runtime) do **not** —
`@sentry/vercel-edge` ships no Spotlight transport; they still print in the
terminal and are captured normally on every deploy. Nothing local reaches
sentry.io, so there is no cloud retention for local errors; if that ever
bites, the recorded fallback is a second Sentry project with its own dev DSN
(#194 option 2).

**With no sidecar running**, the integrations retry three envelopes, give up,
and log only through Sentry's debug logger — which `debug: false` leaves
disabled. So a missing sidecar is silent, not noisy.

**Agent access (MCP).** Spotlight ships an MCP server, so an agent session can
read local errors directly. Register it in the Claude desktop app's MCP config:

```json
{
  "mcpServers": {
    "spotlight": {
      "command": "npx",
      "args": ["-y", "--prefer-online", "@spotlightjs/spotlight@^4.11.8", "mcp"]
    }
  }
}
```

The range is the one `package.json` pins for the sidecar (`^4.11.8`), so the
MCP server floats within the same 4.x major as the sidecar and never past it —
`@latest` would let a future major change the tool surface without a
repository change.

It exposes `search_errors`, `search_logs`, `search_traces` and `get_traces`.

**Knock-on:** with no local DSN, `next.config.mjs` never applies
`withSentryConfig`, so the `tunnelRoute: '/monitoring'` rewrite leaves the dev
path entirely — which is what removed the four `MaxListenersExceededWarning`
lines per navigation (#173, #215). No change was needed in `next.config.mjs`:
its `sentryDsnConfigured` gate reads the DSN vars directly and is already
correct for a DSN-less local run.

## Local database from backups (#85)

Local dev against an empty schema hides most content bugs. `pnpm db:local:refresh`
restores the newest nightly encrypted backup into a local Docker Postgres, so
`/articles`, the block-built pages, and the admin all run on real data.

**One-time setup**

1. Docker Desktop running, then `docker compose up -d --wait db`.
   `docker-compose.yml` (repo root) runs `pgvector/pgvector:pg16` — deliberately
   the same image as the CI e2e job's Postgres service — on 5432, database
   `bp_portfolio_dev`, user/password `postgres`/`postgres`, data in the named
   volume `bp_portfolio_pgdata`.
2. The AWS CLI on PATH (`brew install awscli`) — the backups live in the
   private R2 bucket, which speaks the S3 API.
3. Postgres client tools **>= 17** on PATH (`brew install postgresql@17`). The
   backup workflow dumps with a pg17 client, and an older `pg_restore` cannot
   read the dump. The server being 16 while the client is 17 is fine and
   intended; the script refuses to run with an older client.
4. Put the passphrase in `.env.local` (git-ignored; `docs/SECURITY.md`
   § Secret handling):
   `BACKUP_PASSPHRASE_PROD` for production backups (the default source) or
   `BACKUP_PASSPHRASE` for staging, plus the R2 read credentials
   `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY` and
   `R2_BACKUP_ENDPOINT` (a token that can read `bp-portfolio-db-backups`).
   Values live in the password manager (names only in the repo:
   `docs/SECURITY.md` § Secret handling). The script hands the R2 values to
   `aws` through its own environment, with your `~/.aws` config and profile
   shut out.
5. Point the app at the container:
   `DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/bp_portfolio_dev`
   in `.env.local`. Swap back to the remote by editing that one string. Never
   set a container URL in any Vercel scope.

**Refreshing**

```bash
pnpm db:local:refresh                       # newest PRODUCTION backup (default)
pnpm db:local:refresh --source staging      # staging instead
pnpm db:local:refresh --dry-run             # every preflight, print the plan, touch nothing
pnpm db:local:refresh --port 5433           # alternate port (see below)
```

Pass the flags directly, with no `--` separator. pnpm forwards a `--` to the
script verbatim (npm strips it), so the separator is not needed here; the
script tolerates it either way.

The script (`scripts/dev-db-restore.sh`) lists the target's prefix in the R2
bucket (`prod/` or `staging/`), takes the greatest key in the workflow's layout
— the newest backup, since keys start with the UTC date and time — downloads
it, decrypts it with the
workflow header's exact `openssl` invocation, drops and recreates
`bp_portfolio_dev`, restores with `--clean --if-exists --no-owner
--no-privileges`, and prints `pages` / `posts` / `payload_migrations` row
counts. Then: `pnpm migrate` (expect nothing to run) and `pnpm dev`.

**Things worth knowing**

- **`pg_restore` exiting non-zero is normal here.** The 2026-08-30 production
  restore reported **4 ignored errors** and was completely correct. What
  actually shows up, in order of likelihood:
  - `SET transaction_timeout` — a server setting on the Postgres 17 the dump
    came from that the Postgres 16 container does not know.
  - The `supabase_vault` extension and the `vault.secrets` COPY that follows
    it — Supabase-image-only, with no counterpart in the pgvector image.
  - Supabase roles (`anon`, `authenticated`, `supabase_admin`) that do not
    exist locally, for any statement that names one.

  The row counts printed afterwards are the real check — the script fails
  loudly if a core table is missing or empty.

- **The plaintext dump never lands in the repo.** It is written to a private
  temp directory outside the working tree and removed on every exit path,
  including Ctrl-C. This deviates from the original plan's `.tmp-backup/`
  location on purpose: the repo is public and the dump contains drafts, gated
  content, contact emails, and the users table.
- **Port conflicts.** If a system Postgres already owns 5432, change the
  published port in `docker-compose.yml` to `127.0.0.1:5433:5432` (keep the
  loopback prefix — `docs/SECURITY.md` § Operational data and
  infrastructure), pass
  `--port 5433`, and update `DATABASE_URI`. Do not assume the remap took — a system cluster
  listening on 5433 has silently shadowed the container before. Confirm with
  `docker compose ps` and `psql -h 127.0.0.1 -p <port> -U postgres -l`.
- **Backups expire after 30 days** (the bucket's lifecycle rule). Each target
  uploads its own object, so one target's failed run never hides the other
  target's backup. If the restore finds no backup for a target, check the
  Actions tab and dispatch `db-backup.yml` by hand. `--dry-run` lists the
  bucket, so it also proves the R2 credentials work and names the object a
  real run would restore.
- **Restored data is real** — its handling rules are in `docs/SECURITY.md`
  § Operational data and infrastructure.
- Preflight failures, the newest-key choice and the R2 credential handling
  are pinned by `scripts/dev-db-restore.test.ts` (stubbed PATH, no network, no
  Docker); the real download/decrypt/restore is not covered by any test and is
  verified by running the command above.

## Account-role columns (#489)

Every CMS account has the whole CMS; there are no roles. An earlier change added
them, and its columns are still in the database: `users.role`,
`posts.ever_published`, `_posts_v.version_ever_published` and
`media.uploaded_by`. No code reads them. They stay because a migration runs
before the new code serves, and the code that still serves then may read them.

`20261130_*_issue_489_retire_roles` makes them safe to leave:

- **It refuses to run while an account is not an owner**, because the new code
  would give that account, and its keys, the whole CMS. Nothing is changed or
  deleted. It also stops, unchanged, after waiting ten seconds for its lock.
  Run it again when it has nothing to refuse (below).
- From then on the database refuses any account that is not an owner, and a new
  account is stored as one. So neither a deployment from before this change nor
  one from before the roles can leave a limited account for the new code. On
  a deployment that has the roles, making an account now fails unless Owner is
  chosen.

**When it refuses**, decide about each account it counts, with Brandon. Never
promote one: its sessions, keys and password were handed out while it was
limited, and a request already running can put them back. Delete it, and if its
person should have the CMS, an owner makes a new account after the migration.

On a deployment that has the roles, an owner deletes its keys and then the
account in `/admin`. On one from before them nobody can: run this reviewed SQL on
the one id, in one session (session-mode string). `commit;` only if it returns
exactly that account. No row: `rollback;`, and look again. An error: `rollback;`.
If it names `payload_mcp_api_keys`, a key was made meanwhile: run it again.
Otherwise stop.

```sql
begin;
delete from payload_mcp_api_keys where user_id = (
  select id from users where id = <id> and role is distinct from 'owner');
delete from users where id = <id> and role is distinct from 'owner'
  returning id, email;
```

Either way, list the accounts again (`select id, email, role from users`): a
request already running can bring the account back or add another. Before the
migration neither is an owner. Repeat until every request from before the
deletion has ended and none is left. Keep that list of ids, then run the
migration.

**List them once more after it.** An account whose id is not on the kept list,
and that nobody meant to make, is now an owner. Decide with Brandon, and delete
it by its id alone, with the same rules for `commit;` and `rollback;`. Its email
never goes into SQL: whoever made the account chose it.

```sql
begin;
delete from payload_mcp_api_keys where user_id = <id>;
delete from users where id = <id> returning id, email;
```

Then list them again. Until every request from before that deletion has ended, a
build from before the roles can bring the account back, as an owner, or add
another. Repeat until the list stays as it should be.

**Rolling back** the code needs nothing in the database. A build that still has
the roles sees every account as an owner, and cannot make an agent account.
**Never run `migrate:down` while a build without the roles can be reached**,
Previews included: the database then takes limited accounts again, and that
build gives them the whole CMS.

**Dropping the columns** is a later, separate migration. `migrate:create` does
not know them, so it is written by hand. Do it only when no deployment that can
still be served or promoted, Previews included, reads them.

## Scheduled publishes (#510)

**List what is stored**, on any database (session-mode string, read-only):

```sql
begin transaction read only;
select j.id, j.wait_until, j.input->>'type' as type,
       j.input#>>'{doc,relationTo}' as collection, j.input#>>'{doc,value}' as doc,
       coalesce(p.title, g.title) as title, j.input->'user' as scheduled_by,
       case when j.has_error then 'not carried out: ' || coalesce(j.error->>'message', 'failed')
            when j.processing and j.updated_at < now() - interval '30 minutes' then 'interrupted: will be refused'
            when j.processing then 'running'
            when j.wait_until is null then 'no date: never runs'
            when j.wait_until < now() - interval '6 hours' then 'overdue: will be refused'
            when j.processing is null then 'not claimable: will be refused when overdue'
            when jsonb_typeof(j.input->'user') is distinct from 'object'
              or coalesce(j.input#>>'{doc,relationTo}', '') not in ('posts', 'pages')
              or jsonb_typeof(j.input#>'{doc,value}') not in ('string', 'number')
              or coalesce(j.input#>>'{doc,value}', '') !~ '^[1-9][0-9]*$'
              or coalesce(j.input->>'type', case when j.input ? 'type' then '' else 'publish' end)
                 not in ('publish', 'unpublish')
              or j.input->>'global' is not null then 'invalid: will be refused when due'
            when j.wait_until <= now() then 'due: WILL RUN'
            else 'pending' end as state
  from payload_jobs j
  left join posts p on j.input#>>'{doc,relationTo}' = 'posts'
                   and p.id::text = j.input#>>'{doc,value}'
  left join pages g on j.input#>>'{doc,relationTo}' = 'pages'
                   and g.id::text = j.input#>>'{doc,value}'
 where j.task_slug = 'schedulePublish' and j.completed_at is null
 order by j.wait_until;
rollback;
```

It shows the stored title. What a schedule publishes is the document's latest
draft: open it in `/admin` to read that.

**Deleting one**, when the schedule menu does not show it (the menu shows only
those still in the future):

```sql
delete from payload_jobs
 where id = … and task_slug = 'schedulePublish' and processing is not true;
```

**Turning it on.** Every step is the owner's, in this order:

1. List what is stored on staging and on production, and read it. Nothing has
   run there before, so old schedules are expected. Those more than six hours
   late are refused on the first run, not fired. One that is **due** will run:
   delete it first if it should not. One that is **pending** will run at its
   time: cancel it in the document's schedule menu in `/admin`.
2. Make a secret of letters and digits (`openssl rand -hex 32`), set it as
   `SCHEDULE_RUNNER_SECRET` in Vercel for **Production only**, and redeploy.
3. Check that a red run will reach you (GitHub → Settings → Notifications →
   Actions, email on): a schedule that failed is reported once. Then set the same
   value as the Actions secret `SCHEDULE_RUNNER_SECRET`. From then on the
   workflow calls production; before that it does nothing.
4. Run it by hand (Actions → scheduled-publishes → Run workflow, on `master`)
   and read its counts. If step 1 found overdue schedules, the first run after
   step 3 is red once and counts them. That may be an automatic one before
   yours, so look at that run when yours does not show them.

**When a run is red**, list what is stored. `failed`, `missed`, `interrupted`
and `invalid` count schedules that were not carried out. They are never retried.
Each says why in `error`; a failure's detail is in the server log.

- Check the document, and schedule it again in `/admin` if it should still
  happen. Then delete the old row.
- `interrupted`, a 5xx or no answer means a run died half way, so the document
  may already have changed while its cached page has not. Compare the two; if
  they differ, purge (`/api/revalidate`). If no row is left, the server log
  names the document (`[schedules] running a schedule`).
- A 500 with `could not be claimed` in the server log ran nothing. Every call
  stops at that job, the earliest due, until it is six hours late: delete its
  row and schedule it again.
- "The site answered 401" means the two values differ, or the deployment
  predates the secret.
- "Another run is under way" clears by itself within minutes. If it repeats,
  something else holds the queue's lock: look for the connection in Supabase.

**Stopping it:** disable the workflow in the Actions tab. That takes effect at
once and loses nothing; a schedule that is then more than six hours late is
refused when it is enabled again. Removing the Actions secret does the same.
Neither ends a run that is already going: cancel it in the Actions tab, or wait
for it, at most ten minutes. A request the site has taken still finishes. Both
stop the caller only. **To close the route as well**, remove the variable in
Vercel and redeploy.

**Rotating:** set the new value in Vercel, redeploy, then in Actions. Runs in
between are red with a 401 and run nothing. After a leak, do not roll back to a
deployment from before the rotation: it was built with the old value.

**Rolling back** the code needs nothing in the database: there is no migration,
and the jobs wait. Disable the workflow and let its last run end first, or each
run is red with a 404.

## bpOS deploy (#569)

A published change to a project, post, certification, the Identity global or
Site Settings, or any save or delete of a work-history, tech-stack, uses or
tags entry, queues one `deployBpos` job, unless one is already waiting. A job
is written in the save's own transaction, so no run sees it before that save
commits and a rolled-back save leaves none. Each save extends the job's
deadline to at least one minute after its transaction starts. A slow save can
use up that minute before commit. Nearby edits can share a build. The
scheduled-publishes run calls bpOS's Vercel deploy hook with it
once no schedule is due, and reports the call under `deploys` in its answer.
What counts as a change is in `docs/FEATURES.md` § bpOS snapshot.

A failure to queue never fails the save; it is logged as `[bpos] could not
queue the deploy after …`. Inside a save's transaction the write is one
statement whose failure, a statement timeout or cancel included, undoes its
own work only, never a sibling row's write. In a bulk edit or delete, each row's queue write takes its turn on
the shared transaction, so one failure costs only that row's write and the
next row queues the job. If every row's write fails,
the rows are still saved and no job is queued: the next change that queues
one deploys them too (#650, measured on scratch Postgres).

**Turning it on**, the owner's, once bpOS has a production project and the
scheduled publishes run:

1. Create the deploy hook in bpOS's Vercel project (Settings → Git → Deploy
   Hooks, on its production branch).
2. Set it as `BPOS_DEPLOY_HOOK_URL` in this project's Vercel settings, for
   **Production only**, and redeploy. Optional: while it is unset, saves
   queue nothing and the run sends nothing.

**What is stored:**

```sql
select id, created_at, total_tried, has_error, processing, error->>'message' as error
  from payload_jobs where task_slug = 'deployBpos' and completed_at is null;
```

A finished call deletes its job. A failed one gets up to three retry attempts.
If they all fail, the job is kept with `has_error` true and the reason in
`error`. The reason is the HTTP status or that the hook did not answer. Sentry
redacts the hook's path from spans and breadcrumbs. The next change that queues
one queues a new job. The runner also recovers claims older than thirty minutes.
Retries and claim recovery run once no schedule remains due. The workflow
reports schedule results independently of deploy failures.

**Stopping it:** remove the variable in Vercel and redeploy. Saves stop
queueing, and a job still waiting ends without a call.

**Rotating:** create a new hook in bpOS, set it here, redeploy, then delete the
old hook in bpOS.

**Rolling back** the code: the migration
`20261210_033525_issue_569_bpos_deploy_task` adds the `deployBpos` value to
both job enums. Its down deletes the `deployBpos` jobs and log rows, then
recreates both enums without the value; proven on scratch Postgres, with such
rows present.

## Watchpoints

- **List-surface cache staleness (open, measured 2026-08-10)**: on Vercel,
  `revalidateTag('posts', 'max')` and page-scope `revalidatePath('/articles')`
  / `revalidatePath('/api/search')` from the Posts hooks fire (runtime logs
  confirm) but measurably do **not** refresh the `unstable_cache`-backed list
  surfaces — `/articles` (via `getPublishedPosts`) and `/api/search` served
  identical stale payloads minutes after a publish and a delete, and search
  staleness even survived a fresh deploy (Vercel Data Cache persists across
  deployments). Empirical matrix: **detail pages** (`getPostBySlug`,
  uncached) are fresh instantly; **`/articles`** converges within its
  `x-nextjs-stale-time` of 300s; **`/api/search`** converges within its TTL
  (now 300s — lowered from 1800 in `src/lib/cms/cache.ts` as the bounded
  mitigation). The only purge rigorously proven live at runtime is
  `revalidatePath('/', 'layout')` (globals hooks — Identity/CV flip).
  Security impact: none — stale search entries carry teaser/excerpt text
  only (gated bodies never enter the index, review finding B1). Full
  diagnosis deferred to a dedicated session with fresh context; candidate
  suspects are the two-arg `revalidateTag(tag, 'max')` soft/SWR semantics
  vs. `unstable_cache` and TTL'd Data Cache entries outliving purges. The
  planned `cacheComponents` migration (post-merge branch) retires this
  caching model entirely and supersedes this watchpoint.
- **Live Preview pane blank on iOS Safari (open, observed 2026-08-10)**:
  the admin Live Preview iframe renders white on iPhone Safari while the
  SAME deployment's pane works in desktop Chrome, and the external
  Preview button (new tab) renders drafts correctly on the phone. Server
  side is proven healthy: `/next/preview` 307s (secret + auth pass) and
  the runtime logs show the iframe's follow-up request never arrives —
  the failure is client-side redirect/iframe handling in iOS Safari.
  Not the DB (draft version-table queries verified on Supabase), not
  frame headers (none shipped). Editorial impact low: desktop pane +
  mobile external preview both work. To diagnose properly: enable
  iPhone Safari Web Inspector and watch the pane's network from desktop
  Safari's Develop menu. May be mooted by the cacheComponents branch's
  preview rework.
- Stale generated artifacts are the classic admin breakage (empty SEO tab /
  dead editor) — CI gates both, but check first when admin misbehaves.
- Lexical error #17 on articles ⇒ an editor feature for a migrated node type
  was removed (docs/PAYLOAD.md).
- Husky pre-push failing on `.next` types ⇒ remove `.next`, retry.
- pnpm "ignored builds" errors ⇒ `allowBuilds` in `pnpm-workspace.yaml`.

## Promotion checklist (v4 → production, when signed off)

1. Merge `rebuild/v4` per branch plan; retarget staging env to `develop`.
2. Create production Supabase project (Sans Faux org, us-east-1; decide
   free vs Pro — free pauses after ~1 week idle) + Blob token; set all
   `.env.example` production
   vars in Vercel (Payload, Clerk, AI, Upstash, Resend, GitHub signals).
   Generate FRESH production values (`openssl rand -hex 32`) for
   `CMS_REVALIDATE_SECRET` — never reuse the staging values, and remember
   it is scoped per-environment (a var unscoped from an environment
   silently 401s/403s its route — the staging preview incident of
   2026-08-10). `PREVIEW_SECRET` was the second such value until #275
   removed it. **Post-deploy, per environment (#275):** once that
   environment's live deployment includes the #275 fix, delete
   `PREVIEW_SECRET` there. Not before: a deployment built earlier still
   needs it for live preview. Deleting retires the value rather than
   rotating it, because nothing reads it any more. A Vercel deployment
   keeps the variables it was built with, so an older deployment still
   accepts the old value at its own URL until it is deleted. Brandon
   decided both on 2026-11-14 (#275): retire rather than rotate, and
   leave the pre-fix deployments as they are. That route also required a
   Payload login.
3. Delete legacy v3 vars: all `NOTION_*`, Cloudinary vars, `CRON_SECRET`,
   Notion webhook secrets — only at promotion, not before.
4. Run migration against production DB; verify `/articles/[slug]` URLs and
   redirects; publish pass in admin.
5. Point brandonperfetti.com at the v4 production deployment; keep the v3
   rollback path documented until stable.
