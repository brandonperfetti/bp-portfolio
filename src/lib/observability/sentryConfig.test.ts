import { eventFiltersIntegration, type ErrorEvent } from '@sentry/nextjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { contactSelector } from '@/lib/email/contactSelector'

import {
  getClientSentryDsn,
  getSentryEnvironment,
  getSentryInitDecision,
  getServerSentryDsn,
  getTracesSampleRate,
  isFilteredUserAgent,
  isLocalDevelopmentEnvironment,
  isNoisyTransaction,
  isSpotlightRequested,
  isSuppressedSentryLogMessage,
  redactDeployHookUrls,
  redactEmailAddresses,
  sentryDropBotEvent,
  sentryDropNoisyLog,
  sentryRedactBreadcrumb,
  sentryRedactEventRequest,
  sentryRedactSpan,
  SENTRY_CONSOLE_LOG_LEVELS,
  SENTRY_DENY_URLS,
  SENTRY_IGNORE_ERRORS,
  sentryTracesSampler,
  warnIfDevDsnIgnored,
} from '@/lib/observability/sentryConfig'

/**
 * The load-bearing acceptance criterion for #73: with no DSN configured,
 * every `Sentry.init` call site in this repo must no-op. These tests stub
 * env per-case (never relying on ambient process.env) so they prove the
 * gating on both a DSN-less clone (CI/local) and a machine that happens to
 * have Sentry vars exported in its shell.
 */

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('getClientSentryDsn', () => {
  it('returns undefined when NEXT_PUBLIC_SENTRY_DSN is unset', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '')
    expect(getClientSentryDsn()).toBeUndefined()
  })

  it('returns the DSN when configured', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://public@o1.ingest.sentry.io/1')
    expect(getClientSentryDsn()).toBe('https://public@o1.ingest.sentry.io/1')
  })
})

describe('getServerSentryDsn', () => {
  it('returns undefined when neither SENTRY_DSN nor the public DSN is set', () => {
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '')
    expect(getServerSentryDsn()).toBeUndefined()
  })

  it('prefers SENTRY_DSN over the public client DSN', () => {
    vi.stubEnv('SENTRY_DSN', 'https://server@o1.ingest.sentry.io/2')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://public@o1.ingest.sentry.io/1')
    expect(getServerSentryDsn()).toBe('https://server@o1.ingest.sentry.io/2')
  })

  it('falls back to the public client DSN when SENTRY_DSN is unset', () => {
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://public@o1.ingest.sentry.io/1')
    expect(getServerSentryDsn()).toBe('https://public@o1.ingest.sentry.io/1')
  })
})

describe('getTracesSampleRate', () => {
  it('defaults to a conservative 0.1 when unset', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '')
    expect(getTracesSampleRate()).toBe(0.1)
  })

  it('honors a valid override', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '0.25')
    expect(getTracesSampleRate()).toBe(0.25)
  })

  it('falls back to the default on an out-of-range override', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '5')
    expect(getTracesSampleRate()).toBe(0.1)
  })

  it('falls back to the default on a whitespace-only override (Number("  ") is 0 — must not silently disable tracing)', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '   ')
    expect(getTracesSampleRate()).toBe(0.1)
  })

  it('falls back to the default on an unparsable override', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', 'not-a-number')
    expect(getTracesSampleRate()).toBe(0.1)
  })
})

describe('getSentryEnvironment', () => {
  it('prefers the public NEXT_PUBLIC_SENTRY_ENVIRONMENT above everything else (the client-bundle-safe var)', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', 'staging')
    vi.stubEnv('SENTRY_ENVIRONMENT', 'preview')
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('NODE_ENV', 'production')
    expect(getSentryEnvironment()).toBe('staging')
  })

  it('falls back to SENTRY_ENVIRONMENT when the public var is unset', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', 'staging')
    vi.stubEnv('VERCEL_ENV', 'preview')
    vi.stubEnv('NODE_ENV', 'production')
    expect(getSentryEnvironment()).toBe('staging')
  })

  it('falls back to VERCEL_ENV (server-shaped preview deploy) when neither env var is set', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', 'preview')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'preview')
    vi.stubEnv('NODE_ENV', 'production')
    expect(getSentryEnvironment()).toBe('preview')
  })

  it('#134: on a browser-shaped preview env (no VERCEL_ENV, NODE_ENV=production), NEXT_PUBLIC_VERCEL_ENV tags it preview — not production', () => {
    // The exact shape of the browser bundle on a Vercel Preview deploy:
    // NEXT_PUBLIC_SENTRY_ENVIRONMENT is configured for Production and
    // Staging only, the server-only vars inline as undefined, and NODE_ENV
    // is baked to 'production' on every built deploy. Before #134 this
    // resolved to 'production' and preview browser errors landed in the
    // production feed.
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'preview')
    vi.stubEnv('NODE_ENV', 'production')
    expect(getSentryEnvironment()).toBe('preview')
  })

  it('#134: NODE_ENV is not an environment name — with no deployment signal it resolves to development, never the build mode', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')
    vi.stubEnv('NODE_ENV', 'test')
    expect(getSentryEnvironment()).toBe('development')

    // …and a built deploy with no deployment signal must not inherit
    // NODE_ENV=production either.
    vi.stubEnv('NODE_ENV', 'production')
    expect(getSentryEnvironment()).toBe('development')
  })

  it('regression guard: on a client-bundle-shaped env (only NEXT_PUBLIC_* survives), the explicit override still wins over NEXT_PUBLIC_VERCEL_ENV', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', 'staging')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'preview')
    vi.stubEnv('NODE_ENV', 'production')
    expect(getSentryEnvironment()).toBe('staging')
  })

  it('#134: reads NEXT_PUBLIC_* via literal static member access so Next can inline it into the browser bundle', async () => {
    // process.env[name] / destructuring are NOT inlined by Next — a
    // computed read would silently be undefined client-side, which is the
    // whole failure mode this fix closes. Guard the access SHAPE, not just
    // the behaviour.
    const { readFile } = await import('node:fs/promises')
    const { resolve } = await import('node:path')
    const source = await readFile(
      resolve(process.cwd(), 'src/lib/observability/sentryConfig.ts'),
      'utf8',
    )
    // Comments are stripped first: the TSDoc deliberately *names* the
    // non-inlinable `process.env[name]` shape as the thing to avoid.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    expect(code).toContain('process.env.NEXT_PUBLIC_VERCEL_ENV')
    expect(code).not.toMatch(/process\.env\[/)

    // NODE_ENV must stay out of the ENVIRONMENT chain (that conflation is
    // the #134 defect) — but #194 reads it legitimately elsewhere in this
    // module as the build-mode half of `isLocalDevelopmentEnvironment`.
    // Scope the guard to `getSentryEnvironment`'s own body rather than the
    // whole file, so it keeps testing what it was written to test.
    const environmentFn = code.slice(
      code.indexOf('export function getSentryEnvironment'),
    )
    const environmentBody = environmentFn.slice(0, environmentFn.indexOf('\n}'))
    expect(environmentBody).toContain('process.env.NEXT_PUBLIC_VERCEL_ENV')
    expect(environmentBody).not.toMatch(/process\.env\.NODE_ENV/)
  })
})

