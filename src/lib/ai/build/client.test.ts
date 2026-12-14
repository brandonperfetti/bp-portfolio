// @vitest-environment node
import { getVercelOidcToken } from '@vercel/oidc'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createBuildReader, getConfiguredBuildReader } from './client'
import activity from './fixtures/corvus-activity.v1.ok.json'
import partialActivity from './fixtures/corvus-activity.v1.partial.json'
import shipped from './fixtures/shipped.v1.json'

// Build #263/#265 wire examples pinned at 6525497e166b70eb3d7e85aa37ed86520210f8aa.
const readFrom = (value: unknown, status = 200) =>
  createBuildReader('production', 'fixture-token', async () =>
    Response.json(value, { status }),
  )

vi.mock('@vercel/oidc', () => ({ getVercelOidcToken: vi.fn() }))
const getWorkloadToken = vi.mocked(getVercelOidcToken)

beforeEach(() => {
  getWorkloadToken.mockReset()
  getWorkloadToken.mockResolvedValue('fixture-staging-identity')
})

afterEach(() => vi.useRealTimers())

describe('Build showcase reader', () => {
  it('reads the pinned shipment fixture from the fixed origin with a server credential', async () => {
    const fetcher = vi.fn(async () => Response.json(shipped))
    const reader = createBuildReader('production', 'fixture-token', fetcher)
    expect(await reader.shipped(30)).toEqual(shipped)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      new URL(
        'https://build.brandonperfetti.com/api/corvus/v1/shipped?range=30',
      ),
      expect.objectContaining({
        headers: { authorization: 'Bearer fixture-token' },
        redirect: 'error',
        cache: 'no-store',
      }),
    )
  })

  it.each([
    ['staging', 'staging.build.brandonperfetti.com', 'stage-token'],
    ['production', 'build.brandonperfetti.com', 'prod-token'],
  ])('uses only the %s host and credential', async (target, host, token) => {
    const fetcher = vi.fn(async () => Response.json(activity))
    const reader = getConfiguredBuildReader(
      {
        VERCEL_TARGET_ENV: target,
        BUILD_CORVUS_TOKEN: 'prod-token',
        BUILD_CORVUS_STAGING_TOKEN: 'stage-token',
      },
      fetcher,
    )
    expect(await reader?.activity(365)).toEqual(activity)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      new URL(`https://${host}/api/corvus/v1/activity?range=365`),
      expect.objectContaining({
        headers: {
          authorization: `Bearer ${token}`,
          ...(target === 'staging' && {
            'x-vercel-trusted-oidc-idp-token': 'fixture-staging-identity',
          }),
        },
        redirect: 'error',
      }),
    )
    expect(getWorkloadToken).toHaveBeenCalledTimes(target === 'staging' ? 1 : 0)
  })

  it('keeps the staging request local when workload identity is unavailable', async () => {
    const fetcher = vi.fn(async () => Response.json(activity))
    getWorkloadToken.mockRejectedValueOnce(new Error('identity unavailable'))
    const reader = getConfiguredBuildReader(
      {
        VERCEL_TARGET_ENV: 'staging',
        BUILD_CORVUS_STAGING_TOKEN: 'stage-token',
      },
      fetcher,
    )
    expect(await reader?.activity(365)).toEqual({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('disables cross-environment credential fallback and preview access', () => {
    const fetcher = vi.fn()
    for (const env of [
      { VERCEL_TARGET_ENV: 'staging', BUILD_CORVUS_TOKEN: 'prod-token' },
      {
        VERCEL_TARGET_ENV: 'production',
        BUILD_CORVUS_STAGING_TOKEN: 'stage-token',
      },
      {
        VERCEL_TARGET_ENV: 'preview',
        BUILD_CORVUS_TOKEN: 'prod-token',
        BUILD_CORVUS_STAGING_TOKEN: 'stage-token',
      },
      { BUILD_CORVUS_STAGING_TOKEN: 'stage-token' },
    ]) {
      expect(getConfiguredBuildReader(env, fetcher)).toBeUndefined()
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('retains real zero buckets and partial activity responses from Build fixtures', async () => {
    expect(await readFrom(activity).activity(365)).toEqual(activity)
    expect(await readFrom(partialActivity).activity(365)).toEqual(
      partialActivity,
    )
    expect(
      activity.series.releases.weeks.some((week) => week.releases === 0),
    ).toBe(true)
  })

  it('distinguishes empty success from a view being prepared', async () => {
    const preparing = { status: 'preparing', reason: 'preparing' }
    expect(await readFrom(preparing, 503).shipped(30)).toEqual(preparing)
    const empty = { ...shipped, items: [] }
    expect(await readFrom(empty).shipped(30)).toEqual(empty)
    expect(await readFrom(empty, 503).shipped(30)).toEqual({
      status: 'unavailable',
      reason: 'unreadable',
    })
  })

  it('accepts Build release links with case differences and namespaced tags', async () => {
    const namespacedTag = structuredClone(shipped)
    namespacedTag.items[0].tag = 'stable/v2.1.0'
    namespacedTag.items[0].url =
      'https://github.com/Example-Org/Corvus-Fixture-Public/releases/tag/stable/v2.1.0'
    expect(await readFrom(namespacedTag).shipped(30)).toEqual(namespacedTag)
  })

  it('rejects a release link that normalizes out of the matching path', async () => {
    const wrongPath = structuredClone(shipped)
    wrongPath.items[0].tag = 'stable/../v2.1.0'
    wrongPath.items[0].url =
      'https://github.com/example-org/corvus-fixture-public/releases/tag/stable/../v2.1.0'
    expect(await readFrom(wrongPath).shipped(30)).toEqual({
      status: 'unavailable',
      reason: 'unreadable',
    })
  })

  it('rejects private-row identifiers and unrelated public links', async () => {
    const privateLink = structuredClone(shipped)
    privateLink.items[1].url =
      'https://github.com/example-org/corvus-fixture-private/pull/42'
    const wrongPublicLink = structuredClone(shipped)
    wrongPublicLink.items[0].url = 'https://other.example/releases/tag/v2.1.0'
    const privateRepository = structuredClone(shipped)
    privateRepository.items[1].repository.fullName =
      'example-org/corvus-fixture-private'
    for (const invalid of [privateLink, wrongPublicLink, privateRepository]) {
      expect(await readFrom(invalid).shipped(30)).toEqual({
        status: 'unavailable',
        reason: 'unreadable',
      })
    }
  })

  it('rejects a missing week, an incorrect window and mislabelled current data', async () => {
    const gap = structuredClone(activity)
    gap.series.releases.weeks.splice(1, 1)
    const current = structuredClone(activity)
    current.series.pullRequests.weeks.at(-1)!.current = false
    for (const [value, range] of [
      [gap, 365],
      [current, 365],
      [activity, 90],
    ] as const) {
      expect(await readFrom(value).activity(range)).toEqual({
        status: 'unavailable',
        reason: 'unreadable',
      })
    }
  })

  it('rejects a window with the wrong duration before constructing calendar buckets', async () => {
    const invalid = structuredClone(activity)
    invalid.window.end = '2026-12-09'
    const buildCalendarDate = vi.spyOn(Date.prototype, 'toISOString')
    try {
      expect(await readFrom(invalid).activity(365)).toEqual({
        status: 'unavailable',
        reason: 'unreadable',
      })
      expect(buildCalendarDate).not.toHaveBeenCalled()
    } finally {
      buildCalendarDate.mockRestore()
    }
  })

  it('does no network work for missing credentials or unsupported windows', async () => {
    const fetcher = vi.fn(async () => Response.json(shipped))
    expect(
      await createBuildReader('production', undefined, fetcher).shipped(30),
    ).toEqual({
      status: 'unavailable',
      reason: 'not-configured',
    })
    expect(
      await createBuildReader('production', 'fixture-token', fetcher).shipped(
        365,
      ),
    ).toEqual({
      status: 'unavailable',
      reason: 'invalid-range',
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('bounds a stalled read and aborts the outbound request', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | null | undefined
    const fetcher: typeof fetch = async (_url, init) => {
      signal = init?.signal
      return new Promise<Response>(() => {})
    }
    const result = createBuildReader(
      'production',
      'fixture-token',
      fetcher,
    ).shipped(30)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toEqual({ status: 'unavailable', reason: 'timeout' })
    expect(signal?.aborted).toBe(true)
  })

  it('bounds a streamed response independently of the claimed size', async () => {
    const response = new Response(
      JSON.stringify(shipped) + ' '.repeat(64 * 1024),
      {
        headers: { 'content-length': '800' },
      },
    )
    const reader = createBuildReader(
      'production',
      'fixture-token',
      async () => response,
    )
    expect(await reader.shipped(30)).toEqual({
      status: 'unavailable',
      reason: 'unreadable',
    })
  })

  it('returns a fixed code without decoding an upstream error body', async () => {
    const fetcher = async () =>
      new Response('upstream error details', { status: 429 })
    expect(
      await createBuildReader('production', 'fixture-token', fetcher).shipped(
        30,
      ),
    ).toEqual({
      status: 'unavailable',
      reason: 'throttled',
    })
  })
})
