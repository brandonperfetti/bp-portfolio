import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SENTRY_SESSION_ID_STORAGE_KEY } from '@/lib/observability/sessionId'

/**
 * #213 / #168: what the browser entrypoint hands to `Sentry.setUser`, and
 * when it hands it over at all. `@sentry/nextjs` is mocked wholesale — the
 * subject is this repo's wiring, not the SDK.
 */

const init = vi.fn<(options: Record<string, unknown>) => unknown>()
const setUser = vi.fn<(user: unknown) => void>()

vi.mock('@sentry/nextjs', () => ({
  init: (options: Record<string, unknown>) => init(options),
  setUser: (user: unknown) => setUser(user),
  consoleLoggingIntegration: () => ({ name: 'Console' }),
  captureRouterTransitionStart: () => undefined,
}))

// Every test here re-imports the entrypoint, and the entrypoint wraps
// `window.history` for the page's lifetime with nothing to unwrap it. Left
// real, each import would stack another guard layer (and another `popstate`
// listener) on the one before (#305). The guard is not this file's subject —
// `instrumentation-client.history.test.ts` covers it against a real
// `History` — so it is replaced with a spy and `window.history` stays native.
const installHistoryWriteGuard = vi.fn()

vi.mock('@/lib/history/historyWriteGuard', () => ({
  installHistoryWriteGuard: (...args: unknown[]) =>
    installHistoryWriteGuard(...args),
}))

const DSN = 'https://public@o1.ingest.sentry.io/1'
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Deployed shape, so `decision.init` is true via a DSN. */
function stubProduction() {
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
  vi.stubEnv('SENTRY_ENVIRONMENT', '')
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', 'production')
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', DSN)
  vi.stubEnv('SENTRY_DSN', '')
  vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
  vi.stubEnv('SENTRY_SPOTLIGHT', '')
}

function stubUserAgent(value: string) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(value)
}

beforeEach(() => {
  vi.resetModules()
  init.mockClear()
  setUser.mockClear()
  installHistoryWriteGuard.mockClear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('instrumentation-client: distinct-session id (#213)', () => {
  it('sets a v4-UUID user id and NOTHING else — no email, username or ip_address (#168)', async () => {
    stubProduction()
    stubUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140')
    await import('./instrumentation-client')

    expect(setUser).toHaveBeenCalledTimes(1)
    const user = setUser.mock.calls[0]![0] as Record<string, unknown>
    expect(Object.keys(user)).toEqual(['id'])
    expect(user.id).toMatch(UUID_V4)
    // The #168 fence, stated as an assertion rather than a comment.
    for (const field of [
      'email',
      'username',
      'ip_address',
      'segment',
      'name',
    ]) {
      expect(user).not.toHaveProperty(field)
    }
  })

  it('persists the id in sessionStorage so two errors from one tab are one session', async () => {
    stubProduction()
    stubUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140')
    await import('./instrumentation-client')
    const first = (setUser.mock.calls[0]![0] as { id: string }).id
    expect(sessionStorage.getItem(SENTRY_SESSION_ID_STORAGE_KEY)).toBe(first)

    // A second page load in the same tab re-runs this module; the id must
    // not be reminted.
    vi.resetModules()
    setUser.mockClear()
    await import('./instrumentation-client')
    expect((setUser.mock.calls[0]![0] as { id: string }).id).toBe(first)
  })

  it('never sets a user when Sentry does not initialise — a Spotlight-less local run writes nothing to a developer’s storage', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_ENVIRONMENT', '')
    vi.stubEnv('SENTRY_ENVIRONMENT', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_VERCEL_ENV', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '')
    vi.stubEnv('SENTRY_DSN', '')
    vi.stubEnv('NEXT_PUBLIC_SENTRY_SPOTLIGHT', '')
    vi.stubEnv('SENTRY_SPOTLIGHT', '')
    await import('./instrumentation-client')

    expect(init).not.toHaveBeenCalled()
    expect(setUser).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(SENTRY_SESSION_ID_STORAGE_KEY)).toBeNull()
  })

  it('a bot user-agent mints no id at all, so a dropped event cannot inflate the session count (#98)', async () => {
    // `beforeSend` already returns null for these, and a dropped event
    // never reaches Sentry — so it is never counted. Gating the id on the
    // same check makes that structural rather than incidental: a crawler
    // leaves nothing behind in storage either.
    stubProduction()
    stubUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1)')
    await import('./instrumentation-client')

    expect(init).toHaveBeenCalledTimes(1)
    expect(setUser).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(SENTRY_SESSION_ID_STORAGE_KEY)).toBeNull()

    // And the event itself is still dropped, unchanged by #213.
    const beforeSend = init.mock.calls[0]![0].beforeSend as (
      event: unknown,
    ) => unknown
    expect(beforeSend({})).toBeNull()
  })
})

