import { getVercelOidcToken } from '@vercel/oidc'
import type * as z from 'zod'

import { createDeadline, withDeadline } from '@/lib/ai/withDeadline'

import {
  activityRange,
  activityResponse,
  shippedRange,
  shippedResponse,
} from './contract'

const buildOrigins = {
  production: 'https://build.brandonperfetti.com',
  staging: 'https://staging.build.brandonperfetti.com',
} as const
const readTimeoutMs = 3_000
const responseLimit = 64 * 1024

const unreadable = { status: 'unavailable', reason: 'unreadable' } as const
const timeout = { status: 'unavailable', reason: 'timeout' } as const
const notConfigured = {
  status: 'unavailable',
  reason: 'not-configured',
} as const
const invalidRange = { status: 'unavailable', reason: 'invalid-range' } as const

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  let done = false
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) {
        done = true
        return JSON.parse(text + decoder.decode())
      }
      bytes += result.value.byteLength
      if (bytes > responseLimit) return undefined
      text += decoder.decode(result.value, { stream: true })
    }
  } finally {
    if (!done) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * A bounded read of Build's public showcase projection from the server.
 *
 * The deployment selects a fixed host and the caller supplies its server-only
 * credential. Protected staging also receives the request's short-lived
 * Vercel workload identity. Redirects cannot pass either credential to
 * another origin. Errors crossing this boundary use fixed codes.
 */
export function createBuildReader(
  target: keyof typeof buildOrigins,
  token: string | undefined,
  fetcher = fetch,
) {
  async function read<
    Result extends
      | { status: 'ok'; window: { rangeDays: number } }
      | { status: 'preparing' | 'unavailable' },
  >(
    endpoint: 'shipped' | 'activity',
    range: number,
    rangeSchema: z.ZodType<number>,
    responseSchema: z.ZodType<Result>,
    requestSignal?: AbortSignal,
  ) {
    if (!rangeSchema.safeParse(range).success) return invalidRange
    if (!token) return notConfigured
    const deadline = createDeadline(readTimeoutMs)
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, deadline.signal])
      : deadline.signal
    const url = new URL(`/api/corvus/v1/${endpoint}`, buildOrigins[target])
    url.searchParams.set('range', String(range))
    try {
      const readResponse = async () => {
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
        }
        if (target === 'staging') {
          headers['x-vercel-trusted-oidc-idp-token'] =
            await getVercelOidcToken()
          signal.throwIfAborted()
        }
        const response = await fetcher(url, {
          headers,
          cache: 'no-store',
          redirect: 'error',
          signal,
        })
        if (!response.ok && response.status !== 503) {
          void response.body?.cancel().catch(() => {})
          if (response.status === 401)
            return { status: 'unavailable', reason: 'unauthorized' } as const
          if (response.status === 429)
            return { status: 'unavailable', reason: 'throttled' } as const
          return unreadable
        }
        // Build sends preparing and typed snapshot failures with HTTP 503.
        const parsed = responseSchema.safeParse(await readJson(response))
        if (!parsed.success) return unreadable
        if (
          parsed.data.status === 'ok' &&
          (!response.ok || parsed.data.window.rangeDays !== range)
        )
          return unreadable
        return parsed.data
      }
      signal.throwIfAborted()
      return await withDeadline(readResponse(), signal)
    } catch {
      return deadline.signal.aborted ? timeout : unreadable
    } finally {
      deadline.done()
    }
  }

  return {
    sourceUrl: (view: 'shipped' | 'activity', range: number) =>
      `${buildOrigins[target]}${view === 'activity' ? '/dashboard/activity' : '/dashboard'}?range=${range}`,
    shipped: (range: number, signal?: AbortSignal) =>
      read('shipped', range, shippedRange, shippedResponse, signal),
    activity: (range: number, signal?: AbortSignal) =>
      read('activity', range, activityRange, activityResponse, signal),
  }
}

/** Enable Build reads only on a deployed target with its own credential. */
export function getConfiguredBuildReader(
  env: Record<string, string | undefined> = process.env,
  fetcher = fetch,
) {
  const target = env.VERCEL_TARGET_ENV
  if (target !== 'staging' && target !== 'production') return undefined
  const token =
    target === 'staging'
      ? env.BUILD_CORVUS_STAGING_TOKEN
      : env.BUILD_CORVUS_TOKEN
  return token ? createBuildReader(target, token, fetcher) : undefined
}
