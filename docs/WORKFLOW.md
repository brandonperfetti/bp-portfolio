# Workflow

## Package management

- **pnpm only** — enforced by `preinstall: npx only-allow pnpm` and the
  `packageManager` pin (Corepack). Vercel needs
  `ENABLE_EXPERIMENTAL_COREPACK=1`.
- pnpm settings live in `pnpm-workspace.yaml` (overrides + `allowBuilds`
  with real boolean values). Native-build approvals go there, not
  package.json. pnpm 12 fails a command on a key there it does not
  recognize, so a misspelled setting errors instead of sitting inert.
- A release-age gate is in force (#222): pnpm will not resolve a version
  published less than a day ago — `docs/DEPENDENCIES.md` § Release-age gate.
- Dependency majors are pinned. All `payload` + `@payloadcms/*` packages move
  in lockstep — never upgrade one alone.

## Branching & releases

- GitFlow since the v4 cutover: `master` → production
  ([brandonperfetti.com](https://brandonperfetti.com)); `develop` →
  integration and staging at
  [staging.brandonperfetti.com](https://staging.brandonperfetti.com).
- One branch per wave off `develop`, small conventional commits
  (`feat(scope): …`, `fix(scope): …`) with `Refs #n`, one PR into `develop`
  (CodeRabbit + full CI), staging QA, then a develop→master release PR
  worked to review-clean before merge.
- Migrations run only in the staging deploy from `develop` and the production
  deploy (#588). A PR preview shares staging's database but never migrates
  it, so a schema-changing PR's preview, or its build, can fail on the
  changed collection until it merges; CI's `Build · E2E` job proves its migrations on a throwaway
  database (`docs/PAYLOAD.md` § Migrations).

## Releases

A release is the `develop` → `master` PR. Vercel deploys production when
Brandon merges it; there is no release branch and no version bump
(`package.json` stays at `4.0.0`). The release lane (the session that opens
the release PR) does steps 1 to 3. Step 4 is Brandon's alone. Step 5 and the
GitHub Release that follows it are the release lane's under the standing grant
in `AGENTS.md` § Release authority, following `docs/RELEASE_RUNBOOK.md`;
outside that grant they are Brandon's, or an agent's on his explicit word
naming that tag, and naming its Release too if the agent is to publish it.

1. **Open the release PR** from `develop` into `master`, in the shape of the
   last one: what it carries, what the merge deploys and triggers, the Door
   and Class with their evidence, and an "After the merge" list.
2. **Write the release's `CHANGELOG.md` section, at the cut, from the PRs the
   release carries.** Feature PRs add nothing to the changelog, and the PR
   template has no changelog check (Brandon, 2026-11-18, #369). The section
   goes on top, under a `## vYYYY.MM.DD` heading, and links the release PR
   and the tag. It says what a visitor, the CMS admin, an MCP client and a
   developer will notice, and what the release knowingly leaves, in the
   constituent PRs' own words where those are already plain. Push it to
   `develop`, which is the release PR's head, so it is reviewed on that PR
   with the rest of the release.
3. **The version is the date Brandon merges, in Pacific time:**
   `vYYYY.MM.DD`; a later release on the same day adds `.1`, then `.2`. The
   section is written with the expected date. If the merge slips past
   midnight Pacific, the heading and the tag link are corrected by one more
   commit to `develop` before the merge.
4. **Brandon merges** the release PR, by hand.
5. **The release is tagged on its merge commit on `master`**, after the
   merge, with an annotated tag named for the version:

   ```sh
   git tag -a vYYYY.MM.DD <merge commit on master> -F <message file>
   ```

   The push is one named tag ref and nothing else; its command is in
   `docs/RELEASE_RUNBOOK.md` § Push only that tag.

   The message is one line in Brandon's voice: the word `Release`, the
   date as `YYYY-MM-DD`, an em dash, then what it ships. The first tag,
   `v2026.11.17`, is the model. A tag an agent creates adds a blank line and
   its one `Agent:` line; the tagger is Brandon's identity either way. **An
   agent creates a release tag only under the standing grant, for a release
   PR Brandon merged himself, or on his explicit word for that tag**: a word
   given for one release's tag does not cover the next. Push only that tag.
   Publish its GitHub Release from the changelog section only under the
   standing grant or on his explicit word that names that Release. Read the
   tag, Release and Production deployment back (`docs/RELEASE_RUNBOOK.md`). A tag is never moved or deleted once pushed;
   a wrong one is reported to Brandon.

The changelog starts at `v2026.11.17` (release #357), the first tag. Earlier
releases are recorded in their release PR bodies only.

## Local hooks

- Husky pre-commit: lint-staged (prettier + eslint on staged files).
- Pre-push: format check + lint + typecheck + unit tests. `pnpm lint` is
  `eslint . --max-warnings=0`, so a single ESLint or tsdoc warning fails the
  push and CI alike — one gate, defined in one place (`package.json`). Stale
  `.next` types can false-fail the push — remove `.next` and retry before
  suspecting real breakage. Two kinds of push skip the gate: one that only
  deletes refs (`git push --delete origin <branch>`), which sends no code
  (#308), and one that only pushes tags (one named tag ref, as in
  `docs/RELEASE_RUNBOOK.md`), which moves no branch (#369). A branch anywhere in the same push runs all
  of it (pinned by `scripts/pre-push-hook.test.ts`). The tag skip rests on
  three facts, so re-read it if one changes: no workflow here runs on a tag,
  nothing deploys from one, and a release tag names a commit already on
  `master`.

## Pre-push: the pg integration tier

The Husky pre-push hook above does **not** cover the Postgres integration
tier. Run it by hand before pushing anything that touches Payload hooks,
page hierarchy, redirects or the Corvus embeddings store:

```bash
# export DATABASE_URI and PAYLOAD_SECRET first (values in .env.local)
pnpm exec vitest run --root evals
```

Two properties of this tier decide how its fixtures must be written:

- **Its files run in parallel workers against ONE database.** Two rules follow.
  The first is enforced, not advisory: **every fixture slug carries the `zz-`
  namespace** (`FIXTURE_SLUG_PREFIX` in `evals/fixtures/payload-fixtures.ts`) —
  `createFixturePage` / `createFixturePost` throw on an unprefixed slug, and a
  file cleans up only its own marker, so no file can widen a sibling's view of
  the corpus (#191). The second is how a cross-file assertion is written:
  **pin it to a snapshot, never to a sweep.** "Sweep everything that isn't
  mine" is a race, not a baseline — on CI the database is freshly migrated and
  empty, so a sibling's in-flight fixture is the only thing such a sweep can
  ever see. Capture the baseline by id in `beforeAll`, then **re-read each of
  those ids individually**: the assertion stays per-id and positive, never
  "the collection contains exactly this set", which a concurrent insert would
  break. Fixtures unwind in the test's own `try/finally`.
  `[measured: PR #179 build-e2e failure + deterministic single-file repro]`
- **A green local run does not clear an order-dependent flake.** Both lanes
  and three reruns were 324/324 before CI failed on exactly this. Run the tier
  anyway — it catches most things — but **CI arbitrates.**

## AI eval gate

- Branches touching the Corvus eval harness or eval-adjacent config
  (`evals/**`, guardrails, eval scripts/workflow) get **one keyed local
  `pnpm eval:ci` run before push** (Brandon runs it) — CI's first keyed run
  must not be the first observation of eval behavior. Leave `AI_CHAT_MODEL` and
  `AI_CHAT_PROVIDER` unset for that run, as the CI job does: the OpenAI default,
  `gpt-5.6-luna`, is the model the gate measures (#238). The floors themselves
  are invariants (see `CLAUDE.md`): fix the behavior or the harness, never
  lower a floor to get green.

## Generated files

After schema/plugin changes run `pnpm generate:types` and
`pnpm generate:importmap`, commit the results (CI gates staleness). These
files are prettier-ignored — never hand-format them.

## Local database

Local verification runs against a **restore of production**, not a
hand-seeded database: `pnpm db:local:refresh` (`scripts/dev-db-restore.sh`,
#85) pulls the latest encrypted dump from the private R2 bucket (#181), using
the `R2_BACKUP_*` credentials in `.env.local`, decrypts it with the passphrase
from `.env.local` (`BACKUP_PASSPHRASE_PROD` for prod, `BACKUP_PASSPHRASE` for
staging — all documented in `.env.example`, values in 1Password) and restores
it locally. Anything that touches content shape, metadata or media is tried
there first; staging is for verifying the deploy, not for discovering the bug.

A restored database references blob-hosted media, so without help every
image 404s locally. **Do not put `BLOB_READ_WRITE_TOKEN` in `.env.local`:**
it is a deployed environment's write credential (#328). Since #452 a new
upload cannot overwrite an existing object (each gets a random pathname
suffix), but a delete, file replacement or crop still removes the row's old
object, and a restored database's rows name that environment's live objects.
**Each environment has its own Blob store (#548, 2026-12-08):** production
uses `bp-portfolio-media`
(`https://t8wdoiziaix3go2s.public.blob.vercel-storage.com`), and staging and
every PR preview use `bp-portfolio-media-staging`
(`https://6h0szc1qzcsstrxa.public.blob.vercel-storage.com`). Set only the
public origin of the store whose dump you restored —
`STORAGE_VERCEL_BLOB_BASE_URL=<that origin>`, the host of any image on that
site. Blob objects are public to read, so images resolve with no token, and
uploads, crops and duplicates are refused while it is set
(`src/lib/storage/readOnlyMedia.ts`). Clear it to upload or edit files on
local disk.

## Review

- CodeRabbit reviews PRs; triage suggestions against product intent — apply,
  or note why skipped (inline comment only when non-obvious).
- **Two configuration facts worth knowing before you wait on a review:** the
  Essentials plan **skips draft PRs** by default (set
  `reviews.auto_review.drafts: true` to change it), and the path filters
  exclude `src/migrations/**` and `payload-types.ts` — so a finding about a
  migration arrives attached to the _collection_ file that generated it, not
  to the migration. `[source: review 5126093754 header]`
- **Declining a finding is a per-thread argument with receipts**, not a
  dismissal: name the file, the test, or the documented ops order that makes
  the finding wrong. CodeRabbit's learnings system reads those replies and
  suppresses the pattern on later PRs, so a well-argued decline pays forward.
  `"Fixed in <sha>"` on an accepted finding produces a learning the same way.
  `[measured: #179 F2 decline, runbook order quoted]`
- **Oversized release PRs:** when CodeRabbit declines a PR for size (>150
  files), first force a review with `@coderabbitai review`; if it still
  declines, the review gate is satisfied only by every constituent commit
  having already passed a worked-to-clean CodeRabbit round on its own PR —
  cumulative coverage, not a waiver (ratified at the waves-2+3 release,
  PR #127).
- **Re-running a failed PR check replays the original merge snapshot** — it
  does not pick up new base-branch state. To test against the updated base,
  update the branch (merge the base in) and let checks run fresh.
- GitGuardian: the CI `PAYLOAD_SECRET: "ci-not-a-real-secret"` literal is an
  intentional dummy — dismiss as false positive.

## Secrets

The secret-handling rules live in `docs/SECURITY.md` § Secret handling.