describe('instrumentation-client: email redaction (#480)', () => {
  it('redacts addresses from outgoing errors, transactions, breadcrumbs, spans and logs', async () => {
    stubProduction()
    stubUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140')
    await import('./instrumentation-client')

    const options = init.mock
      .calls[0]![0] as import('@sentry/nextjs').BrowserOptions
    const email = 'example+test@example.com'
    const url = 'https://example.test/?email=example+test%40example.com'
    const request = { url }

    const event = options.beforeSend!(
      {
        type: undefined,
        request,
        message: `Failed for ${email}`,
        exception: { values: [{ type: 'Error', value: email }] },
      },
      {},
    )
    expect(event).toMatchObject({
      request: { url: 'https://example.test/?email=[email]' },
      message: 'Failed for [email]',
      exception: { values: [{ type: 'Error', value: '[email]' }] },
    })

    expect(
      options.beforeSendTransaction!(
        {
          type: 'transaction',
          transaction: url,
          request,
          sdkProcessingMetadata: {
            dynamicSamplingContext: { transaction: url, trace_id: 'trace' },
          },
        },
        {},
      ),
    ).toMatchObject({
      transaction: 'https://example.test/?email=[email]',
      sdkProcessingMetadata: {
        dynamicSamplingContext: {
          transaction: 'https://example.test/?email=[email]',
          trace_id: 'trace',
        },
      },
      request: { url: 'https://example.test/?email=[email]' },
    })

    expect(
      options.beforeBreadcrumb!({ message: email, data: { to: url } }),
    ).toEqual({
      message: '[email]',
      data: { to: 'https://example.test/?email=[email]' },
    })

    expect(
      options.beforeSendSpan!({
        trace_id: 'trace',
        span_id: 'span',
        start_timestamp: 1,
        description: url,
        data: { recipient: email },
      }),
    ).toMatchObject({
      trace_id: 'trace',
      span_id: 'span',
      start_timestamp: 1,
      description: 'https://example.test/?email=[email]',
      data: { recipient: '[email]' },
    })

    expect(
      options.beforeSendLog!({
        level: 'warn',
        message: `react@18.3.1 reported ${email}`,
        attributes: { 'sentry.message.parameter.0': email, attempt: 2 },
      }),
    ).toEqual({
      level: 'warn',
      message: 'react@18.3.1 reported [email]',
      attributes: { 'sentry.message.parameter.0': '[email]', attempt: 2 },
    })
  })
  it('redacts the fields of an error the SDK fills itself, frames and numbers intact', async () => {
    stubProduction()
    stubUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140')
    await import('./instrumentation-client')

    const options = init.mock
      .calls[0]![0] as import('@sentry/nextjs').BrowserOptions
    const email = 'example+test@example.com'
    const page = 'app:///now?email=example+test%40example.com'
    const redactedPage = 'app:///now?email=[email]'
    const chunk = 'app:///_next/static/chunks/react@18.3.1/index.js'

    expect(
      options.beforeSend!(
        {
          type: undefined,
          // An unhandled rejection of a plain object lands in `extra`.
          extra: {
            __serialized__: {
              recipient: email,
              attempt: 2,
              nested: { inner: { to: email, deep: '[Object]' } },
            },
            arguments: [email, 3],
          },
          exception: {
            values: [
              {
                type: email,
                value: 'boom',
                mechanism: {
                  type: 'auto.browser.browserapierrors.setTimeout',
                  handled: false,
                  data: { handler: email },
                },
                stacktrace: {
                  frames_omitted: [1, 2],
                  frames: [
                    {
                      filename: page,
                      abs_path: page,
                      function: '?',
                      in_app: true,
                      lineno: 3,
                      colno: 4,
                    },
                    {
                      filename: chunk,
                      function: email,
                      lineno: 1,
                      colno: 20,
                    },
                  ],
                },
              },
              { type: 'Error', value: 'no stack' },
            ],
          },
          debug_meta: {
            images: [
              { type: 'sourcemap', code_file: page, debug_id: 'debug-id' },
            ],
          },
        },
        {},
      ),
    ).toEqual({
      type: undefined,
      extra: {
        __serialized__: {
          recipient: '[email]',
          attempt: 2,
          nested: { inner: { to: '[email]', deep: '[Object]' } },
        },
        arguments: ['[email]', 3],
      },
      exception: {
        values: [
          {
            type: '[email]',
            value: 'boom',
            mechanism: {
              type: 'auto.browser.browserapierrors.setTimeout',
              handled: false,
              data: { handler: '[email]' },
            },
            stacktrace: {
              frames_omitted: [1, 2],
              frames: [
                {
                  filename: redactedPage,
                  abs_path: redactedPage,
                  function: '?',
                  in_app: true,
                  lineno: 3,
                  colno: 4,
                },
                {
                  filename: chunk,
                  function: '[email]',
                  lineno: 1,
                  colno: 20,
                },
              ],
            },
          },
          { type: 'Error', value: 'no stack' },
        ],
      },
      debug_meta: {
        images: [
          { type: 'sourcemap', code_file: redactedPage, debug_id: 'debug-id' },
        ],
      },
    })
  })

  it('redacts the transaction name in the trace header of a standalone span', async () => {
    const on =
      vi.fn<(hook: string, callback: (value: unknown) => void) => void>()
    init.mockReturnValueOnce({ on })
    stubProduction()
    stubUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140')
    await import('./instrumentation-client')

    const createDsc = on.mock.calls.find(([hook]) => hook === 'createDsc')![1]
    const named = {
      transaction: 'button[title="example+test@example.com"]',
      trace_id: 'trace',
    }
    createDsc(named)
    expect(named).toEqual({
      transaction: 'button[title="[email]"]',
      trace_id: 'trace',
    })

    const unnamed = { trace_id: 'trace' }
    createDsc(unnamed)
    expect(unnamed).toEqual({ trace_id: 'trace' })
  })
})