/**
 * #194: the send gate is no longer "DSN present" but "DSN present OR
 * Spotlight enabled in development". These cases are the contract — every
 * `Sentry.init` call site in the repo reads this one function, so the
 * matrix below is the whole behaviour.
 *
 * Every case stubs the full env shape rather than relying on ambient
 * values: `NODE_ENV` is `test` under Vitest, so a case that forgot to stub
 * it would silently test the wrong row.
 */
describe('getSentryInitDecision (#194)', () => {
  const DSN = 'https://public@o1.ingest.sentry.io/1'

  /** A developer's laptop: `next dev`, no Vercel signals. */
  function stubLocalDev({
    dsn = '',
    spotlight = '',
  }: { dsn?: string; spotlight?: string } = {}) {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', dsn)
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', spotlight)
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
  }

  it('local dev + Spotlight on + no DSN: inits WITHOUT a DSN and forwards to Spotlight', () => {
    stubLocalDev({ spotlight: '1' })
    expect(getSentryInitDecision('client')).toEqual({
      init: true,
      dsn: undefined,
      spotlight: true,
      dsnIgnoredInDevelopment: false,
    })
    expect(getSentryInitDecision('server')).toEqual({
      init: true,
      dsn: undefined,
      spotlight: true,
      dsnIgnoredInDevelopment: false,
    })
  })

  it('local dev + Spotlight OFF: no init at all — a contributor without the sidecar gets the pre-#194 quiet boot', () => {
    stubLocalDev()
    expect(getSentryInitDecision('client')).toMatchObject({
      init: false,
      spotlight: false,
    })
    expect(getSentryInitDecision('server')).toMatchObject({
      init: false,
      spotlight: false,
    })
  })

  it('#194 THE FENCE: a DSN configured locally is IGNORED — the shared project cannot receive a laptop event, Spotlight on or off', () => {
    // The inverted third acceptance criterion of #194: this exact env
    // shape (DSN set, no VERCEL_ENV, no NEXT_PUBLIC_VERCEL_ENV) used to be
    // the ONE that sent, and it is the one BP-PORTFOLIO-F/G came from.
    stubLocalDev({ dsn: DSN, spotlight: '1' })
    expect(getSentryInitDecision('client')).toEqual({
      init: true,
      dsn: undefined,
      spotlight: true,
      dsnIgnoredInDevelopment: true,
    })
    expect(getSentryInitDecision('server')).toEqual({
      init: true,
      dsn: undefined,
      spotlight: true,
      dsnIgnoredInDevelopment: true,
    })

    stubLocalDev({ dsn: DSN })
    expect(getSentryInitDecision('client')).toEqual({
      init: false,
      dsn: undefined,
      spotlight: false,
      dsnIgnoredInDevelopment: true,
    })
  })

  it('#194: the server DSN fallback is fenced too — SENTRY_DSN alone cannot send from a laptop', () => {
    stubLocalDev({ spotlight: '1' })
    vi.stubEnv('SENTRY_DSN', 'https://server@o1.ingest.sentry.io/2')
    expect(getSentryInitDecision('server')).toMatchObject({
      dsn: undefined,
      dsnIgnoredInDevelopment: true,
    })
  })

  it('production is byte-identical to pre-#194: DSN present → init with that DSN, Spotlight never on', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', DSN)
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
    expect(getSentryInitDecision('client')).toEqual({
      init: true,
      dsn: DSN,
      spotlight: false,
      dsnIgnoredInDevelopment: false,
    })
  })

  it('production with SENTRY_SPOTLIGHT accidentally set: still DSN-only — a sidecar forwarder can never arm on a deploy', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', DSN)
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '1')
    vi.stubEnv('SENTRY_SPOTLIGHT', '1')
    expect(getSentryInitDecision('server')).toEqual({
      init: true,
      dsn: DSN,
      spotlight: false,
      dsnIgnoredInDevelopment: false,
    })
  })

  it('vercel-staging and preview are unchanged: DSN present → init with that DSN, no Spotlight', () => {
    for (const shape of [
      { NEXT_PUBLIC_SENTRY_ENVIRONMENT: 'staging', NEXT_PUBLIC_VERCEL_ENV: '' },
      { NEXT_PUBLIC_SENTRY_ENVIRONMENT: '', NEXT_PUBLIC_VERCEL_ENV: 'preview' },
    ]) {
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv(
        'NEXT_PUBLIC_SENTRY_ENVIRONMENT',
        shape.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
      )
      vi.stubEnv('SENTRY_ENVIRONMENT', '')
      vi.stubEnv('VERCEL_ENV', '')
      vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', shape.NEXT_PUBLIC_VERCEL_ENV)
      vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', DSN)
      vi.stubEnv('SENTRY_DSN', '')
      vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
      vi.stubEnv('SENTRY_SPOTLIGHT', '')
      expect(getSentryInitDecision('client')).toEqual({
        init: true,
        dsn: DSN,
        spotlight: false,
        dsnIgnoredInDevelopment: false,
      })
    }
  })

  it('a deployed environment TAGGED development still sends: the deployment-target half alone must not fence a real deploy', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', 'development')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', DSN)
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
    expect(getSentryInitDecision('client')).toMatchObject({
      init: true,
      dsn: DSN,
      spotlight: false,
    })
  })

  it('CI (NODE_ENV=test, no DSN, no deployment signal): no init and no Spotlight, even if the switch leaks in', () => {
    vi.stubEnv('CI', 'true')
    vi.stubEnv('NODE_ENV', 'test')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '')
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '1')
    vi.stubEnv('SENTRY_SPOTLIGHT', '1')
    expect(getSentryInitDecision('client')).toEqual({
      init: false,
      dsn: undefined,
      spotlight: false,
      dsnIgnoredInDevelopment: false,
    })
    expect(getSentryInitDecision('server')).toEqual({
      init: false,
      dsn: undefined,
      spotlight: false,
      dsnIgnoredInDevelopment: false,
    })
  })

  it('never carries a DSN into an init it also marks Spotlight-only', () => {
    stubLocalDev({ dsn: DSN, spotlight: '1' })
    const decision = getSentryInitDecision('server')
    expect(decision.spotlight && decision.dsn).toBeFalsy()
  })

  describe("the 'edge' runtime row", () => {
    // @sentry/vercel-edge 10.70.0 ships no `spotlight` option and no
    // Spotlight integration, so an edge decision can never be
    // Spotlight-only. The rule lives in the decision (not at the call
    // site) precisely so it is provable here alongside every other row.
    it('local + Spotlight on + no DSN: does NOT init — there is nowhere to send', () => {
      stubLocalDev({ spotlight: '1' })
      expect(getSentryInitDecision('edge')).toEqual({
        init: false,
        dsn: undefined,
        spotlight: false,
        dsnIgnoredInDevelopment: false,
      })
    })

    it('#194 THE FENCE holds on edge too: local + DSN + Spotlight on → no init, DSN ignored', () => {
      stubLocalDev({ dsn: DSN, spotlight: '1' })
      expect(getSentryInitDecision('edge')).toEqual({
        init: false,
        dsn: undefined,
        spotlight: false,
        dsnIgnoredInDevelopment: true,
      })
    })

    it('production + DSN: inits with the DSN, exactly like the server runtime', () => {
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
      vi.stubEnv('SENTRY_ENVIRONMENT', '')
      vi.stubEnv('VERCEL_ENV', 'production')
      vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'production')
      vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', DSN)
      vi.stubEnv('SENTRY_DSN', '')
      vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '1')
      vi.stubEnv('SENTRY_SPOTLIGHT', '1')
      expect(getSentryInitDecision('edge')).toEqual({
        init: true,
        dsn: DSN,
        spotlight: false,
        dsnIgnoredInDevelopment: false,
      })
      expect(getSentryInitDecision('edge')).toEqual(
        getSentryInitDecision('server'),
      )
    })
  })
})

