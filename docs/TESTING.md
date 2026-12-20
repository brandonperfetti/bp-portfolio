# Testing

## Layers

- **Unit/component** — Vitest + Testing Library (jsdom), the `unit`
  project (`pnpm test` = `vitest run --project=unit`). Co-located
  `*.test.ts(x)`. Pattern reference: `ArticlesExplorer.test.tsx` (next/*
  mocks), `TechCard.test.tsx` (aria-expanded toggle), `canAccess.test.ts`.
- **E2E** — Playwright (`e2e/`), production server in CI
  (`pnpm test:e2e`). Sandboxed runners can pin the browser via
  `PLAYWRIGHT_EXECUTABLE_PATH`. Conditional skips guard content-dependent
  specs (e.g. empty article DB). **A probe that feeds `test.skip` must not
  swallow a load failure** (#205): assert the page loaded (status, a landmark)
  before reading the content condition, and never wrap the probe in a
  catch-all, or a 500 becomes a green skip. Worked example: `hasStickyRail` in
  `e2e/ui-regression.spec.ts`. A skip whose condition is a settled owner
  decision rather than variable content is dead coverage: delete the spec.
  **The e2e seed keeps every paginated list past one page (#446).**
  `scripts/seed-e2e.ts` writes the rows in `scripts/lib/e2e-seed-content.ts`:
  24 posts, 60 tech rows, 60 uses rows and 48 projects, against page sizes of
  12, 48, 48 and 24 (`src/lib/listPageSizes.ts`). Each of the eight pagination
  specs (`articles-pagination.spec.ts`, `pagination-anchor.spec.ts`) skips when
  its own list fits on one page: five walk `/articles`, and `/tech`, `/uses` and
  `/projects` have one each. A seed below a page size turns that list's specs
  into skips the run reports as green; before #446 all eight skipped on every
  CI run.
  `scripts/lib/e2e-seed-content.test.ts` fails the unit tier when a list drops
  back to one page. The filler rows sort after the named rows the content specs
  read (older dates, higher `sortOrder`) and avoid the strings those specs
  search for, and the same test holds both. A change that raises a page size
  raises its seed count in the same change.
- **Storybook** — `pnpm build-storybook` is a CI gate (story breakage);
  a11y addon fails stories on serious violations. That gate is
  **compile-only**, though: it proves a story module builds, not that it
  renders or that its `play` asserted anything. What catches a render failure
  is `pnpm test:storybook` (browser-mode Vitest, real Chromium) or loading a
  story id from a served `storybook-static` — the runner loads
  `.storybook/main.ts` via `storybookTest({ configDir })`, so canvas and runner
  share one vite config on purpose, and #162 is what happens when they diverge
  (a `define: { __dirname }` only `vitest.config.ts` carried; eight
  `AI/CorvusChat` stories threw in the canvas while the runner stayed green).
  Any bundler-level setting added to one config belongs in both. Deliberately
  **no separate Playwright canvas smoke gate** (#162): with the configs
  converged the browser-mode tier already mounts every story in a real browser,
  so a second harness would only re-test that and add a browser download to CI.
  **Interaction tests**:
  `@storybook/addon-vitest` runs every story as a Vitest browser-mode test
  (Playwright Chromium) — the `storybook` project, `pnpm test:storybook`.
  `play` functions are the interactions (composer typing/refocus, FAQ
  accordion, link resolution). Notes: preview sets
  `nextjs.appDirectory: true` (next/navigation mocks need it or
  `useRouter` throws), the project's alias array stubs the server blocks
  before `@/` resolves (mirrors `.storybook/main.ts` viteFinal), and
  sandboxes pin the browser via `PLAYWRIGHT_EXECUTABLE_PATH`
  (`PLAYWRIGHT_EXECUTABLE_PATH=/path/to/chromium pnpm test:storybook`, plus an
  optional story path to narrow the run — never run `playwright install` in a
  sandbox).
- **Payload pipeline integration** — `evals/*.test.ts` also hosts tests that
  need a REAL Payload on a REAL Postgres (the `e2e` job's `pgvector/pgvector:pg16`
  service plus `pnpm migrate`); run by `pnpm exec vitest run --root evals`.
  `slug-redirect-integration.test.ts` is the reference: it drives the actual
  update/versions/drafts pipeline. **Mock `payload.find` at your peril** — #120
  shipped a broken hook twice because the mocked unit tier could not reproduce
  Payload's `req.context` swap on nested Local API calls. Anything that depends
  on hook plumbing rather than its own branching belongs here.
  **Fixtures in this tier are enforced, not conventional (#191).** Its files run
  in parallel Vitest workers against ONE database, so every cross-file assertion
  separates real corpus rows from fixtures by the `zz-` slug prefix alone; write
  every `posts`/`pages` fixture through `evals/fixtures/payload-fixtures.ts`,
  which throws on an unprefixed slug, and get the shared `/articles` archive
  anchor from `evals/fixtures/articles-anchor.ts`, which creates it at most once
  and never deletes it — a file that creates and deletes that singleton itself
  decides, from a parallel worker, whether a sibling file's collision case
  asserts anything at all. `scripts/eval-harness.test.ts` fails the build on a
  direct `payload.create`, a reused fixture marker, and a test file that names
  the anchor slug.
- **Evals** — Evalite for Corvus, run from the `evals/` root and **gating** as
  of #82; `evals/*.test.ts` run in `e2e` via `vitest run --root evals`, not in
  `pnpm test` (see `docs/AI.md` §Evals).

### Asserting CSS state (`:hover`, `:focus-visible`) in a play function

`userEvent` from `storybook/test` dispatches **synthetic** pointer events. They
drive React handlers correctly, but they never move the browser's own pointer,
so the element does not enter CSS `:hover` and a `…:hover { }` rule never
matches — a story that reads `getComputedStyle()` after `userEvent.hover()`
silently measures the resting style. Only `vitest/browser`'s `userEvent` has a
real (Playwright) pointer, and it exists **only under `pnpm test:storybook`**:
`vitest/browser` resolves to a module that throws at import outside the runner,
so it must be loaded lazily and never imported statically — a static import
kills the whole story module in `pnpm storybook` and, because rolldown
tree-shakes the throw and folds the export to `null`, ships `null.hover(…)`
into the built canvas while `pnpm build-storybook` stays green. **That gate
cannot see this class of breakage**; grep the built chunk, or import the story
module in a running canvas, to check. Gate the lazy import on
`typeof import.meta.env.VITEST_STORYBOOK !== 'undefined'` — a build-time flag
simple enough for rolldown to fold, so the canvas drops the import entirely.
**Do not gate on `import.meta.env.VITEST`: it is undefined in browser mode**
(Vitest sets `process.env.VITEST` in Node only), and it silently skipped every
CSS-state assertion while the suite still reported 7/7. Separately, decide
"are we in the runner _now_?" with `globalThis.__vitest_browser_runner__`.
Then **fail closed**: if the runner marker is present but no real pointer was
obtained, throw — a story must never report green under the runner without
having engaged `:hover`. The `console.warn`-and-skip path is for the canvas
only, and assertions that need no pointer (focus outline, resting fill) stay on
both paths. `CorvusChat.stories.tsx` is the reference — see the `@remarks` on
its `getRealUserEvent()`. **When you rely on a skip path, grep the run output
for the skip string and expect zero hits**; a green run alone does not prove
the assertions ran. Two
corollaries: assert transitioned properties through `waitFor` rather than a
single sample (a `transition: box-shadow 150ms` reads its start value on the
frame the pointer lands), and never let a negative assertion be the only one in
a hover story — prove the state engaged first. Note also that `tab()` from
`storybook/test` is synthetic: whether it lands as `:focus-visible` rides on
Chromium's last-interaction heuristic (a real pointer _press_ resets it; a
hover does not), so assert `matches(':focus-visible')` rather than assuming it.

## Local CI gate

A local mirror of the `quality` job ("Lint · Types · Unit") in
`.github/workflows/ci.yml` — and only that job. Run it as a bash script (not
pasted into an interactive shell) before calling a change done; it stops at the
first failing step:

```sh
set -euo pipefail
export PAYLOAD_SECRET=ci-not-a-real-secret
export NEXT_PUBLIC_SITE_URL=http://localhost:6001
export NEXT_PUBLIC_SITE_NAME='BP Portfolio (CI)'
corepack enable
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm generate:types
pnpm exec prettier --write src/payload-types.ts
git diff --quiet -- src/payload-types.ts
pnpm generate:importmap
pnpm exec prettier --write "src/app/(payload)/admin/importMap.js"
node scripts/check-importmap.mjs
git diff --quiet -- "src/app/(payload)/admin/importMap.js"
pnpm payload migrate:create --skip-empty < /dev/null
test -z "$(git status --porcelain -- src/migrations/)" # untracked files count
node scripts/check-migrations-rls.mjs
pnpm test:coverage
pnpm build-storybook
```

The "Build · E2E" and "Evalite (Corvus)" jobs are not mirrored here; they need
Postgres, Playwright or provider keys and remain gated by PR CI. A green gate
says nothing about whether a user journey works. The two reader discovery
journeys have an owned recipe in § Verifying a journey locally below; see
JOURNEYS for the proof and remaining gaps of other journeys.

## Running the pg tier locally

The pg tier is `pnpm exec vitest run --root evals` with `DATABASE_URI` set: the
`evals/*.test.ts` files that need a real migrated Postgres (see the Payload
pipeline integration bullet above). CI runs it on a fresh database every time;
locally, the database is whatever `DATABASE_URI` names.

**It refuses a database behind this checkout's migrations (#356).**
`evals/migrations-current.ts`, the eval root's Vitest global setup, compares
`payload_migrations` with `src/migrations/index.ts` before any file runs, and a
database missing any shipped migration fails the run with one message naming
`pnpm migrate`. Before it, a stale shared development database failed eight
files on missing columns, which read like a regression in the change under
test. Rows the checkout does not ship (a newer branch's migrations) are not a
refusal. It does nothing without `DATABASE_URI`, and nothing under Evalite.

Either run `pnpm migrate` on the database you point it at, or use a throwaway
one. A throwaway database is the closer match to CI and leaves no fixtures in a
database you keep:

```sh
(
  set -eu
  container=$(docker run -d --rm --name bp-pg-tier -p 127.0.0.1:55432:5432 \
    -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
    -e POSTGRES_DB=bp_portfolio_ci --tmpfs /var/lib/postgresql/data \
    pgvector/pgvector:pg16)
  trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

  # Wait for the TCP listener; first-boot init serves only a socket.
  for i in $(seq 1 30); do
    docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -q && break
    sleep 1
  done
  docker exec "$container" pg_isready -h 127.0.0.1 -U postgres
  export DATABASE_URI=postgres://postgres:postgres@127.0.0.1:55432/bp_portfolio_ci
  export PAYLOAD_SECRET=ci-not-a-real-secret
  # Empty, not unset: Payload's CLI reloads .env, which an unset name lets back in.
  export BLOB_READ_WRITE_TOKEN= STORAGE_VERCEL_BLOB_BASE_URL=
  pnpm migrate
  pnpm seed:e2e
  pnpm exec vitest run --root evals
)
```

With no `BLOB_READ_WRITE_TOKEN`, `pnpm seed:e2e` writes its uploaded images to
`media/` in the checkout (Payload's default upload directory for the `media`
collection). With the token set, `src/payload.config.ts` turns on Vercel Blob
storage and the seed uploads to that store instead, and a set
`STORAGE_VERCEL_BLOB_BASE_URL` refuses tokenless uploads. The recipe exports
both as empty strings, because `payload run` loads `.env` files and fills any
name that is unset, but leaves a name that is set (even to empty) alone. Run
this recipe in a disposable checkout with no existing local uploads. The
seeded `media/` files are ignored by Git.

## CI (`.github/workflows/ci.yml`)

Quality job: lint (ESLint + tsdoc) → prettier check → typecheck → generated
payload-types staleness gate → generated importMap staleness **and
plausibility** gate (`scripts/check-importmap.mjs`, #131 — staleness alone
cannot see an empty map, because empty regenerated as empty is not stale; it
runs between the regenerate and the diff so it judges freshly generated
content) → committed-migration gate (#116) → new-table RLS gate
(`scripts/check-migrations-rls.mjs`, #117) → unit tests + coverage → Storybook
build. E2E job: pgvector/pg16 service,
migrations, production build, Playwright e2e, then Storybook interaction
tests (reuses the job's installed Chromium). Evalite job runs when a
provider key secret is present.

**The E2E job builds with Clerk on, from two repository secrets**
(`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`: the Clerk
development instance's keys, added 2026-11-18 for #377). Before that date the
workflow read those secrets but the repository had neither, so every e2e run
built the site with Clerk off. `e2e/sign-up-opt-in.spec.ts` **fails** in CI
when they are missing, so a run that could not exercise the sign-up form is
never taken for a pass. Two things follow:

- **Both keys are set on the Build and E2E steps**, beside the Google
  Analytics variables, not for the whole job: a secret key has no business in
  the environment of the install, the migrations, the seed or a third-party
  action. **The Storybook interaction-test step gets the publishable key
  only**, so stories render with Clerk configured, as the site does; no story
  reads the secret key. Stories mount no `<ClerkProvider>`, so a component
  must decide "is Clerk on" from the tree, never from the env (#381):
  `CorvusChat` reads the viewer's first name from `useViewerFirstName()`
  (`src/components/auth/ViewerFirstName.tsx`), which only the Clerk provider
  fills, and a story supplies one with `ViewerFirstNameProvider`
  (`AI/CorvusChat` › `SignedInGreeting`).
- Every page of every e2e spec loads clerk-js from that development instance.
  The sign-up and sign-in specs submit forms and intercept every write to
  Clerk before it leaves the browser (`docs/JOURNEYS.md`, "Sign up" and
  "Sign in").

**A pull request that gets no Actions secrets fails that spec.** Dependabot
pull requests and pull requests from forks are run without them. Today the
repository has no Dependabot configuration, Dependabot security updates are
off, and it takes no fork PRs, so nothing is needed. If Dependabot is turned
on, add the same two keys as **Dependabot** secrets first.

## Running e2e locally (the only trustworthy local signal)

`playwright.config.ts` branches on `CI`. Reproduce what CI actually runs:

```bash
pnpm seed:e2e                 # deterministic content the specs assert on
pnpm build                    # the `isCi` branch serves `pnpm start`, not `pnpm dev`
CI=1 pnpm test:e2e            # forbidOnly, retries: 2, workers: 1, production server
```

Under `CI=1` the config's `webServer.command` is `pnpm start` and
`reuseExistingServer` is false, so the suite gets a freshly booted production
build — the same shape as the `Build · E2E` job. **Run it this way before
believing a local result.**

Without `CI`, `webServer.command` is `pnpm dev`, and dev-mode e2e keeps the
seed/hydration flakiness the wave-1 work ran into: specs race the dev server's
on-demand compilation and hydration, and an unseeded or half-seeded database
turns content assertions into coin flips. A green dev-mode run is not evidence
that the suite passes; a red one is not evidence that it fails.

Two related notes:

- The suite drives the app at `http://127.0.0.1:6001` (`use.baseURL`). Next
  blocks cross-origin requests to its dev-only `/_next` and `/__nextjs`
  endpoints, and its built-in allowlist covers only `localhost`, so
  `next.config.mjs` carries `allowedDevOrigins: ['127.0.0.1']` (#119). The key
  is dev-only — it has no effect on `next build` / `next start`, which is what
  `CI=1` uses.
- **Sticky rails** — the home rail is **not** sticky, by Brandon's decision
  (2026-09-09, #205), and the e2e seed matches; `about desktop sticky right
rail…` in `e2e/ui-regression.spec.ts` is the sticky-rail coverage. If a rail
  that should stick does not, check the DATA before the code. Sticky is a
  per-column CHECKBOX on the Column block (`src/blocks/Column/config.ts`,
  `sticky`, label "Stick to the top while scrolling", `defaultValue: false`),
  and it only applies from the `lg` breakpoint up. Open the page in the admin
  and confirm that checkbox is ticked on the rail column. Unticked is a content
  edit, not a bug — no code change will fix it.

## Verifying a journey locally

The project-owned reader lab runs the two bold reader journeys in
[JOURNEYS.md](JOURNEYS.md) against an isolated, seeded production build:
article search → read → Back/reload, and command palette → exact article/body
→ real clipboard (light and dark). Its implementation is
`scripts/verify-reader-journeys.ts`; use the no-install invocation below for
`verify:readers`, including its environment and pnpm option.
Use this recipe from the checkout root. It is a focused acceptance run,
not the full Build · E2E job, pg tier, Evalite or Storybook interactions.
This entry supplies isolation only for the two named journeys.
A full-suite owned local recipe is not provided by this entry;
other journeys still require their own authorized instance/environment and
their mapped proof. The CI-shaped commands above describe the runner, not
instance isolation.
After a Next or Storybook bump, `pnpm test:storybook` remains a separate
check: building Storybook alone does not exercise its stories.

### Prepare and identify the instance

Prerequisites: Node 24 from `.nvmrc` (the helper uses native TypeScript
execution), the pinned pnpm already cached by Corepack, existing dependencies, Docker running with `pgvector/pgvector:pg16` already available,
`git`, `ps`, `lsof`, `unzip`, and an existing Chromium executable compatible with the
installed Playwright. The invocation and its nested commands refuse stale or
missing dependencies rather than installing them. Corepack network access and
auto-pinning are disabled; missing manager cache is also a refusal. A
standalone pnpm of the wrong version refuses rather than fetching the pin.
The explicit lowercase pnpm environment pins prevent inherited settings from
overriding the refusal flags; keep the entire prefix on every invocation. Bare
`pnpm verify:readers` is not this recipe: pnpm may automatically install and
run the Husky prepare lifecycle before the helper starts. Use Playwright's installed
browser or a cached Chromium headless shell; a cached browser is not CI's
managed browser. The existing seed reads public Cloudinary images.

Select a **new absolute evidence directory** beneath an existing approved
private artifact directory, outside this checkout, and the actual browser
path. The shell variables below are your selected paths, not defaults:

```sh
COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_AUTO_PIN=0 \
pnpm_config_verify_deps_before_run=error pnpm_config_pm_on_fail=error \
  pnpm --config.verify-deps-before-run=error --config.pm-on-fail=error --config.ci=false verify:readers prepare --run "$READER_RUN" --browser "$READER_BROWSER"
COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_AUTO_PIN=0 \
pnpm_config_verify_deps_before_run=error pnpm_config_pm_on_fail=error \
  pnpm --config.verify-deps-before-run=error --config.pm-on-fail=error --config.ci=false verify:readers doctor --run "$READER_RUN"
```

`prepare` repeats pnpm dependency admission in its isolated environment before
creating resources; migration, seed, build and Playwright calls each retain
the same refusal setting. `--config.ci=false` keeps pnpm’s own dependency
checks on the existing local installation layout instead of switching its
virtual-store default. The application and tests still receive `CI=1` and
`NODE_ENV=production`; this does not disable their CI behavior. A different
installation layout must satisfy admission or stop, not reinstall.
It refuses occupied loopback ports 6001 (the app) and 55432 (its Postgres),
missing dependencies,
pre-existing `media/`, and another lab's checkout lock. It preserves an
existing `.next/` by moving it to `original.next` in the run directory and
restores it during cleanup. Do not edit source, change environment files,
run another build/gate, or drive the same instance concurrently. The helper
locks the checkout and serializes prepare/doctor/drive/cleanup operations,
including automatic failure cleanup; that lock
is a coordination control, not protection against another shell ignoring it.
Existing `test-results/` and `playwright-report/` are not used or replaced.

When something else already holds 55432, such as another project's Postgres,
set `BP_READER_DB_PORT` on `prepare` only, for example
`BP_READER_DB_PORT=55433`: a decimal port from 1024 to 65535 other than 6001
(#634). The lab never borrows or stops the listener on the default port.
`prepare` records the port in the run's `state.json`, and `doctor`, `drive`
and `cleanup` read it from there, ignoring the variable, so the later
commands need no override. `cleanup` stops only the container the run
created, by its ID and label. The app port stays 6001.

The lab pins a local Unix-socket Docker endpoint and daemon identity before
creating resources. Remote/ambiguous endpoint selection fails; later context
changes cannot redirect its commands. Doctor and cleanup refuse a changed
daemon rather than treating an absent container on another daemon as cleaned.
The lab creates a uniquely labeled disposable Postgres container with tmpfs
data, never the compose database or a production restore. It pins all active
and commented names in `.env.example` to empty, then supplies only its local
DB/site values. It does not inherit shell credentials. Both real Next and
Payload environment loaders must leave no unexpected nonempty names in
both modes, including Payload's parent fallback, before migration/seed/build.
Unexpected names fail with names only; do not copy secret values into logs.
Fix environment documentation through its normal scope before retrying.

`doctor` checks the current source snapshot, environment-file identities,
browser, installed dependency metadata and direct-package resolutions,
build ID/directory, labeled container and loopback binding, owning
server PID/start time/listener, and required seeded posts/search results.
The retained dependency snapshot includes pnpm installation metadata and
lockfile, resolved direct-package manifest paths/hashes, and Node identity.
It detects installation/resolution drift, not arbitrary edits to every
transitive package byte. A listening server alone is not ready. A changed source,
dependency snapshot or build requires
cleanup and a new prepare. Keep this source and run under one trusted local
owner; this is not a sandbox for hostile code or deliberate state-file edits.

### Drive and read the proof

```sh
COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_AUTO_PIN=0 \
pnpm_config_verify_deps_before_run=error pnpm_config_pm_on_fail=error \
  pnpm --config.verify-deps-before-run=error --config.pm-on-fail=error --config.ci=false verify:readers drive --run "$READER_RUN"
COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_AUTO_PIN=0 \
pnpm_config_verify_deps_before_run=error pnpm_config_pm_on_fail=error \
  pnpm --config.verify-deps-before-run=error --config.pm-on-fail=error --config.ci=false verify:readers evidence --run "$READER_RUN"
```

Drive doctors the instance again and imports the real Playwright config into
a run-local config. It changes only lifecycle/output settings: uses the owned
server, selects the two unchanged specs, retains traces/steps and failure
screenshots outside the checkout, and disables retries. CI mode, one worker,
Chromium, reduced motion and the existing consent geo remain in effect.
A missing seed fails in CI mode; it cannot become a local skip.

Each `drive-N/` retains source identities (tracked, dirty and untracked),
ignored environment-file hashes, installed dependency snapshot, browser and
seed identities, actual seeded
database data/hash and uploaded-file hashes, pre-drive doctor, runner exit
status/times, full JSON report and traces. `assertions.json` extracts the paired assertion
starts/ends from each trace; Playwright JSON itself omits these automatic steps. No production data belongs here.
The verdict requires the exact three case identities, successful execution
with recorded steps, zero skips/failures/flaky results/retries, and a passing
post-drive doctor. The existing palette test reads the actual clipboard and
compares the exact article URL; the wrapper does not replace that assertion.
A green total, zero tests, expected failure or skipped required case is not
proof. Read the full report/trace for assertions and any skip annotations.

For authorized interactive browser checks, use the prepared
`http://127.0.0.1:6001` instance after doctor, as the sole driver. Do not change
fixtures. Keep interactive observations separate from the codified verdict.
The evidence command also works after cleanup. Source review or one client's
successful invocation does not establish another client's capabilities.

### Cleanup and failed attempts

```sh
COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_AUTO_PIN=0 \
pnpm_config_verify_deps_before_run=error pnpm_config_pm_on_fail=error \
  pnpm --config.verify-deps-before-run=error --config.pm-on-fail=error --config.ci=false verify:readers cleanup --run "$READER_RUN"
COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_AUTO_PIN=0 \
pnpm_config_verify_deps_before_run=error pnpm_config_pm_on_fail=error \
  pnpm --config.verify-deps-before-run=error --config.pm-on-fail=error --config.ci=false verify:readers evidence --run "$READER_RUN"
```

Cleanup checks resource identities, stops only the recorded server, removes
only the labeled container and owned build/media directories, restores the
prior build, and releases the checkout lock. It retains reports, inputs,
logs and `cleanup.json`. Never delete the run directory while it holds the
original build. No kill-by-name, port takeover or force-cleanup mode exists.

Evidence must share the existing build's filesystem: its backup is an atomic
rename, and a different filesystem is refused before creating run resources.
A failed rename leaves the original build in place without recording a backup.
During the managed build command only, the helper reconciles a real output
directory (or its absence) even when the command fails, checking the checkout,
lock, media and original backup before recording it for cleanup. Symlinks and
ownership mismatches still refuse. Doctor requires the database data path in
Docker's tmpfs configuration, with no extra mounts or binds.

If pnpm refuses because prerequisites changed after prepare, use the existing
Node 24 directly for **cleanup and evidence only**, preserving the helper’s
ownership checks: `node scripts/verify-reader-journeys.ts cleanup --run "$READER_RUN"`
and then the same command with `evidence`. Do not drop the pnpm refusal option
or install to make a lab invocation pass. Resolve prerequisites separately
through the normal authorized setup before starting a new run.

A prepare failure attempts owned cleanup and retains its failure/logs;
`failure.json` includes available error and cause codes/messages.
The helper's own readiness and fixture HTTP requests use a fresh direct
loopback agent so the caller's environment proxy does not redirect them. After
a drive failure, retain the evidence, clean up, diagnose, then prepare a new
run and doctor before driving again. Do not retry assertions until green.
After a killed shell/process or ownership mismatch, stop and inspect the
recorded state and any live process before recovery; do not erase a lock or
substitute identities to bypass refusal. An unresolved cleanup is an explicit
restoration task, not a successful lab. Cleanup completion does not erase an
earlier failed result.

The lab proves these navigation/clipboard mechanics on a synthetic corpus.
It does not prove reader usefulness, ranking on real content, animation,
clipboard denial/share targets, staging behavior or production health. The
other journey-map gaps remain unassessed. Helper controls are covered by
`scripts/verify-reader-journeys.test.ts`; actual end-to-end lab proof remains
separate from those unit controls.

## Policy

- Behavior change ⇒ test change in the same commit (component or e2e for UI,
  unit for logic, eval for Corvus).
- Bug fixes ship a regression test that failed before the fix.
- Motion/a11y changes validate the keyboard path and reduced-motion
  rendering.
- If no test accompanies a change, say why in the PR notes.
- **A wiring test asserts the container before its contents, and is proven
  red once.** `expect(undefined).toContain(fn)` and
  `expect(null).toContain(fn)` **pass** when `fn` is a function, so
  `expect(Media.hooks?.beforeOperation).toContain(hook)` stays green when that
  array is gone — the `beforeOperation` key, or the whole `hooks` object,
  removed (#265). A string argument makes the same call fail; a function does
  not. Write `expect(list).toEqual(expect.arrayContaining([hook]))`, or
  `expect(list?.includes(hook)).toBe(true)` as `src/collections/Media.test.ts`
  does, or assert `expect(Array.isArray(list)).toBe(true)` first
  (`toBeDefined()` is not enough: it accepts `null`, which `toContain` also
  passes); then remove the wiring once and watch the test fail before trusting
  it. [measured 2026-09-27, vitest 4.1.x, wave-9
  lane D; re-measured 2026-11-17 on vitest 4.1.12: both calls pass, the
  `arrayContaining` form fails and `toContainEqual(fn)` throws]
