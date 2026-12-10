#!/usr/bin/env node
/**
 * The migrate step of the Vercel build (`vercel.json`): runs `payload migrate`
 * only for the staging and production deploys (#588).
 *
 * @remarks PR previews and the `staging` custom environment share one Preview
 * `DATABASE_URI`, so a preview that migrated wrote an unreviewed PR's schema
 * to the staging database before the PR merged. Previews now skip migrate and
 * build against staging's current schema; a PR's migration reaches staging
 * with the `develop` deploy after it merges. CI's `Build · E2E` job still runs
 * every PR's migrations on its own throwaway database.
 *
 * The deploy is named by `VERCEL_TARGET_ENV`, which Vercel sets at build time
 * to `production`, `preview` or a custom environment's slug (`staging`, which
 * tracks `develop`). Any other value, or none, fails the build rather than
 * guessing: a production deploy that silently skipped its migration would go
 * live against the old schema, and a failed build is never promoted.
 */
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The deploys whose build applies the migration chain. */
export const MIGRATING_TARGETS = ['production', 'staging']

/** The deploys whose build skips it. */
export const SKIPPING_TARGETS = ['preview']

/**
 * Decide what this build does with migrations.
 *
 * @param env - The build's environment, read for `VERCEL_TARGET_ENV` only.
 * @returns `migrate`, `skip`, or `refuse` for a target this file does not
 * know, with the target as it may be printed.
 */
export function migrateDecision(env) {
  const raw = env.VERCEL_TARGET_ENV
  const target = printable(raw)
  if (MIGRATING_TARGETS.includes(raw)) return { action: 'migrate', target }
  if (SKIPPING_TARGETS.includes(raw)) return { action: 'skip', target }
  return { action: 'refuse', target }
}

/**
 * A value as the public build log may show it: a short slug, or a marker.
 *
 * @param value - An environment value, possibly unset.
 * @returns The value when it is a plain slug, else `(unset)` or
 * `(unrecognised)`, so nothing unexpected is echoed into the log.
 */
export function printable(value) {
  if (value === undefined || value === '') return '(unset)'
  return /^[a-z0-9-]{1,40}$/.test(value) ? value : '(unrecognised)'
}

/**
 * The line the build log shows for a decision.
 *
 * @param decision - From {@link migrateDecision}.
 * @returns One fixed line naming the branch taken.
 */
export function decisionLine(decision) {
  if (decision.action === 'migrate') return `migrating (${decision.target})`
  if (decision.action === 'skip') return `skipping migrate (${decision.target})`
  return `refusing to build: VERCEL_TARGET_ENV is ${decision.target}, and only production, staging and preview are known`
}

/**
 * Run the step.
 *
 * @param env - The build's environment.
 * @param run - Runs `pnpm migrate` and returns its exit status; injected in
 * tests.
 * @returns The process exit code.
 */
export function main(env = process.env, run = runMigrate) {
  const decision = migrateDecision(env)
  const line = decisionLine(decision)
  if (decision.action === 'refuse') {
    console.error(`vercel-build-migrate: ${line}`)
    return 1
  }
  console.log(`vercel-build-migrate: ${line}`)
  return decision.action === 'migrate' ? run() : 0
}

/**
 * Run `pnpm migrate` with the build's output.
 *
 * @returns Its exit status, or 1 when it could not start or was killed.
 */
function runMigrate() {
  const result = spawnSync('pnpm', ['migrate'], { stdio: 'inherit' })
  if (result.error) {
    console.error(
      `vercel-build-migrate: could not run pnpm migrate: ${result.error.message}`,
    )
  }
  return typeof result.status === 'number' ? result.status : 1
}

/**
 * Whether this module is the script node was asked to run.
 *
 * @remarks Compares real paths. Node resolves symlinks in `import.meta.url`
 * but not in `process.argv[1]`, and a hand-built `file://` string misses a
 * path with a space, so either shortcut can fail to match; a guard that does
 * not match skips migrate silently, with exit 0.
 *
 * @returns True when run as `node <this file>`.
 */
function isEntryScript() {
  if (!process.argv[1]) return false
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

// Importing this module from the tests stays inert.
if (isEntryScript()) process.exit(main())