describe('warnIfDevDsnIgnored (#194)', () => {
  const base = {
    init: true,
    dsn: undefined,
    spotlight: true,
  } as const

  it('warns once, naming the variables and never a value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnIfDevDsnIgnored({ ...base, dsnIgnoredInDevelopment: true })

    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0]![0])
    expect(message).toContain('NEXT_PUBLIC_SENTRY_DSN')
    expect(message).toContain('SENTRY_DSN')
    expect(message).toContain('NEXT_PUBLIC_SENTRY_SPOTLIGHT')
    // The repo is public. This string is the one place a DSN value could
    // plausibly be interpolated by a well-meaning future edit.
    expect(message).not.toMatch(/https?:\/\/\S+@/)
    warn.mockRestore()
  })

  it('says nothing when no DSN is being ignored — the common case must be silent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnIfDevDsnIgnored({ ...base, dsnIgnoredInDevelopment: false })
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('isLocalDevelopmentEnvironment (#194)', () => {
  it('requires BOTH halves — build mode and the absence of a deployment signal', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')

    vi.stubEnv('NODE_ENV', 'development')
    expect(isLocalDevelopmentEnvironment()).toBe(true)

    // Build mode without the deployment half: `vercel dev`-style local
    // preview, or a deploy explicitly tagged something else.
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'preview')
    expect(isLocalDevelopmentEnvironment()).toBe(false)

    // Deployment half without the build mode: Vitest / CI.
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')
    vi.stubEnv('NODE_ENV', 'test')
    expect(isLocalDevelopmentEnvironment()).toBe(false)
  })
})

describe('isSpotlightRequested (#194)', () => {
  it('is off when neither variable is set', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
    expect(isSpotlightRequested()).toBe(false)
  })

  it('reads the NEXT_PUBLIC_ twin first so ONE variable arms both runtimes that can reach a sidecar (browser + Node)', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '1')
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
    expect(isSpotlightRequested()).toBe(true)
  })

  it("falls back to the SDK's own SENTRY_SPOTLIGHT so setting that alone is not silently ignored server-side", () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
    vi.stubEnv('SENTRY_SPOTLIGHT', '1')
    expect(isSpotlightRequested()).toBe(true)
  })

  it('treats explicit off values as off, so commenting the line out is not the only way to disable it', () => {
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
    for (const value of ['0', 'false', 'FALSE', 'off', 'no', '  ']) {
      vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', value)
      expect(isSpotlightRequested()).toBe(false)
    }
  })

  it('accepts a sidecar URL as the value — the Node SDK reads SENTRY_SPOTLIGHT as a URL when it is not a boolean', () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
    vi.stubEnv('SENTRY_SPOTLIGHT', 'http://localhost:9000/stream')
    expect(isSpotlightRequested()).toBe(true)
  })
})

