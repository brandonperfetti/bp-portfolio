// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { bposPreflight, getBposOrigin, withBposCors } from './origin'

const PRODUCTION = 'https://bpos.brandonperfetti.com'
const PROOF = 'https://staging.bpos.brandonperfetti.com'
const FIXTURE = 'https://bp-os-preview.vercel.app'

function request(headers: HeadersInit) {
  return new Request('https://brandonperfetti.com/api/ai/chat', { headers })
}

describe('getBposOrigin', () => {
  it.each([PRODUCTION, PROOF, FIXTURE])(
    'selects enabled exact origin %s',
    (origin) => {
      expect(
        getBposOrigin(
          request({ Origin: origin }),
          [PRODUCTION, PROOF, FIXTURE].join(', '),
        ),
      ).toBe(origin)
    },
  )

  it.each([
    'https://macos.brandonperfetti.com',
    'https://bp-os-preview-git-branch.vercel.app',
    'https://*.vercel.app',
    'https://localhost:3000',
    'http://bpos.brandonperfetti.com',
    'https://BPOS.brandonperfetti.com',
    'https://bpos.brandonperfetti.com:443',
    'https://bpos.brandonperfetti.com/',
    'https://bpos.brandonperfetti.com.evil.test',
    'https://attacker@bpos.brandonperfetti.com',
    'null',
  ])('refuses %s even when present in the environment', (origin) => {
    expect(getBposOrigin(request({ Origin: origin }), origin)).toBeNull()
  })

  it('requires the deployment setting and the Origin header', () => {
    expect(getBposOrigin(request({ Origin: PROOF }), PRODUCTION)).toBeNull()
    expect(getBposOrigin(request({ Origin: PRODUCTION }), undefined)).toBeNull()
    expect(
      getBposOrigin(request({ Referer: PRODUCTION }), PRODUCTION),
    ).toBeNull()
  })
})

describe('bpOS CORS', () => {
  it('permits JSON POST and Authorization without credentialed CORS', () => {
    const response = bposPreflight(PRODUCTION)
    expect(response.status).toBe(204)
    expect(response.body).toBeNull()
    expect(Object.fromEntries(response.headers)).toEqual({
      'access-control-allow-headers': 'Authorization, Content-Type',
      'access-control-allow-methods': 'POST',
      'access-control-allow-origin': PRODUCTION,
      vary: 'Origin',
    })
  })

  it('keeps the POST body, status, stream headers, and existing vary fields', async () => {
    const original = new Response('stream payload', {
      status: 429,
      headers: {
        'Content-Type': 'text/event-stream',
        'Access-Control-Allow-Credentials': 'true',
        Vary: 'Accept-Encoding',
      },
    })
    const response = withBposCors(original, PROOF)
    expect(response).toBe(original)
    expect(response.status).toBe(429)
    expect(await response.text()).toBe('stream payload')
    expect(Object.fromEntries(response.headers)).toEqual({
      'access-control-allow-origin': PROOF,
      'content-type': 'text/event-stream',
      vary: 'Accept-Encoding, Origin',
    })
  })

  it.each(['Accept-Encoding, origin', '*'])(
    'preserves existing Vary: %s',
    (vary) => {
      const response = withBposCors(
        new Response(null, { headers: { Vary: vary } }),
        FIXTURE,
      )
      expect(response.headers.get('Vary')).toBe(vary)
    },
  )
})
