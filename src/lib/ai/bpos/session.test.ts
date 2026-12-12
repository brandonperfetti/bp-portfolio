// @vitest-environment node
import { generateKeyPairSync, sign } from 'node:crypto'

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import { getBposSession } from './session'

const REQUEST_ORIGIN = 'https://bpos.brandonperfetti.com'
const ISSUER = 'https://clerk.example.test'
const NOW = 1_800_000_000
const SESSION_CATEGORY = 'cl_B7d4PD111AAA'
const TEMPLATE_CATEGORY = 'cl_B7d4PD222AAA'
const KEY_ID = 'bpos-fixture-key'
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const foreignKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
}).privateKey
const config = {
  expectedIssuer: ISSUER,
  publishableKey:
    'pk_live_' + Buffer.from('clerk.example.test$').toString('base64'),
  secretKey: 'sk_live_bpos_fixture_not_a_real_key',
}

const encode = (data: object) =>
  Buffer.from(JSON.stringify(data)).toString('base64url')

function sessionToken(
  overrides: Record<string, unknown> = {},
  key = privateKey,
  category = SESSION_CATEGORY,
) {
  const header = encode({
    alg: 'RS256',
    typ: 'JWT',
    kid: KEY_ID,
    cat: category,
  })
  const claims = encode({
    azp: REQUEST_ORIGIN,
    exp: NOW + 60,
    iat: NOW - 2,
    iss: ISSUER,
    nbf: NOW - 2,
    sid: 'sess_fixture',
    sub: 'user_fixture',
    ...overrides,
  })
  const body = header + '.' + claims
  return (
    body + '.' + sign('sha256', Buffer.from(body), key).toString('base64url')
  )
}

function request(authorization?: string) {
  const headers = new Headers({
    Origin: REQUEST_ORIGIN,
    Cookie: '__session=' + sessionToken(),
  })
  if (authorization !== undefined) headers.set('Authorization', authorization)
  return new Request('https://brandonperfetti.com/api/ai/chat', {
    method: 'POST',
    headers,
  })
}

const fetchJwks = vi.hoisted(() => {
  // Clerk can capture fetch when the SDK loads. Stub it before imports.
  const stub = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', stub)
  return stub
})

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000)
  fetchJwks.mockReset()
  fetchJwks.mockImplementation(async () =>
    Response.json({
      keys: [
        {
          ...publicKey.export({ format: 'jwk' }),
          kid: KEY_ID,
          alg: 'RS256',
          use: 'sig',
        },
      ],
    }),
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('getBposSession', () => {
  it('uses Clerk’s instance keys and returns only the verified user id', async () => {
    const result = await getBposSession(
      request('bearer  ' + sessionToken()),
      REQUEST_ORIGIN,
      config,
    )
    expect(fetchJwks).toHaveBeenCalledOnce()
    const [url, options] = fetchJwks.mock.calls[0]
    expect(url).toBe('https://api.clerk.com/v1/jwks')
    expect(new Headers(options?.headers).get('Authorization')).toBe(
      'Bearer ' + config.secretKey,
    )
    expect(result).toEqual({ kind: 'authenticated', userId: 'user_fixture' })
  })

  it('ignores the cookie even when it contains a valid session', async () => {
    await expect(
      getBposSession(request(), REQUEST_ORIGIN, config),
    ).resolves.toEqual({ kind: 'anonymous' })
    expect(fetchJwks).not.toHaveBeenCalled()
  })

  it.each([
    '',
    'Bearer',
    'Bearer invalid',
    'Basic abc',
    'Bearer abc.def.ghi, Bearer jkl.mno.pqr',
  ])('rejects a malformed Authorization value %j', async (value) => {
    await expect(
      getBposSession(request(value), REQUEST_ORIGIN, config),
    ).resolves.toEqual({ kind: 'invalid' })
    expect(fetchJwks).not.toHaveBeenCalled()
  })

  it.each([
    ['expired', { exp: NOW }],
    ['not active', { nbf: NOW + 60 }],
    ['wrong issuer', { iss: 'https://clerk.foreign.test' }],
    [
      'other approved party',
      { azp: 'https://staging.bpos.brandonperfetti.com' },
    ],
    ['missing party', { azp: undefined }],
    ['pending session', { sts: 'pending' }],
    ['missing session id', { sid: undefined }],
    ['missing user id', { sub: undefined }],
  ])('rejects a signed bearer with %s', async (_name, claims) => {
    await expect(
      getBposSession(
        request('Bearer ' + sessionToken(claims)),
        REQUEST_ORIGIN,
        config,
      ),
    ).resolves.toEqual({ kind: 'invalid' })
  })

  it('rejects the wrong instance’s signing key even with the expected claims', async () => {
    await expect(
      getBposSession(
        request('Bearer ' + sessionToken({}, foreignKey)),
        REQUEST_ORIGIN,
        config,
      ),
    ).resolves.toEqual({ kind: 'invalid' })
  })

  it('rejects a JWT template signed by the expected instance even with session claims', async () => {
    const template = sessionToken({}, privateKey, TEMPLATE_CATEGORY)
    await expect(
      getBposSession(request('Bearer ' + template), REQUEST_ORIGIN, config),
    ).resolves.toEqual({ kind: 'invalid' })
  })

  it.each(['expectedIssuer', 'publishableKey', 'secretKey'] as const)(
    'rejects a bearer when %s is unconfigured',
    async (field) => {
      await expect(
        getBposSession(request('Bearer ' + sessionToken()), REQUEST_ORIGIN, {
          ...config,
          [field]: undefined,
        }),
      ).resolves.toEqual({ kind: 'invalid' })
      expect(fetchJwks).not.toHaveBeenCalled()
    },
  )
})