describe('#194: the Spotlight package never reaches application code', () => {
  it('is a devDependency only, and nothing under src/ imports it', async () => {
    // The Spotlight desktop app / sidecar / MCP server is a TOOL Brandon
    // runs, not a library this app links against: the browser and Node
    // Sentry SDKs carry their own `spotlight` option, so `Sentry.init` is
    // the entire integration. Assert that directly — a stray
    // `import '@spotlightjs/spotlight'` in a client file would drag a
    // node:http sidecar server into the browser bundle.
    const { readFile } = await import('node:fs/promises')
    const { resolve } = await import('node:path')
    const pkg = JSON.parse(
      await readFile(resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(pkg.devDependencies?.['@spotlightjs/spotlight']).toBeTruthy()
    expect(pkg.dependencies?.['@spotlightjs/spotlight']).toBeUndefined()

    const { readdir } = await import('node:fs/promises')
    const srcRoot = resolve(process.cwd(), 'src')
    const IMPORTS =
      /(?:from|import|require)\s*\(?\s*['"]@spotlightjs\/spotlight/
    const importers: string[] = []
    const mentions: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
          continue
        }
        if (!/\.(ts|tsx|js|mjs)$/.test(entry.name)) continue
        const contents = await readFile(full, 'utf8')
        const relative = full.slice(srcRoot.length + 1)
        if (contents.includes('@spotlightjs/spotlight')) mentions.push(relative)
        // Test and story files are excluded from the IMPORT check on
        // purpose — they are never bundled for a visitor, and this file's
        // own positive control below is a literal that would match.
        if (/\.(test|stories)\.[jt]sx?$/.test(entry.name)) continue
        if (IMPORTS.test(contents)) importers.push(relative)
      }
    }
    await walk(srcRoot)

    expect(importers).toEqual([])
    // Positive control for the scan itself: the docblocks in this file and
    // in `instrumentation-client.ts` NAME the package, so an empty mention
    // list would mean the walk found nothing and the assertion above is
    // vacuously true.
    expect(mentions.length).toBeGreaterThan(0)
    expect(IMPORTS.test("import * as S from '@spotlightjs/spotlight'")).toBe(
      true,
    )
  })
})

describe('isNoisyTransaction', () => {
  it('flags the Payload admin UI and its polling endpoints', () => {
    expect(isNoisyTransaction('/admin')).toBe(true)
    expect(isNoisyTransaction('/admin/collections/pages')).toBe(true)
    expect(isNoisyTransaction('/api/access')).toBe(true)
    expect(isNoisyTransaction('/api/preferences/theme')).toBe(true)
    expect(isNoisyTransaction('/api/users/me')).toBe(true)
    expect(isNoisyTransaction('/api/health')).toBe(true)
  })

  it('does not flag ordinary frontend/API routes', () => {
    expect(isNoisyTransaction('/articles/some-post')).toBe(false)
    expect(isNoisyTransaction('/api/ai/chat')).toBe(false)
  })

  it('does not flag routes that merely CONTAIN a noisy pattern (segment-boundary match)', () => {
    expect(isNoisyTransaction('/articles/admin-guide')).toBe(false)
    expect(isNoisyTransaction('/api/users/metrics')).toBe(false)
    expect(isNoisyTransaction('/administrivia')).toBe(false)
  })

  it('treats a missing name as not noisy', () => {
    expect(isNoisyTransaction(undefined)).toBe(false)
  })
})

describe('sentryTracesSampler', () => {
  it('drops noisy transactions entirely', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '0.5')
    expect(sentryTracesSampler({ name: '/admin/collections/pages' })).toBe(0)
  })

  it('applies the configured sample rate to everything else', () => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '0.5')
    expect(sentryTracesSampler({ name: '/articles/some-post' })).toBe(0.5)
  })
})

describe('SENTRY_CONSOLE_LOG_LEVELS', () => {
  it('forwards only warn and error to Sentry Logs — not the noisier log/info/debug/trace/assert defaults', () => {
    expect(SENTRY_CONSOLE_LOG_LEVELS).toEqual(['warn', 'error'])
    expect(SENTRY_CONSOLE_LOG_LEVELS).not.toContain('log')
    expect(SENTRY_CONSOLE_LOG_LEVELS).not.toContain('info')
    expect(SENTRY_CONSOLE_LOG_LEVELS).not.toContain('debug')
  })
})

describe('isSuppressedSentryLogMessage', () => {
  it('suppresses the benign Node vm experimental warning (#95)', () => {
    expect(
      isSuppressedSentryLogMessage(
        '(node:4) ExperimentalWarning: vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature',
      ),
    ).toBe(true)
  })

  it('suppresses the transient Turnstile 300031 baseline warning (#94)', () => {
    expect(
      isSuppressedSentryLogMessage('[Cloudflare Turnstile] Error: 300031.'),
    ).toBe(true)
  })

  it('suppresses the post-deploy image-optimizer cold-start burst (#99)', () => {
    expect(
      isSuppressedSentryLogMessage(
        "Error: Cannot find module './.next/server/pages/_next/image.js'",
      ),
    ).toBe(true)
  })

  it('does not suppress an ordinary warn/error message that is real signal', () => {
    expect(
      isSuppressedSentryLogMessage('Failed to load article: 500 from CMS'),
    ).toBe(false)
    // A different Turnstile error code is NOT the benign baseline — keep it.
    expect(
      isSuppressedSentryLogMessage('[Cloudflare Turnstile] Error: 110200.'),
    ).toBe(false)
  })

  /**
   * The #99 entry is deliberately the optimizer's exact module path, not
   * `MODULE_NOT_FOUND` and not `Cannot find module`. A broad match there would
   * silence every genuine missing-module crash in the app — the loudest signal
   * this project has that a deploy shipped broken — so these are the cases
   * that would regress if someone widened the pattern.
   */
  it('still surfaces other missing-module errors after the #99 entry', () => {
    expect(
      isSuppressedSentryLogMessage(
        "Error: Cannot find module '@/lib/observability/sentryConfig'",
      ),
    ).toBe(false)
    expect(
      isSuppressedSentryLogMessage(
        'Error [ERR_MODULE_NOT_FOUND]: Cannot find package "payload"',
      ),
    ).toBe(false)
    // A different Next server chunk failing to resolve is a real deploy
    // problem, not the image optimizer warming up.
    expect(
      isSuppressedSentryLogMessage(
        "Cannot find module './.next/server/pages/_document.js'",
      ),
    ).toBe(false)
  })

  it('never suppresses an empty message', () => {
    expect(isSuppressedSentryLogMessage('')).toBe(false)
  })
})

