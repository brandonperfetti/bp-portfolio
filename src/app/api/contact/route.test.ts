import { createHmac } from 'node:crypto'

import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Contact form against a limiter outage (#390). Unlike the chat route's
 * suite, the real `@/lib/security/limiter` runs here: only the Upstash
 * client, Resend, Sentry and the request guardrails are faked, so the
 * `s.map is not a function` TypeError travels the same path it did on
 * staging — out of `Ratelimit.limit`, through `checkChatLimits`, into the
 * route.
 */

const limitMock = vi.fn()
vi.mock('@upstash/ratelimit', () => {
  class Ratelimit {
    static slidingWindow = vi.fn(() => 'sliding')
    static fixedWindow = vi.fn(() => 'fixed')
    limit = (...args: unknown[]) => limitMock(...args)
  }
  return { Ratelimit }
})
vi.mock('@upstash/redis', () => ({
  Redis: { fromEnv: vi.fn(() => ({})) },
}))

const sendMock = vi.fn()
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: (...args: unknown[]) => sendMock(...args) }
  },
}))

vi.mock('@/lib/email/captureContact', () => ({
  captureContact: vi.fn(),
}))

const captureExceptionMock = vi.fn()
vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...args),
}))

const CLIENT_IP = '198.51.100.7'
const RATE_PER_MINUTE = 5
const TEST_PAYLOAD_SECRET = 'test-payload-secret'

/**
 * The key the route must use, computed here rather than through
 * `anonIpKeyDigest`, so a digest that quietly became the identity would fail.
 */
const EXPECTED_LIMITER_KEY = `contact:${createHmac(
  'sha256',
  TEST_PAYLOAD_SECRET,
)
  .update(CLIENT_IP)
  .digest('hex')
  .slice(0, 32)}`

const turnstileMock = vi.fn(async (_args: { token: string; ip: string }) => ({
  required: false,
  ok: true,
}))

const isAllowedRequestSourceMock = vi.fn((_req: Request) => true)

vi.mock('@/lib/security/guardrails', () => ({
  getRequestClientIp: () => CLIENT_IP,
  getSecurityLimits: () => ({ mailingListRatePerMinute: RATE_PER_MINUTE }),
  isAllowedRequestSource: (req: Request) => isAllowedRequestSourceMock(req),
  verifyRequestTurnstileToken: (args: { token: string; ip: string }) =>
    turnstileMock(args),
  applyRateLimit: vi.fn(),
  applyDailyQuota: vi.fn(),
}))

const validBody = {
  fullname: 'Ada Lovelace',
  email: 'ada@example.test',
  subject: 'Hello',
  message: 'A note.',
}

const makeRequest = () =>
  new Request('https://example.test/api/contact', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(validBody),
  })

/** Import the route fresh, after the Upstash env is stubbed. */
const loadPost = async () => (await import('@/app/api/contact/route')).POST

