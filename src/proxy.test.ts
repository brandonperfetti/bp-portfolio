// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto'

import { NextRequest, type NextFetchEvent } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * #498: a cold proxy answers its first request before Sentry loads. These run
 * the real `clerkMiddleware` on a production-shaped key and compare each
 * answer with and without a parked Sentry load: what a visitor is told about
 * their session and the consent cookie must not depend on it.
 */
const after = vi.fn<(task: () => unknown) => void>()

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => unknown) => after(task),
}))

const ORIGIN = 'https://brandonperfetti.com'
const FRONTEND_API = 'clerk.example.test'
const PUBLISHABLE_KEY = `pk_live_${Buffer.from(`${FRONTEND_API}$`).toString('base64')}`
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
/** Clerk suffixes its cookies with the start of the publishable key's SHA-1. */
const SUFFIX = createHash('sha1')
  .update(PUBLISHABLE_KEY)
  .digest('base64url')
  .slice(0, 8)

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

/** A session token signed with the key the middleware is told to trust. */
function sessionToken(expiresInSeconds: number): string {
  const now = Math.floor(Date.now() / 1000)
  const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test', cat: 'cl_B7d4PD111AAA' })}.${encode(
    {
      azp: ORIGIN,
      exp: now + expiresInSeconds,
      iat: now - 120,
      nbf: now - 120,
      iss: `https://${FRONTEND_API}`,
      sid: 'sess_test',
      sub: 'user_test',
    },
  )}`
  return `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`
}

const sessionCookies = (token: string) => {
  const uat = Math.floor(Date.now() / 1000) - 300
  return [
    `__session=${token}`,
    `__session_${SUFFIX}=${token}`,
    `__client_uat=${uat}`,
    `__client_uat_${SUFFIX}=${uat}`,
  ].join('; ')
}

type Visitor = 'signed out' | 'signed in' | 'expired'

const cookieFor = (visitor: Visitor): string =>
  visitor === 'signed out'
    ? ''
    : sessionCookies(sessionToken(visitor === 'signed in' ? 600 : -60))

async function request(
  path: string,
  {
    cookie = '',
    headers = {},
    method = 'GET',
  }: { cookie?: string; headers?: object; method?: string } = {},
) {
  const { default: proxy } = await import('./proxy')
  const res = await proxy(
    new NextRequest(`${ORIGIN}${path}`, {
      method,
      headers: {
        accept: 'text/html',
        'sec-fetch-dest': 'document',
        'x-vercel-ip-country': 'FR',
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
    }),
    { waitUntil: () => undefined } as unknown as NextFetchEvent,
  )
  if (!res) throw new Error('the proxy returned no response')
  return res
}

/** Everything a page or the browser can see of the proxy's answer. */
const visible = (res: Response) => ({
  status: res.status,
  headers: [...res.headers].map(([name, value]) => [
    name,
    // The handshake and consent cookie carry the clock.
    value.replace(/Expires=[^;]+/g, 'Expires=*'),
  ]),
})

async function parkSentry(load: () => Promise<unknown>) {
  const { deferSentryForProxy } =
    await import('@/lib/observability/deferredServerSentry')
  return deferSentryForProxy(load)
}

beforeEach(() => {
  vi.resetModules()
  after.mockReset()
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
  vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', PUBLISHABLE_KEY)
  vi.stubEnv('CLERK_SECRET_KEY', 'sk_live_not-a-real-key')
  // Clerk's key set, served here: nothing in this file reaches the network.
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.endsWith('/v1/jwks')) throw new Error(`unexpected fetch: ${url}`)
    return Response.json({
      keys: [
        {
          ...publicKey.export({ format: 'jwk' }),
          alg: 'RS256',
          kid: 'ins_test',
          use: 'sig',
        },
      ],
    })
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('passes only the exact bpOS chat request to its route-owned auth', async () => {
  vi.stubEnv(
    'BPOS_CORVUS_ALLOWED_ORIGINS',
    'https://staging.bpos.brandonperfetti.com',
  )
  const headers = { Origin: 'https://staging.bpos.brandonperfetti.com' }
  const preflight = await request('/api/ai/chat', {
    method: 'OPTIONS',
    headers,
  })
  expect(preflight.headers.get('x-middleware-next')).toBe('1')
  expect(preflight.headers.get('set-cookie')).toBeNull()

  const elsewhere = await request('/api/ai/image', { method: 'POST', headers })
  expect(elsewhere.headers.get('set-cookie')).toContain(
    'cookieConsentRequired=true',
  )
})

it("lets the contact form's allowlisted bpOS request through to the route (#571)", async () => {
  vi.stubEnv('BPOS_CONTACT_ALLOWED_ORIGINS', 'https://bpos.brandonperfetti.com')
  // A browser's cross-origin fetch: no cookies, no document navigation.
  const headers = {
    Origin: 'https://bpos.brandonperfetti.com',
    accept: '*/*',
    'content-type': 'application/json',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
  }
  for (const method of ['OPTIONS', 'POST']) {
    const res = await request('/api/contact', { method, headers })
    // Clerk hands a signed-out API request on to the same route, unredirected.
    expect(res.status).toBe(200)
    expect(res.headers.has('location')).toBe(false)
    expect(res.headers.get('x-middleware-rewrite')).toBe(
      'https://brandonperfetti.com/api/contact',
    )
    expect(res.headers.get('x-clerk-auth-status')).toBe('signed-out')
  }
})

describe('src/proxy.ts on a cold first request (#498)', () => {
  const paths = [
    '/',
    '/articles/a-gated-article',
    '/account',
    '/sign-in',
    '/api/search',
    '/api/ai/chat',
    '/next/preview',
  ]
  const visitors: Visitor[] = ['signed out', 'signed in', 'expired']

  for (const path of paths) {
    for (const visitor of visitors) {
      it(`answers ${path} for a ${visitor} visitor the same with a Sentry load parked`, async () => {
        const cookie = cookieFor(visitor)
        await request(path, { cookie })
        const warm = await request(path, { cookie })

        const load = vi.fn(async () => undefined)
        expect(await parkSentry(load)).toBe(true)
        const cold = await request(path, { cookie })

        expect(visible(cold)).toEqual(visible(warm))
        expect(load).not.toHaveBeenCalled()
        expect(after).toHaveBeenCalledExactlyOnceWith(load)
      })
    }
  }

  it('still tells the pages who is signed in, signed out and expired', async () => {
    const status = async (visitor: Visitor) =>
      (
        await request('/articles/a-gated-article', {
          cookie: cookieFor(visitor),
        })
      ).headers

    expect((await status('signed out')).get('x-clerk-auth-status')).toBe(
      'signed-out',
    )
    expect(
      (await status('signed in')).get(
        'x-middleware-request-x-clerk-auth-status',
      ),
    ).toBe('signed-in')
    const expired = await request('/articles/a-gated-article', {
      cookie: cookieFor('expired'),
    })
    expect(expired.status).toBe(307)
    expect(expired.headers.get('location')).toContain(FRONTEND_API)
  })

  it('answers a POST and a bearer request the same with a Sentry load parked', async () => {
    const authorization = `Bearer ${sessionToken(600)}`
    for (const options of [
      { method: 'POST' },
      { method: 'POST', cookie: cookieFor('signed in') },
      { headers: { authorization } },
      { method: 'POST', headers: { authorization } },
    ]) {
      const warm = await request('/api/ai/chat', options)
      await parkSentry(async () => undefined)
      const cold = await request('/api/ai/chat', options)
      expect(visible(cold)).toEqual(visible(warm))
    }
  })

  it('passes the session to the page, and the handshake its cookies', async () => {
    await parkSentry(async () => undefined)
    const token = sessionToken(600)
    const signedIn = await request('/account', {
      cookie: sessionCookies(token),
    })
    const passed = signedIn.headers
    expect(passed.get('x-middleware-request-x-clerk-auth-token')).toBe(token)
    expect(passed.get('x-middleware-override-headers')?.split(',')).toEqual(
      expect.arrayContaining(['x-clerk-auth-status', 'x-clerk-auth-token']),
    )

    await parkSentry(async () => undefined)
    const expired = await request('/account', { cookie: cookieFor('expired') })
    expect(expired.headers.get('location')).toContain('/v1/client/handshake')
    expect(expired.headers.get('set-cookie')).toContain(
      '__clerk_redirect_count',
    )
  })

  it('keeps the routes it runs on', async () => {
    const { config } = await import('./proxy')
    expect(config.matcher).toEqual([
      '/((?!_next|admin|api/media|monitoring|.*\\.(?:png|jpg|jpeg|gif|webp|avif|svg|ico|css|js|txt|xml|pdf|woff2?)).*)',
      '/api/ai/:path*',
      '/api/search',
    ])
  })

  it('writes the consent cookie on a document and on a prefetch', async () => {
    for (const headers of [
      {},
      { 'next-router-prefetch': '1', rsc: '1', 'sec-fetch-dest': 'empty' },
    ]) {
      const res = await request('/articles', { headers })
      expect(res.headers.get('set-cookie')).toContain(
        'cookieConsentRequired=true',
      )
    }
  })

  it('writes the consent cookie when Clerk is not configured', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', '')
    const res = await request('/articles')
    expect(res.headers.get('set-cookie')).toContain(
      'cookieConsentRequired=true',
    )
  })

  it('hands the parked load over once', async () => {
    await request('/')
    await parkSentry(async () => undefined)
    await request('/')
    await request('/')
    expect(after).toHaveBeenCalledOnce()
  })
})
