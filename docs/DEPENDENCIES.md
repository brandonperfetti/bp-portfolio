# Dependencies (why each exists)

Majors are pinned; upgrade deliberately. `payload` + `@payloadcms/*` move as
one set, version-locked.

## Content & data

- `payload`, `@payloadcms/next` — CMS embedded in the app (admin + APIs).
- `@payloadcms/db-postgres` — Drizzle/Postgres adapter over node-postgres
  (Supabase; replaced the Neon-only `@payloadcms/db-vercel-postgres`).
- `@payloadcms/richtext-lexical` — editor; Posts registers list/quote/upload
  features the migration requires (see docs/PAYLOAD.md).
- `@payloadcms/storage-vercel-blob` — media storage.
- `@vercel/blob` — the Blob SDK that adapter already resolves, pinned to the
  same version and listed directly for `scripts/media-backup.ts seed` (#548),
  which copies backed-up media into a store create-only. The scheduled backup
  never loads it: it runs on a bare checkout and holds no Blob credential.
- `@payloadcms/plugin-seo|redirects|search|mcp` — SEO fields, editorial
  redirects, search index, agent MCP endpoint.
- `@payloadcms/email-resend` — Resend transactional email (first-party
  adapter; replaced `@payloadcms/email-nodemailer` + SendGrid SMTP).
- `sharp` — Payload image processing, and the encoder behind Next's
  `/_next/image` optimizer, which takes it as an optional dependency. **One
  copy, at `>=0.35.5`** (#313): the root range and Next's own
  `optionalDependencies` (`^0.35.5` from `next@16.4.1`) resolve to the same
  `sharp`, so the tree carries one `@img/sharp-libvips-*` build.
  `pnpm why sharp` must print "Found 1 version of sharp". A second copy would
  ship a second statically linked libvips, as the `lightningcss` duplicate
  did (#195). 0.35.5 is the floor for GHSA-2464-fhr4-w9xw (Next's image
  optimizer on glibc Linux) and GHSA-wq5f-xc86-pv6w (sharp's librsvg).

## App framework

- `next` 16 (Turbopack), `react`/`react-dom` 19, `typescript` 5.
- `@clerk/nextjs` — visitor auth + gating identity (admin auth is Payload's).
- `svix` — Clerk webhook signature verification.

## AI

- `ai` + `@ai-sdk/openai` + `@ai-sdk/anthropic` + `@ai-sdk/react` — Corvus
  chat, provider-switchable via env.
- `openai` — **no importer in the tree** (corrected 2026-09-26, #224). This
  line said "image/audio endpoints retained from v3"; that is not true of the
  current tree and should not be relied on: those routes were dropped in
  `5403381b` ("drop v3 openai routes"), and `git grep` for an `'openai'` or
  `'openai/…'` module specifier across the repo finds none. Corvus talks to
  OpenAI through `@ai-sdk/openai`, and the eval harness's `autoevals` carries
  its own `openai@6` (`[measured 2026-09-26, pnpm why openai]`: `6.48.0`). The package is still declared; whether to remove it is
  open.
- `streamdown`, `react-markdown`, `remark-gfm` — streaming markdown render.
- `unified`, `remark-parse` (+ `@types/mdast`, dev) — the parser Streamdown
  already renders with, listed directly for `corvus/duplicateBuildChart.ts`
  (#610). It hides a Mermaid copy of the native Build figure on the parsed
  tree, and parses a reply once to tell when nothing else is left. The
  versions are the ones Streamdown resolves, so the tree gains no package.
- `@vercel/oidc` — retrieves the request's short-lived workload identity for
  the server-side connection from Portfolio staging to protected Build staging.
- `recharts` — charts for validated Build activity results in Corvus, loaded
  only when the result uses a chart. `react-is` provides Recharts' peer at
  the application's React version.
- `refractor` 5 — Prism syntax highlighting for article code blocks, through
  the local rehype plugin `src/components/cms/rehypeRefractor.ts`. It replaced
  `@mapbox/rehype-prism`, which was stuck on refractor 3 and `prismjs` <1.30
  (GHSA-x7hr-w5r2-h6wg); refractor ≥4.7 bundles its grammars with no `prismjs`
  dependency, so `pnpm why prismjs` prints nothing (#350).
  `src/components/cms/refractorLanguages.ts` registers refractor 3.6.0's
  grammars in its order, because the order decides the token classes the
  Prism theme styles.
- `zod` — request validation (chat, webhooks, forms).
- `@upstash/ratelimit` + `@upstash/redis` — global rate limiting.
- `evalite` + `autoevals` (dev) — Corvus behavior evals.

## UI

- `tailwindcss` v4 + `@tailwindcss/postcss` + `@tailwindcss/typography` —
  CSS-first styling; `typography.ts` config retained from v3.
- `radix-ui`, `class-variance-authority`, `tailwind-merge`, `clsx`,
  `tw-animate-css` — shadcn/ui stack (`src/components/ui`). **`radix-ui` is the
  unified package and is the only Radix entry point here** — reach for
  `import { Dialog } from 'radix-ui'`, never the scoped
  `@radix-ui/react-<part>` twin, which would put a second copy of the same
  primitive in the tree. It backs `ui/button.tsx` (`Slot`),
  `ui/dialog.tsx` (`Dialog`, added for #169 — no manifest change was needed,
  because upstream shadcn's own dialog file imports it this way too) and the
  consent components (`Dialog`, `Switch`).
- `lucide-react` v1 — icons (no brand logos in v1).
- `cmdk` — command palette semantics; `okapibm25` — palette ranking.
- `gsap` — motion (tokens in `src/lib/motion/timing.ts`).
- `shaders` — shaders.com hero presets (client-only).
- `next-themes` — class-based theming.
- `@headlessui/react`, `@heroicons/react` — retained v3 UI (shrinking).
- `feed` — RSS. `cheerio` — HTML utilities for llms/feed surfaces.
- `resend` — contact-form delivery (`/api/contact`) + Clerk sign-up email
  capture (`/api/clerk/webhook`).
- `@vercel/analytics`, `@vercel/speed-insights` — telemetry.

## Analytics & consent (#83)

- `@c15t/react` — open-source (Apache-2.0) consent runtime, used **headless**:
  `ConsentManagerProvider` + `useConsentManager()` only, in `mode: 'offline'`
  with `noStyle: true`. The banner and dialog are bp's own components (Tailwind
  v4 + Radix `Dialog`/`Switch`), not c15t's built-ins — no `@c15t/react/styles.css`,
  no "Secured by c15t" badge. Geo is decided in `src/proxy.ts` (a
  `cookieConsentRequired` cookie), not by c15t. Pairs GA4 with the always-on
  cookieless Vercel Analytics — GA4 is free and the pattern ports across
  projects (#83). (`@c15t/nextjs` was removed — the self-host backend it existed
  for is not used; the geo cookie replaces it.)
- `@c15t/scripts` — prebuilt consent-gated script integrations. Only the GA4
  `gtag` (Google Consent Mode v2) integration is used; imported via the
  `@c15t/scripts/google-tag` subpath so the rest tree-shakes away. See
  `docs/ANALYTICS.md` for the architecture and for why its always-load
  default is overridden (#361).
- `c15t` — the core of `@c15t/react`, imported directly for its storage
  helpers (`getConsentFromStorage`, `deleteConsentFromStorage`) and the
  store cache (`getOrCreateConsentRuntime`), which the in-memory automatic
  grant and its one-time clean-up use (#375).
- **The three c15t packages are pinned exactly**, not with a caret. The
  automatic grant writes through the store's `setState` and `updateScripts`,
  which are c15t internals; an upgrade is a deliberate change that has to
  pass `ConsentManager.histories.test.tsx` and the consent e2e spec (#375).

## Dev/test

- `vitest` + Testing Library + `jsdom`; `@playwright/test`; Storybook 10
  (`@storybook/nextjs-vite`, addon-a11y, addon-mcp). **Storybook moves with
  `next`:** its Next router mock must supply the context shape the installed
  `next` reads. Next 16.4's `useRouter` reads
  `LayoutRouterContext.parentRenderTree`, which `@storybook/nextjs-vite`
  supplies from 10.6.3 on; with 10.5.7 every story threw in
  `test:storybook` (#313). `storybook`, `@storybook/nextjs-vite`, addon-a11y,
  addon-vitest and (since 10.6.7, #347) addon-mcp share one version; `eslint` 9 +
  `eslint-config-next` + `eslint-plugin-tsdoc`; `prettier` +
  tailwind plugin; `husky` + lint-staged.
- `esbuild` (**devDependency, exact `0.28.1`**, added 2026-09-26 for #229) —
  no code imports it; it exists to **provide a peer**. `vite@8` declares
  `esbuild` as an optional peer (`^0.27.0 || ^0.28.0`), and with no root
  copy pnpm satisfied it with the `0.25.12` that `drizzle-kit` brings, so the
  peer was unmet across the Vitest/Storybook toolchain (and webpack's
  minimizer took the same `0.25.12`). A root copy is what peer resolution
  reaches first. It is pinned to the `0.28.1` that `tsx` (`~0.28.0`) already
  locks, so the tree still carries three `@esbuild/*` families (`0.18.20`,
  `0.25.12`, `0.28.1`) — a caret range resolves `0.28.2` and would add a
  fourth [measured]. Move it together with `tsx`'s copy.
- `mermaid` 12 (**devDependency**, added 2027-01-01 for #651) — no app code
  imports it, and nothing in the app draws a diagram. Only
  `duplicateBuildChart.mermaid.test.ts` loads it, to read each duplicate
  Build chart rule with a real Mermaid parser (`docs/AI.md`). Until #651 the
  test reached the `mermaid` 11 that Streamdown 2.5.0 depended on;
  Streamdown 2.6.0 and later depend on none. 12, not 11: every `mermaid` 11
  release declares a `katex` `^0.16` range (11.17.x: `^0.16.47`), which
  excludes the 0.18.2 fix for GHSA-238p-pmpm-9mq7 (#370), while 12.4.1
  declares `^0.18.0`, which resolves past it.
  Every case in the suite holds on 12.4.1.

## Observability

- `@sentry/nextjs` — error monitoring + performance tracing (server, client,
  edge). Env-gated on `NEXT_PUBLIC_SENTRY_DSN` (server/edge may use a
  separate `SENTRY_DSN`): with no DSN the SDK is never imported by
  `next.config.mjs` and, on a **deployed environment or in CI**, every
  `Sentry.init` is skipped too — zero Sentry activity.
  **Amended 2026-09-10 (#194):** local development no longer follows that
  rule. There, a configured DSN is deliberately **ignored** (a local run can
  never send to the shared project), and the send gate is
  `NEXT_PUBLIC_SENTRY_SPOTLIGHT` instead: armed, the client and Node runtimes
  `Sentry.init` with **no DSN** and forward envelopes to a local Spotlight
  sidecar; unarmed, they still skip init entirely. The one decision lives in
  `getSentryInitDecision` (`src/lib/observability/sentryConfig.ts`); the
  workflow is in `docs/MAINTENANCE.md` § "Local errors go to Spotlight".
  Source-map upload (via the Sentry Vercel
  integration) additionally needs `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` +
  `SENTRY_PROJECT` at build time; without them the build still succeeds and
  just skips the upload. Sentry Logs is enabled on server/client/edge,
  forwarding `console.warn` / `console.error` (not `log`/`info`/`debug`).
  Session replay, cron monitoring, and alerting rules are intentionally not
  wired — defaults first (#73). The `environment` tag must name a
  deployment target, never a build mode: its resolution order and the
  deliberate absence of `NODE_ENV` are documented on `getSentryEnvironment`
  (`src/lib/observability/sentryConfig.ts`) and pinned by its test (#134).
- `@spotlightjs/spotlight` (**devDependency**, added 2026-09-10 for #194) —
  Spotlight's sidecar, overlay and MCP server: the local error sink that
  replaced the shared DSN in development. A **tool**, not a library — no
  application file imports it (asserted by a test), because both the browser
  and Node Sentry SDKs carry their own `spotlight` option, so `Sentry.init`
  is the entire integration. Run it with `pnpm exec spotlight` or the
  desktop app. Its own Next.js docs page still describes a browser
  `Spotlight.init()`; in 4.x the package's `exports` map resolves to a Node
  sidecar server (`node:http`) and that browser entry is deprecated and
  unreachable — do not import it from client code. Its `dist` bundles its
  own copy of `@modelcontextprotocol/sdk`, which no `pnpm-workspace.yaml`
  override reaches: 4.11.8 bundled 1.27.1, affected by the #312 advisories;
  4.12.1 bundles 1.32.0 (2026-11-14, #312). Check the bundled version after
  a Spotlight bump: the path under `dist/node_modules/.pnpm/` names it.

## Supply-chain policy (#91)

`.github/workflows/dependency-review.yml` runs
`actions/dependency-review-action` on PRs into **both** `develop` and `master`.
It diffs the PR's base against its head, so on an incremental PR it sees only
the dependencies that PR actually adds.

- **Threshold:** `fail-on-severity: high`, on the default `runtime` scope. A
  newly-introduced high-severity runtime dependency is red; moderates and
  dev-only paths are reported, not blocking. Dev-only is doing real work here —
  it is what keeps the `evalite`-path advisories in #100 out of the failure
  path without an allowlist entry that would also hide a future real one.
- **Licenses:** no allow/deny list. An allow-list over a tree this size fails
  on the first unlabelled transitive, and `deny-licenses` is deprecated
  upstream. License policy stays an open decision in #91 rather than a default
  invented in a workflow file.
- **Trunk→trunk (`develop` → `master`): warn-only, i.e. informational.** Such a
  PR diffs all of `develop` against `master`, so every dependency reads as
  newly-added and the action re-evaluates the whole tree — which is why the
  cutover PR #90 merged with this check red on 1 error + 11 warnings.
  Payload 3.87.0 swapped upload dimensioning from `image-size` to
  `image-dimensions` (`pnpm why image-dimensions` resolves `image-dimensions@2.5.1`
  through every `@payloadcms/*` package at 3.88.0), so the two high-severity
  `image-size@2.0.2` advisories (#100) are no longer in the runtime scope.
  The last `image-size@2.0.2` edge was dev-only, through
  `@storybook/nextjs-vite → vite-plugin-storybook-nextjs`; since Storybook
  10.6.7 (#313) that plugin uses `probe-image-size` instead, and
  `pnpm why image-size` returns nothing. `warn-only: true` stays in force on the
  same rationale as before: a whole-tree `develop → master` diff re-evaluates
  every dependency, dev-only included, so it would otherwise still redden this
  check on a path that carries no runtime risk. #100 owns following up on the
  advisory itself; this entry only tracks why the check is warn-only.
- **Required on `master`, where it passes; nothing required on `develop`.**
  `[measured 2026-09-27, GitHub rules API]` `dependency-review` is one of
  `master`'s four required status checks, and `warn-only` lets it pass there
  whatever it finds; `develop` requires no status checks, so a red run on a
  `develop` PR is held by review, not by branch protection. Corrected
  2026-09-27 (#260): this bullet used to read "Not required/blocking. Branch
  protection is a separate decision (#91, out of scope) — tune first, require
  later." Do not rely on it; the requirement exists on `master`.

### Release-age gate (#222)

**Set 2026-09-26:** `minimumReleaseAge: 1440` in `pnpm-workspace.yaml` — pnpm
refuses to resolve a version published less than one day (1440 minutes) ago.
Before that date the key was absent and the `minimumReleaseAgeExclude` list
beside it had no effect. Verify with `pnpm config get minimumReleaseAge`
(`1440`).

- **Where it bites:** resolution — `pnpm add`, `pnpm update`, and an install
  that has to re-resolve — and every install's check of the lockfile. A
  `--frozen-lockfile` install verifies each locked version against the
  cutoff and fails with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` on one that
  is too new (`[measured 2026-11-25, pnpm 12.16.1 and 11.24.0]`: a scratch
  clone with the cutoff raised to five years refused 1433 of 1741 entries
  under both). So a version younger than a day breaks CI's install even once
  locked, unless it is excluded. A passing check is cached on the machine
  that ran it ("verified 1h ago"), so a warm local install can skip it; CI's
  clean runners always run it. Corrected 2026-11-25 (#376): this bullet used
  to say, from a 2026-09-26 measurement on pnpm 11.24.0, that a frozen
  install does not re-check a locked version. Re-measured on that same
  version, it does, so the earlier measurement did not hold.
- **Strict by default (pnpm ≥12.3):** because the cutoff is set explicitly,
  `minimumReleaseAgeStrict` defaults to `true`, so a resolution that finds no
  version old enough stops and asks instead of adding the young version to
  `minimumReleaseAgeExclude` on its own. One other command still writes
  entries there: `pnpm audit --fix` adds each advisory's patched version
  (since pnpm 11.0.0, pnpm/pnpm#11216), so review every entry it adds like a
  hand-added one. The eighteen below predate strict mode.
- **Exceptions:** a `name@version` entry in `minimumReleaseAgeExclude`,
  under the rule in `docs/SECURITY.md` § Dependency advisories (the case it
  exists for: a same-day security patch). The entries present on 2026-09-26 predate the gate —
  twelve name `next`/`@next/*`/`eslint-config-next` at `16.2.11`, which is no
  longer locked (the tree ran `next@16.3.4` then; `16.4.6` since #313), and all eighteen are older than
  the gate's one day (`[measured 2026-09-26, npm registry publish times]`: the
  newest was published 2026-07-22), so none of them is currently doing
  anything.

### Known unmet peers

`pnpm peers check` is the list. Each entry below is a decision, dated; a peer
that appears there and not here has not been assessed.

- **`openai@5.23.2` wants `zod ^3.23.8`; the tree runs `zod 4.x` — accepted
  (2026-09-26, #224).** The peer is declared `optional` by the SDK and backs
  only its zod helpers (`openai/helpers/zod`: `zodResponseFormat`,
  `zodFunction`, `zodTextFormat`). Call sites checked: `git grep` for an
  `'openai'` / `'openai/…'` specifier and for those three helpers across
  `src`, `evals`, `scripts` and `tools` (and the whole repo) returns nothing
  — no file imports the SDK at all, so the mismatch is inert. zod 4 is a
  deliberate direct dependency and is not downgraded. Revisit if code ever
  imports `openai` again: at that point either use a release whose peer
  admits zod 4 or pin the interaction with a test.
- **`mcp-handler@1.1.0` wants `@modelcontextprotocol/sdk` exactly `1.26.0`,
  and `@payloadcms/plugin-mcp@3.94.2` pins it at exactly `1.32.0`; the tree
  runs `1.32.2` through an override — accepted (2026-11-14, #258, #312).**
  `mcp-handler`'s version carries all six open advisories (GHSA-f897, -6qxp,
  -46jr, -rvq5, -6prh, -22jm); the last of them is fixed in 1.32.0, so that
  peer cannot be met safely. The override is recorded with its exit in
  `docs/SECURITY.md` § Dependency advisories; Brandon decided it on
  2026-11-14. Compatibility, measured on 1.32.2 `[measured 2026-11-14]`:
  `pnpm typecheck`, the MCP plugin tests (`src/plugins`, 47 cases) and
  `evals/mcp-purge-order-integration.test.ts`, which drives real
  `POST /api/mcp` `tools/call` writes through `mcp-handler` 1.1.0 on Postgres,
  all pass. The plugin uses the SDK's types only; at runtime it reaches it
  through `mcp-handler`. 1.32's new `McpServer` option `maxToolInputElements`
  cannot be set, because the plugin passes only `instructions` and
  `serverInfo` to `McpServer` (`dist/mcp/getMcpHandler.js`). The
  `limitMcpRequests` guard stays the control on tool input. **Exit:** drop the
  override once a Payload release pins the SDK at 1.32.x or later and the
  `mcp-handler` it resolves declares an SDK range that admits ≥1.32.0
  (dropping the 1.26.0 pin for another affected version is not enough).

Residual advisories that cannot be fixed today are tracked in #100, not here:
each is dev-only, non-exploitable in this usage, or has no fix inside its
requester's declared range. The table of every one `pnpm audit` still
reports, with where each runs and its exit, and the rules for handling one,
are in `docs/SECURITY.md` § Dependency advisories (last pass: 2026-12-28,
#649). `pnpm audit` / `pnpm audit --prod` is the
check; the wave-1 remediation (36 of 44 advisories) lives in the scoped
`pnpm-workspace.yaml` overrides.