describe('SENTRY_DENY_URLS', () => {
  it('drops events sourced in the Vercel Toolbar `_next-live` bundle (BP-4, #95)', () => {
    const url = 'app:///_next-live/feedback/feedback.js'
    expect(SENTRY_DENY_URLS.some((pattern) => pattern.test(url))).toBe(true)
  })

  it('leaves ordinary app bundle frames alone', () => {
    const url = 'app:///_next/static/chunks/main-app.js'
    expect(SENTRY_DENY_URLS.some((pattern) => pattern.test(url))).toBe(false)
  })
})

describe('SENTRY_IGNORE_ERRORS', () => {
  const matches = (message: string) =>
    SENTRY_IGNORE_ERRORS.some((pattern) =>
      typeof pattern === 'string'
        ? message.includes(pattern)
        : pattern.test(message),
    )

  it('matches the Vercel Toolbar InvalidNodeTypeError message (BP-4, #95)', () => {
    expect(
      matches(
        "InvalidNodeTypeError: Failed to execute 'selectNode' on 'Range': the given Node has no parent.",
      ),
    ).toBe(true)
  })

  it('matches a Clerk script the reader could not load (BP-N, #496)', () => {
    // The event's message as Sentry records it: type, then value.
    expect(
      matches(
        'e: Clerk: Failed to load Clerk JS, failed to load script: https://clerk.brandonperfetti.com/npm/@clerk/clerk-js@6/dist/clerk.browser.js',
      ),
    ).toBe(true)
    expect(
      matches(
        'Clerk: Failed to load Clerk UI, failed to load script: https://clerk.brandonperfetti.com/npm/@clerk/ui@1/dist/ui.browser.js',
      ),
    ).toBe(true)
  })

  it("keeps Clerk's other load failures (#496)", () => {
    // Clerk's caught report after its load timeout, which also covers a
    // script that arrived but failed to start: it stays in Sentry Logs.
    expect(matches('Clerk: Failed to load Clerk JS')).toBe(false)
    expect(
      matches('Clerk: Failed to load Clerk JS, Clerk is not a constructor'),
    ).toBe(false)
  })

  it("matches an email link scanner's rejection (BP-W, #576)", () => {
    expect(
      matches(
        'Non-Error promise rejection captured with value: Object Not Found Matching Id:1, MethodName:update, ParamCount:4',
      ),
    ).toBe(true)
    expect(
      matches(
        'UnhandledRejection: Non-Error promise rejection captured with value: Object Not Found Matching Id:27, MethodName:update, ParamCount:4',
      ),
    ).toBe(true)
  })

  it('keeps rejections outside the reported scanner value (#576)', () => {
    const wrapped = (value: string) =>
      `Non-Error promise rejection captured with value: ${value}`
    // The bare value: a first-party `Error` could carry the same text.
    expect(
      matches(
        'Object Not Found Matching Id:1, MethodName:update, ParamCount:4',
      ),
    ).toBe(false)
    expect(matches(wrapped('undefined'))).toBe(false)
    expect(matches(wrapped('Object Not Found Matching Id:1'))).toBe(false)
    expect(
      matches(
        wrapped(
          'Object Not Found Matching Id:abc, MethodName:update, ParamCount:4',
        ),
      ),
    ).toBe(false)
    // Another method name or count is not the reported value.
    expect(
      matches(
        wrapped(
          'Object Not Found Matching Id:1, MethodName:renderArticle, ParamCount:4',
        ),
      ),
    ).toBe(false)
    expect(
      matches(
        wrapped(
          'Object Not Found Matching Id:1, MethodName:update, ParamCount:5',
        ),
      ),
    ).toBe(false)
    expect(
      matches(
        wrapped(
          'object not found matching id:1, methodname:update, paramcount:4',
        ),
      ),
    ).toBe(false)
    // Anchored at both ends.
    expect(
      matches(
        wrapped(
          'Object Not Found Matching Id:1, MethodName:update, ParamCount:4ms',
        ),
      ),
    ).toBe(false)
    expect(
      matches(
        `Error: ${wrapped('Object Not Found Matching Id:1, MethodName:update, ParamCount:4')}`,
      ),
    ).toBe(false)
  })

  it("drops only the scanner's event through Sentry's own filter (#576)", () => {
    // Sentry tests the message, the exception value and `type: value`, and
    // drops the event when any one matches, so pin whole events here.
    const filter = eventFiltersIntegration({
      ignoreErrors: SENTRY_IGNORE_ERRORS,
      disableErrorDefaults: true,
    })
    type FilterClient = Parameters<
      NonNullable<ReturnType<typeof eventFiltersIntegration>['processEvent']>
    >[2]
    const client = { getOptions: () => ({}) } as unknown as FilterClient
    const event = (type: string, value: string): ErrorEvent => ({
      type: undefined,
      exception: { values: [{ type, value }] },
    })
    const value =
      'Object Not Found Matching Id:1, MethodName:update, ParamCount:4'
    expect(
      filter.processEvent?.(
        event(
          'UnhandledRejection',
          `Non-Error promise rejection captured with value: ${value}`,
        ),
        {},
        client,
      ),
    ).toBeNull()
    // A first-party Error with the same text keeps its event, unchanged.
    const appError = event('Error', value)
    expect(filter.processEvent?.(appError, {}, client)).toBe(appError)
    // So does a rejection with another method name and the same count.
    const otherMethod = event(
      'UnhandledRejection',
      'Non-Error promise rejection captured with value: Object Not Found Matching Id:1, MethodName:renderArticle, ParamCount:4',
    )
    expect(filter.processEvent?.(otherMethod, {}, client)).toBe(otherMethod)
  })

  it('does not match unrelated errors', () => {
    expect(matches('TypeError: Cannot read properties of undefined')).toBe(
      false,
    )
  })
})

