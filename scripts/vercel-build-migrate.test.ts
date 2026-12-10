// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  decisionLine,
  main,
  migrateDecision,
  printable,
} from './vercel-build-migrate.mjs'

/**
 * Unit tests for the #588 build step: only the staging and production deploys
 * migrate, and a PR preview never touches the staging database's schema.
 *
 * @remarks The values are the ones Vercel sets for `VERCEL_TARGET_ENV`:
 * `production`, `preview`, or a custom environment's slug (`staging`).
 */
/** A build environment holding only the given values. */
const buildEnv = (values: Record<string, string>) =>
  values as unknown as NodeJS.ProcessEnv

describe('migrateDecision (#588)', () => {
  it.each(['production', 'staging'])('migrates for %s', (target) => {
    expect(migrateDecision({ VERCEL_TARGET_ENV: target })).toEqual({
      action: 'migrate',
      target,
    })
  })

  it('skips for a PR preview', () => {
    expect(migrateDecision({ VERCEL_TARGET_ENV: 'preview' })).toEqual({
      action: 'skip',
      target: 'preview',
    })
  })

  it.each([
    [undefined, '(unset)'],
    ['', '(unset)'],
    ['development', 'development'],
    ['Production', '(unrecognised)'],
    ['staging\nmigrating (production)', '(unrecognised)'],
  ])('refuses %j rather than guess', (value, target) => {
    expect(migrateDecision({ VERCEL_TARGET_ENV: value })).toEqual({
      action: 'refuse',
      target,
    })
  })

  it('reads only VERCEL_TARGET_ENV, not VERCEL_ENV or the branch', () => {
    expect(
      migrateDecision({
        VERCEL_ENV: 'production',
        VERCEL_GIT_COMMIT_REF: 'develop',
        VERCEL_TARGET_ENV: 'preview',
      }).action,
    ).toBe('skip')
  })
})

describe('printable', () => {
  it('passes a slug and hides anything else', () => {
    expect(printable('staging')).toBe('staging')
    expect(printable('a'.repeat(41))).toBe('(unrecognised)')
    expect(printable('postgres://user:pw@host/db')).toBe('(unrecognised)')
  })
})

describe('main', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs migrate on staging, logs the branch and returns its status', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const run = vi.fn(() => 3)
    expect(main(buildEnv({ VERCEL_TARGET_ENV: 'staging' }), run)).toBe(3)
    expect(run).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith(
      'vercel-build-migrate: migrating (staging)',
    )
  })

  it('never runs migrate on a preview', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const run = vi.fn(() => 0)
    expect(main(buildEnv({ VERCEL_TARGET_ENV: 'preview' }), run)).toBe(0)
    expect(run).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(
      'vercel-build-migrate: skipping migrate (preview)',
    )
  })

  it('fails the build for an unknown target without running migrate', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const run = vi.fn(() => 0)
    expect(main(buildEnv({}), run)).toBe(1)
    expect(run).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(
      `vercel-build-migrate: ${decisionLine({ action: 'refuse', target: '(unset)' })}`,
    )
  })
})

describe('as the build runs it', () => {
  /** Run the script from a folder whose path holds a space, as a subprocess. */
  const runFrom = (env: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'build migrate '))
    try {
      const script = path.join(dir, 'vercel-build-migrate.mjs')
      copyFileSync('scripts/vercel-build-migrate.mjs', script)
      const { PATH = '' } = process.env
      return spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: buildEnv({ PATH, ...env }),
      })
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  }

  it('still decides when its path has a space, instead of exiting 0 silently', () => {
    const skipped = runFrom({ VERCEL_TARGET_ENV: 'preview' })
    expect(skipped.status).toBe(0)
    expect(skipped.stdout).toBe(
      'vercel-build-migrate: skipping migrate (preview)\n',
    )
    const refused = runFrom({})
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('refusing to build')
  })
})

describe('vercel.json', () => {
  it('runs this step, not `pnpm migrate`, before the build', () => {
    const { buildCommand } = JSON.parse(readFileSync('vercel.json', 'utf8'))
    expect(buildCommand).toBe(
      'node --version && node scripts/vercel-build-migrate.mjs && pnpm build',
    )
  })
})