beforeEach(() => {
  vi.stubEnv('RESEND_API_KEY', 'test-resend-key')
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io')
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token')
  vi.stubEnv('PAYLOAD_SECRET', TEST_PAYLOAD_SECRET)
  // Unset unless a test opts in, whatever the developer's .env.local says.
  vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', undefined)
  sendMock.mockResolvedValue({ error: null })
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('POST /api/contact — limiter outage fails closed (#390)', () => {
  it('answers 503 with a clear message, sends no email, and reports once', async () => {
    // The exact staging error, with the limiter key and the raw IP echoed
    // into it the way an upstream message could: neither may reach Sentry.
    limitMock.mockRejectedValue(
      new TypeError(
        `s.map is not a function (${EXPECTED_LIMITER_KEY}, ${CLIENT_IP})`,
      ),
    )
    const POST = await loadPost()

    const res = await POST(makeRequest())

    expect(res.status).toBe(503)
    const body = (await res.json()) as { message: string }
    expect(body.message).toMatch(/temporarily unavailable/i)
    expect(body.message).toMatch(/email me directly/i)
    expect(sendMock).not.toHaveBeenCalled()

    expect(captureExceptionMock).toHaveBeenCalledTimes(1)
    const [captured, hint] = captureExceptionMock.mock.calls[0] as [
      Error & { cause?: Error },
      { tags: Record<string, string> },
    ]
    expect(captured.name).toBe('LimiterUnavailableError')
    expect(captured.message).toContain('TypeError: s.map is not a function')
    expect(hint.tags).toMatchObject({
      'limiter.surface': 'contact',
      'limiter.operation': 'checkChatLimits',
    })
    const reported = JSON.stringify([
      captured.message,
      captured.stack,
      captured.cause?.message,
      captured.cause?.stack,
    ])
    expect(reported).not.toContain(CLIENT_IP)
    expect(reported).not.toContain(
      EXPECTED_LIMITER_KEY.slice('contact:'.length),
    )
  })

  it('answers 503 when the store stalls and Ratelimit resolves a timeout as success', async () => {
    // @upstash/ratelimit's own timeout answer: success, with reason 'timeout'.
    limitMock.mockResolvedValue({
      success: true,
      limit: 0,
      remaining: 0,
      reset: 0,
      reason: 'timeout',
    })
    const POST = await loadPost()

    const res = await POST(makeRequest())

    expect(res.status).toBe(503)
    expect(sendMock).not.toHaveBeenCalled()
    expect(captureExceptionMock).toHaveBeenCalledTimes(1)
    expect(
      (captureExceptionMock.mock.calls[0]?.[0] as Error).message,
    ).toContain('timed out (minute window)')
  })

  it('still sends when the limiter is healthy, reporting nothing', async () => {
    limitMock.mockResolvedValue({ success: true, remaining: 4, reset: 0 })
    const POST = await loadPost()

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(captureExceptionMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/contact — limiter key and rate (#364)', () => {
  /**
   * A sliding-window stand-in: counts each key's calls and refuses the ones
   * past the configured rate, the way Upstash would within one window.
   */
  const countingLimiter = () => {
    const counts = new Map<string, number>()
    limitMock.mockImplementation(async (key: string) => {
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      const success = count <= RATE_PER_MINUTE
      return {
        success,
        limit: RATE_PER_MINUTE,
        remaining: Math.max(0, RATE_PER_MINUTE - count),
        reset: Date.now() + 30_000,
      }
    })
  }

  it('keys the limiter on the HMAC digest of the IP, never the raw address', async () => {
    countingLimiter()
    const POST = await loadPost()

    const res = await POST(makeRequest())

    expect(res.status).toBe(200)
    expect(limitMock).toHaveBeenCalledTimes(1)
    const [key] = limitMock.mock.calls[0] as [string]
    expect(key).toBe(EXPECTED_LIMITER_KEY)
    expect(key).not.toContain(CLIENT_IP)
    // The digest is the same helper chat's limiter keys use.
    const { anonIpKeyDigest } = await import('@/lib/security/chatGate')
    expect(key).toBe(`contact:${anonIpKeyDigest(CLIENT_IP)}`)
  })

  it('still passes the raw IP to Turnstile, which is a separate question', async () => {
    countingLimiter()
    const POST = await loadPost()

    await POST(makeRequest())

    expect(turnstileMock).toHaveBeenCalledTimes(1)
    expect(turnstileMock.mock.calls[0]?.[0]).toMatchObject({ ip: CLIENT_IP })
  })

  it('trips at the configured rate: the request past it gets 429 and sends nothing', async () => {
    countingLimiter()
    const POST = await loadPost()
    const { Ratelimit } = await import('@upstash/ratelimit')

    for (let i = 0; i < RATE_PER_MINUTE; i += 1) {
      const res = await POST(makeRequest())
      expect(res.status).toBe(200)
    }
    const over = await POST(makeRequest())

    expect(Ratelimit.slidingWindow).toHaveBeenCalledWith(
      RATE_PER_MINUTE,
      '60 s',
    )
    expect(over.status).toBe(429)
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
    expect(sendMock).toHaveBeenCalledTimes(RATE_PER_MINUTE)
    // Every call went to the one digest bucket.
    expect(new Set(limitMock.mock.calls.map(([key]) => key))).toEqual(
      new Set([EXPECTED_LIMITER_KEY]),
    )
  })
})

describe('/api/contact — bpOS cross-origin allowlist (#571)', () => {
  const BPOS = 'https://bpos.brandonperfetti.com'
  const SITE = 'https://brandonperfetti.com'

  /** A browser POST from another origin: no cookies, its Origin header. */
  const crossOrigin = (origin: string, body: object = validBody) =>
    new Request(`${SITE}/api/contact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: origin },
      body: JSON.stringify({ ...body, turnstileToken: 'fixture-token' }),
    })

  const preflight = (origin: string) =>
    new Request(`${SITE}/api/contact`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    })

  const loadRoute = async () => import('@/app/api/contact/route')

  const corsHeaders = (res: Response) =>
    [...res.headers.keys()].filter(
      (name) => name.startsWith('access-control-') || name === 'vary',
    )

  beforeEach(async () => {
    // The real source check, so "refused" means what production does.
    const actual = await vi.importActual<
      typeof import('@/lib/security/guardrails')
    >('@/lib/security/guardrails')
    isAllowedRequestSourceMock.mockImplementation(actual.isAllowedRequestSource)
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE)
    limitMock.mockResolvedValue({ success: true, remaining: 4, reset: 0 })
  })

  afterEach(() => {
    isAllowedRequestSourceMock.mockImplementation(() => true)
  })

  it('sends the mail for an allowlisted origin with a valid Turnstile token, with CORS', async () => {
    vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
    const { POST } = await loadRoute()

    const res = await POST(crossOrigin(BPOS))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ message: 'Email sent successfully.' })
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0]?.[0]).toMatchObject({
      replyTo: validBody.email,
      subject: validBody.subject,
    })
    expect(turnstileMock).toHaveBeenCalledExactlyOnceWith({
      token: 'fixture-token',
      ip: CLIENT_IP,
    })
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(BPOS)
    expect(res.headers.get('Vary')).toBe('Origin')
    expect(res.headers.has('Access-Control-Allow-Credentials')).toBe(false)
  })

  it('answers an allowlisted preflight for a JSON POST, without credentials', async () => {
    vi.stubEnv(
      'BPOS_CONTACT_ALLOWED_ORIGINS',
      `${BPOS}, https://unrelated.test`,
    )
    const { OPTIONS } = await loadRoute()

    const res = OPTIONS(preflight(BPOS))

    expect(res.status).toBe(204)
    expect(Object.fromEntries(res.headers)).toEqual({
      'access-control-allow-headers': 'Content-Type',
      'access-control-allow-methods': 'POST',
      'access-control-allow-origin': BPOS,
      vary: 'Origin',
    })
  })

  it.each([
    'https://evil.example',
    'https://staging.bpos.brandonperfetti.com',
    'https://bpos.brandonperfetti.com.evil.test',
    'http://bpos.brandonperfetti.com',
    'null',
  ])(
    'refuses a POST and a preflight from %s, with no CORS headers',
    async (origin) => {
      vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
      const { OPTIONS, POST } = await loadRoute()

      const res = await POST(crossOrigin(origin))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ message: 'Forbidden' })
      expect(corsHeaders(res)).toEqual([])
      expect(limitMock).not.toHaveBeenCalled()
      expect(sendMock).not.toHaveBeenCalled()

      const pre = OPTIONS(preflight(origin))
      expect(pre.status).toBe(204)
      expect(Object.fromEntries(pre.headers)).toEqual({
        allow: 'OPTIONS, POST',
      })
    },
  )

  it('never lets an allowlist entry outside the approved bpOS origins in', async () => {
    vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', 'https://evil.example, *')
    const { POST } = await loadRoute()

    const res = await POST(crossOrigin('https://evil.example'))

    expect(res.status).toBe(403)
    expect(corsHeaders(res)).toEqual([])
    expect(sendMock).not.toHaveBeenCalled()
  })

  describe('with the allowlist unset', () => {
    it('refuses the bpOS origin as before, with no CORS headers', async () => {
      const { POST } = await loadRoute()

      const res = await POST(crossOrigin(BPOS))

      expect(res.status).toBe(403)
      expect(corsHeaders(res)).toEqual([])
      expect(sendMock).not.toHaveBeenCalled()
    })

    it("answers OPTIONS exactly as Next's generated handler did", async () => {
      const { autoImplementMethods } =
        await import('next/dist/server/route-modules/app-route/helpers/auto-implement-methods')
      const route = await loadRoute()
      // What the route answered before it had its own OPTIONS.
      const generated = autoImplementMethods({
        POST: route.POST,
      } as never).OPTIONS(
        new NextRequest(preflight(BPOS)),
        undefined as never,
      ) as Response

      for (const origin of [BPOS, SITE]) {
        const res = route.OPTIONS(preflight(origin))
        expect(res.status).toBe(generated.status)
        expect(Object.fromEntries(res.headers)).toEqual(
          Object.fromEntries(generated.headers),
        )
        expect(res.body).toBeNull()
      }
    })

    it('answers a same-origin POST with the same headers as an allowlisted deployment does', async () => {
      const same = () =>
        new Request(`${SITE}/api/contact`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: SITE },
          body: JSON.stringify(validBody),
        })
      const unset = await (await loadRoute()).POST(same())
      vi.resetModules()
      vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
      const set = await (await loadRoute()).POST(same())

      expect(unset.status).toBe(200)
      expect(corsHeaders(unset)).toEqual([])
      expect(Object.fromEntries(set.headers)).toEqual(
        Object.fromEntries(unset.headers),
      )
    })
  })

  it('rate-limits a cross-origin request in the same per-IP bucket, with CORS on the 429', async () => {
    vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
    let count = 0
    limitMock.mockImplementation(async () => {
      count += 1
      return {
        success: count <= RATE_PER_MINUTE,
        limit: RATE_PER_MINUTE,
        remaining: Math.max(0, RATE_PER_MINUTE - count),
        reset: Date.now() + 30_000,
      }
    })
    const { POST } = await loadRoute()

    for (let i = 0; i < RATE_PER_MINUTE; i += 1) {
      expect((await POST(crossOrigin(BPOS))).status).toBe(200)
    }
    const over = await POST(crossOrigin(BPOS))

    expect(over.status).toBe(429)
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
    expect(over.headers.get('Access-Control-Allow-Origin')).toBe(BPOS)
    expect(sendMock).toHaveBeenCalledTimes(RATE_PER_MINUTE)
    expect(new Set(limitMock.mock.calls.map(([key]) => key))).toEqual(
      new Set([EXPECTED_LIMITER_KEY]),
    )
  })

  it('fails closed on a limiter outage for a cross-origin request', async () => {
    vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
    limitMock.mockRejectedValue(new TypeError('store down'))
    const { POST } = await loadRoute()

    const res = await POST(crossOrigin(BPOS))

    expect(res.status).toBe(503)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(BPOS)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('refuses a cross-origin request whose Turnstile check fails, sending nothing', async () => {
    vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
    turnstileMock.mockResolvedValueOnce({ required: true, ok: false })
    const { POST } = await loadRoute()

    const res = await POST(crossOrigin(BPOS))

    expect(res.status).toBe(403)
    expect(((await res.json()) as { message: string }).message).toMatch(
      /verification failed/i,
    )
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(BPOS)
    expect(turnstileMock).toHaveBeenCalledExactlyOnceWith({
      token: 'fixture-token',
      ip: CLIENT_IP,
    })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('still validates the body after the guards for a cross-origin request', async () => {
    vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', BPOS)
    const { POST } = await loadRoute()

    const res = await POST(crossOrigin(BPOS, { ...validBody, email: 'nope' }))

    expect(res.status).toBe(400)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(BPOS)
    expect(sendMock).not.toHaveBeenCalled()
  })
})