describe('isFilteredUserAgent', () => {
  it('filters self-identifying crawlers and monitors (#98)', () => {
    expect(
      isFilteredUserAgent('Googlebot/2.1 (+http://www.google.com/bot.html)'),
    ).toBe(true)
    expect(
      isFilteredUserAgent(
        'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
      ),
    ).toBe(true)
    expect(isFilteredUserAgent('Pingdom.com_bot_version_1.4')).toBe(true)
    expect(
      isFilteredUserAgent('facebookexternalhit/1.1 (+http://www.facebook.com)'),
    ).toBe(true)
  })

  it('filters headless browsers and raw HTTP clients', () => {
    expect(
      isFilteredUserAgent(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36',
      ),
    ).toBe(true)
    expect(isFilteredUserAgent('curl/8.4.0')).toBe(true)
    expect(isFilteredUserAgent('python-requests/2.31.0')).toBe(true)
    expect(isFilteredUserAgent('okhttp/4.12.0')).toBe(true)
  })

  it('does NOT filter real desktop/mobile browser user-agents', () => {
    expect(
      isFilteredUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ),
    ).toBe(false)
    expect(
      isFilteredUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe(false)
  })

  it('does not treat an empty or absent user-agent as a bot', () => {
    expect(isFilteredUserAgent('')).toBe(false)
    expect(isFilteredUserAgent(undefined)).toBe(false)
    expect(isFilteredUserAgent(null)).toBe(false)
  })
})

describe('sentryDropBotEvent (shared server/edge beforeSend)', () => {
  it('drops an error event whose request User-Agent is a bot', () => {
    expect(
      sentryDropBotEvent({
        request: { headers: { 'user-agent': 'Googlebot/2.1' } },
      }),
    ).toBeNull()
  })

  it('also matches the capitalized `User-Agent` header key', () => {
    expect(
      sentryDropBotEvent({
        request: { headers: { 'User-Agent': 'curl/8.4.0' } },
      }),
    ).toBeNull()
  })

  it('returns the event unchanged for a real browser User-Agent', () => {
    const event = {
      request: {
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
      },
    }
    expect(sentryDropBotEvent(event)).toBe(event)
  })

  it('returns the event unchanged when there is no request/headers/UA', () => {
    const event = {}
    expect(sentryDropBotEvent(event)).toBe(event)
  })
})

describe('sentryDropNoisyLog (shared beforeSendLog)', () => {
  it('drops a known-benign-message log', () => {
    expect(
      sentryDropNoisyLog({ message: '[Cloudflare Turnstile] Error: 300031.' }),
    ).toBeNull()
    expect(
      sentryDropNoisyLog({
        message: 'ExperimentalWarning: vm.USE_MAIN_CONTEXT_DEFAULT_LOADER',
      }),
    ).toBeNull()
  })

  it('returns a real-signal log unchanged', () => {
    const log = { message: 'Failed to load article: 500 from CMS' }
    expect(sentryDropNoisyLog(log)).toBe(log)
  })

  it('returns a message-less log unchanged', () => {
    const log = {}
    expect(sentryDropNoisyLog(log)).toBe(log)
  })
})

describe('email redaction in breadcrumbs and spans (#409)', () => {
  const RESEND_URL =
    'https://api.resend.com/contacts/reader@example.test/segments'

  it('replaces plain and percent-encoded addresses', () => {
    expect(redactEmailAddresses(RESEND_URL)).toBe(
      'https://api.resend.com/contacts/[email]/segments',
    )
    expect(
      redactEmailAddresses('/contacts/first.last%40mail.example.co.uk'),
    ).toBe('/contacts/[email]')
    expect(redactEmailAddresses('no address here')).toBe('no address here')
  })

  // Every printable ASCII character, a space and two non-ASCII ones. An `@`
  // here is the one inside a quoted local part, as in `"a@b"@example.test`.
  const LOCAL_CHARS = [
    ...Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)),
    ' ',
    'ü',
    '中',
  ]

  it.each(LOCAL_CHARS)(
    'redacts the whole contactSelector path for a local part holding %j (#418)',
    (char) => {
      const selector = contactSelector(`reader${char}tag@example.test`)
      expect(selector.endsWith('tag@example.test')).toBe(true)
      expect(
        redactEmailAddresses(
          `https://api.resend.com/contacts/${selector}/segments/seg-1`,
        ),
      ).toBe('https://api.resend.com/contacts/[email]/segments/seg-1')
    },
  )

  it('redacts a quoted local part holding an @ whole, and sends it as one segment (#418)', () => {
    const selector = contactSelector('"reader@tag"@example.test')
    expect(selector).toBe('%22reader%40tag%22@example.test')
    expect(redactEmailAddresses(`/contacts/${selector}/segments`)).toBe(
      '/contacts/[email]/segments',
    )
  })

  it("redacts the http breadcrumb Sentry's fetch instrumentation records", () => {
    const crumb = {
      category: 'http',
      type: 'http',
      level: 'error' as const,
      data: {
        url: RESEND_URL,
        'http.method': 'GET',
        status_code: 500,
      },
    }
    const out = sentryRedactBreadcrumb(crumb)
    expect(JSON.stringify(out)).not.toContain('reader@example.test')
    expect(out.data).toEqual({
      url: 'https://api.resend.com/contacts/[email]/segments',
      'http.method': 'GET',
      status_code: 500,
    })
    expect(out.category).toBe('http')
  })

  it('redacts a span named for a Resend URL', () => {
    const out = sentryRedactSpan({
      description: `GET ${RESEND_URL}`,
      data: { 'url.full': RESEND_URL, 'http.response.status_code': 404 },
    })
    expect(JSON.stringify(out)).not.toContain('reader@example.test')
    expect(out.data?.['http.response.status_code']).toBe(404)
  })
})

