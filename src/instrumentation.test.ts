// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const serverConfig = vi.fn()
const captureRequestError = vi.fn()

// The real `sentry.server.config.ts` runs; its `Sentry.init` is the signal.
vi.mock('@sentry/nextjs', () => ({
  init: () => serverConfig(),
  consoleLoggingIntegration: () => ({ name: 'Console' }),
  captureRequestError: (...args: unknown[]) => captureRequestError(...args),
}))

const PROXY_MARK = Symbol.for('bp-portfolio.proxy-loaded')

/** A fresh process: module registry and the `globalThis` hand-off cleared. */
beforeEach(() => {
  vi.resetModules()
  serverConfig.mockReset()
  captureRequestError.mockReset()
  Reflect.deleteProperty(globalThis, PROXY_MARK)
  vi.stubEnv('NEXT_RUNTIME', 'nodejs')
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('CI', '')
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://public@sentry.example.test/1')
})

afterEach(() => {
  Reflect.deleteProperty(globalThis, PROXY_MARK)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('register() and the proxy (#498)', () => {
  it('loads Sentry before returning where the proxy is not loaded', async () => {
    await (await import('./instrumentation')).register()
    expect(serverConfig).toHaveBeenCalledOnce()
  })

  it('parks the load when the proxy triggered registration, and it still runs', async () => {
    const handoff = await import('@/lib/observability/deferredServerSentry')
    handoff.markProxyLoaded()
    await (await import('./instrumentation')).register()
    expect(serverConfig).not.toHaveBeenCalled()

    await handoff.takeDeferredSentry()?.()
    expect(serverConfig).toHaveBeenCalledOnce()
    expect(handoff.takeDeferredSentry()).toBeUndefined()
  })

  it('marks the process when src/proxy.ts is imported', async () => {
    await import('./proxy')
    await (await import('./instrumentation')).register()
    expect(serverConfig).not.toHaveBeenCalled()
  })

  it('initialises Sentry before reporting an error that beats the parked load', async () => {
    const order: string[] = []
    serverConfig.mockImplementation(() => order.push('init'))
    captureRequestError.mockImplementation(() => order.push('capture'))
    const { markProxyLoaded } =
      await import('@/lib/observability/deferredServerSentry')
    markProxyLoaded()
    const { onRequestError, register } = await import('./instrumentation')
    await register()
    await onRequestError(
      ...([new Error('boom'), {}, {}] as unknown as Parameters<
        typeof onRequestError
      >),
    )
    expect(order).toEqual(['init', 'capture'])
  })

  it('still reports the original error when the Sentry load fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const loadError = new Error('Sentry init failed')
    serverConfig.mockImplementation(() => {
      throw loadError
    })
    const { onRequestError } = await import('./instrumentation')
    const args = [new Error('boom'), {}, {}] as unknown as Parameters<
      typeof onRequestError
    >
    await onRequestError(...args)
    expect(captureRequestError).toHaveBeenCalledWith(...args)
    expect(logged).toHaveBeenCalledWith(expect.any(String), loadError)
  })

  it('shares the hand-off across separate bundles', async () => {
    const proxyBundle = await import('@/lib/observability/deferredServerSentry')
    proxyBundle.markProxyLoaded()
    vi.resetModules()
    const hookBundle = await import('@/lib/observability/deferredServerSentry')
    expect(hookBundle).not.toBe(proxyBundle)
    const load = async () => undefined
    expect(hookBundle.deferSentryForProxy(load)).toBe(true)
    expect(proxyBundle.takeDeferredSentry()).toBe(load)
  })

  it('reports a request error through the Sentry SDK', async () => {
    const { onRequestError } = await import('./instrumentation')
    const args = [new Error('boom'), {}, {}] as unknown as Parameters<
      typeof onRequestError
    >
    await onRequestError(...args)
    expect(captureRequestError).toHaveBeenCalledWith(...args)
  })
})