describe('email redaction, the rest (#409)', () => {
  it('leaves package names and versions alone', () => {
    for (const text of [
      '@sentry/nextjs',
      'node_modules/@scope/pkg/index.js',
      'react@18.3.1',
      'payload@3.90.0',
    ]) {
      expect(redactEmailAddresses(text)).toBe(text)
    }
  })

  it('redacts addresses nested in console breadcrumb arguments', () => {
    const out = sentryRedactBreadcrumb({
      category: 'console',
      data: { arguments: ['lookup for', { email: 'reader@example.test' }] },
    })
    expect(JSON.stringify(out)).not.toContain('reader@example.test')
  })

  it('redacts an address from a captured request body, string or parsed', () => {
    const asString = sentryRedactEventRequest({
      request: {
        url: '/api/newsletter',
        data: '{"email":"reader@example.test"}',
      },
    })
    const asObject = sentryRedactEventRequest({
      request: { data: { email: 'reader@example.test', turnstileToken: 't' } },
    })
    expect(JSON.stringify([asString, asObject])).not.toContain(
      'reader@example.test',
    )
    expect(asObject.request?.data).toEqual({
      email: '[email]',
      turnstileToken: 't',
    })
    const noRequest = { message: 'x', request: undefined }
    expect(sentryRedactEventRequest(noRequest)).toBe(noRequest)
  })
})

describe('credentials in a captured request (#510)', () => {
  it('removes them, whatever their case, and keeps the rest', () => {
    const out = sentryRedactEventRequest({
      request: {
        cookies: { 'payload-token': 'secret' },
        headers: {
          authorization: 'Bearer secret',
          Authorization: 'Bearer secret',
          Cookie: 'payload-token=secret',
          cookie: 'payload-token=secret',
          'proxy-authorization': 'Basic secret',
          'X-Vercel-Protection-Bypass': 'secret',
          'x-vercel-protection-bypass': 'secret',
          'x-clerk-auth-signature': 'secret',
          'x-clerk-auth-token': 'secret',
          'x-vercel-oidc-token': 'secret',
          'X-Vercel-Trusted-OIDC-IdP-Token': 'secret',
          'x-vercel-proxy-signature': 'secret',
          'x-vercel-sc-headers': 'secret',
          'x-vercel-ip-country': 'US',
          'user-agent': 'curl/8',
        },
        url: '/api/scheduled-publishes',
      },
    })
    expect(out.request).toEqual({
      headers: { 'user-agent': 'curl/8', 'x-vercel-ip-country': 'US' },
      url: '/api/scheduled-publishes',
    })
  })

  it('removes them from a span as well, as the SDK spells them there', () => {
    const kept = {
      'http.request.header.user_agent': 'curl/8',
      'http.request.header.x_vercel_ip_country': 'US',
      'http.response.status_code': 200,
    }
    const out = sentryRedactSpan({
      data: {
        ...kept,
        'http.request.header.authorization': 'Bearer secret',
        'http.request.header.cookie.payload_token': 'secret',
        'http.request.header.proxy_authorization': 'Basic secret',
        'http.request.header.x-vercel-protection-bypass': 'secret',
        'http.request.header.x_clerk_auth_signature': 'secret',
        'http.request.header.x_clerk_auth_token': 'secret',
        'http.request.header.x_vercel_oidc_token': 'secret',
        'http.request.header.x_vercel_trusted_oidc_idp_token': 'secret',
        'http.request.header.x_vercel_protection_bypass': 'secret',
        'http.request.header.x_vercel_proxy_signature': 'secret',
        'http.request.header.x_vercel_sc_headers': 'secret',
      },
    })
    expect(out.data).toEqual(kept)
  })
})

describe('email redaction, round 2 (#409)', () => {
  it('redacts a whole address whose local part has an apostrophe', () => {
    expect(redactEmailAddresses("alice.o'brien@example.com")).toBe('[email]')
  })

  it('replaces a container past the depth limit instead of keeping it', () => {
    const out = sentryRedactEventRequest({
      request: {
        data: { a: { b: { c: { d: { email: 'reader@example.test' } } } } },
      },
    })
    expect(JSON.stringify(out)).not.toContain('reader@example.test')
    expect(JSON.stringify(out)).toContain('[redacted]')
  })

  it('keeps an Error argument as its name, message and stack, redacted', () => {
    const error = new Error('lookup failed for reader@example.test')
    const out = sentryRedactBreadcrumb({
      category: 'console',
      data: { arguments: [error] },
    })
    const [arg] = (out.data?.arguments ?? []) as unknown as Array<
      Record<string, string>
    >
    expect(arg.name).toBe('Error')
    expect(arg.message).toBe('lookup failed for [email]')
    expect(typeof arg.stack).toBe('string')
    expect(JSON.stringify(out)).not.toContain('reader@example.test')
  })
})

describe('email redaction, PR-round stand-in (#409)', () => {
  it('redacts an address whose @ is JSON-escaped in a raw request body', () => {
    const body = '{"email":"reader\\u0040example.test"}'
    expect(JSON.parse(body)).toEqual({ email: 'reader@example.test' })
    const out = sentryRedactEventRequest({
      request: { url: '/api/newsletter', data: body },
    })
    expect(out.request?.data).toBe('{"email":"[email]"}')
    expect(redactEmailAddresses('READER\\U0040EXAMPLE.TEST')).toBe('[email]')
  })

  it('redacts a JSON body whose address is hidden by escapes anywhere', () => {
    const body = '{"email":"reader\\u0040example\\u002etest","n":1}'
    expect(JSON.parse(body).email).toBe('reader@example.test')
    const out = sentryRedactEventRequest({ request: { data: body } })
    expect(JSON.parse(out.request?.data as string)).toEqual({
      email: '[email]',
      n: 1,
    })
    // A non-JSON string body keeps the plain string path.
    const text = sentryRedactEventRequest({
      request: { data: 'email=reader%40example.test' },
    })
    expect(text.request?.data).toBe('email=[email]')
  })

  it('redacts an address that a JSON body carries as a property name', () => {
    const body = '{"reader\\u0040example\\u002etest":1,"n":2}'
    expect(Object.keys(JSON.parse(body))[0]).toBe('reader@example.test')
    const out = sentryRedactEventRequest({ request: { data: body } })
    expect(out.request?.data).not.toContain('reader')
    expect(JSON.parse(out.request?.data as string)).toEqual({
      '[email]': 1,
      n: 2,
    })
  })

  it('drops function values, so a toJSON cannot return an address later', () => {
    const out = sentryRedactBreadcrumb({
      category: 'console',
      data: { arguments: [{ toJSON: () => 'reader@example.test' }] },
    })
    expect(JSON.stringify(out)).not.toContain('reader@example.test')
  })
})

describe('email redaction, release round (#413)', () => {
  it('redacts internationalized addresses whole, plain or percent-encoded', () => {
    expect(redactEmailAddresses('reader@bücher.de')).toBe('[email]')
    expect(redactEmailAddresses('jürgen@example.de')).toBe('[email]')
    expect(redactEmailAddresses('/contacts/reader%40b%C3%BCcher.de')).toBe(
      '/contacts/[email]',
    )
    expect(redactEmailAddresses('reader@example.xn--p1ai')).toBe('[email]')
    expect(redactEmailAddresses('reader@example.भारत')).toBe('[email]')
    expect(redactEmailAddresses('reader%40example.%D1%80%D1%84')).toBe(
      '[email]',
    )
    const out = sentryRedactEventRequest({
      request: { url: '/api/newsletter', data: '{"email":"reader@bücher.de"}' },
    })
    expect(out.request?.data).toBe('{"email":"[email]"}')
  })

  it('still leaves non-addresses alone', () => {
    for (const text of ['v1.2.3 @ home', 'x@y.c', 'react@18.3.1']) {
      expect(redactEmailAddresses(text)).toBe(text)
    }
  })

  it('scans a long run with no address in linear time', () => {
    const run = 'a'.repeat(40_000)
    const started = performance.now()
    expect(redactEmailAddresses(run)).toBe(run)
    expect(redactEmailAddresses(`${run}@example.test`)).toBe('[email]')
    // Quadratic matching took about 1.1 s here; linear takes a few ms.
    expect(performance.now() - started).toBeLessThan(250)
  })

  it('scans a long run of %40 in linear time', () => {
    const run = '%40'.repeat(40_000)
    const started = performance.now()
    expect(redactEmailAddresses(run)).toBe(run)
    expect(redactEmailAddresses(`a${run}`)).toBe(`a${run}`)
    // Before labels took only %80 and up this was about 1.7 s.
    expect(performance.now() - started).toBeLessThan(250)
  })

  it('redacts an address glued to the one before it', () => {
    expect(redactEmailAddresses('?to=a@b.com%2Cc@d.com')).toBe(
      '?to=[email][email]',
    )
    expect(redactEmailAddresses('emails=a@b.com+c@d.com')).toBe(
      'emails=[email][email]',
    )
    expect(redactEmailAddresses('a@b.com%20c@d.com')).toBe('[email][email]')
    expect(redactEmailAddresses('a@b.com.c@d.com.e@f.com')).toBe(
      '[email][email][email]',
    )
  })
})

describe('deploy hook URLs never reach Sentry (#569)', () => {
  const HOOK =
    'https://api.vercel.com/v1/integrations/deploy/prj_AbC123/hookSecret9'
  const REDACTED = 'https://api.vercel.com/v1/integrations/deploy/[redacted]'

  it('replaces the project and hook ids, keeping the rest', () => {
    expect(redactDeployHookUrls(`POST ${HOOK}`)).toBe(`POST ${REDACTED}`)
    expect(redactDeployHookUrls(`${HOOK}?buildCache=false`)).toBe(
      `${REDACTED}?buildCache=false`,
    )
    expect(redactDeployHookUrls('GET https://api.vercel.com/v9/projects')).toBe(
      'GET https://api.vercel.com/v9/projects',
    )
  })

  it('redacts the outgoing fetch span: its name and every URL attribute', () => {
    const span = sentryRedactSpan({
      description: `POST ${HOOK}`,
      data: {
        url: HOOK,
        'url.full': HOOK,
        'http.url': HOOK,
        'url.path': '/v1/integrations/deploy/prj_AbC123/hookSecret9',
      },
    })

    expect(JSON.stringify(span)).not.toMatch(/hookSecret9|prj_AbC123/)
    expect(span.description).toBe(`POST ${REDACTED}`)
  })

  it('redacts the fetch breadcrumb’s url and message', () => {
    const breadcrumb = sentryRedactBreadcrumb({
      message: `POST ${HOOK} 500`,
      data: { method: 'POST', status_code: 500, url: HOOK },
    })

    expect(JSON.stringify(breadcrumb)).not.toMatch(/hookSecret9|prj_AbC123/)
    expect(breadcrumb.data?.url).toBe(REDACTED)
  })

  it('still redacts email addresses in the same text', () => {
    expect(
      sentryRedactSpan({ description: `${HOOK} for someone@example.com` })
        .description,
    ).toBe(`${REDACTED} for [email]`)
  })
})
