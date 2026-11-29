/**
 * Lets `src/proxy.ts` answer its first request before the server Sentry SDK
 * loads (#498).
 *
 * @remarks
 * Next runs `instrumentation.ts`'s `register()` inside the proxy's **first
 * request** and waits for it, so on a cold proxy the visitor waits for the
 * whole SDK. On Vercel the proxy is its own function; a page function or the
 * `next start` / `next dev` process registers before (or without) loading
 * `src/proxy.ts`, so there the mark below is absent and Sentry loads exactly
 * as it did.
 *
 * The state lives on `globalThis` under `Symbol.for` keys because the proxy
 * and the instrumentation hook are separate bundles with separate module
 * instances. This file imports nothing, so neither bundle grows.
 */
const PROXY_MARK = Symbol.for('bp-portfolio.proxy-loaded')
const PENDING_LOAD = Symbol.for('bp-portfolio.deferred-sentry')

type SentryGlobal = {
  [PROXY_MARK]?: boolean
  [PENDING_LOAD]?: () => Promise<unknown>
}

const store = globalThis as SentryGlobal

/** Records that `src/proxy.ts` was loaded before instrumentation registered. */
export function markProxyLoaded(): void {
  store[PROXY_MARK] = true
}

/**
 * Parks the SDK load when the proxy is what triggered registration.
 *
 * @returns `true` when the load was parked for {@link takeDeferredSentry};
 *   `false` when the caller must load Sentry itself, now.
 */
export function deferSentryForProxy(load: () => Promise<unknown>): boolean {
  if (!store[PROXY_MARK]) return false
  store[PENDING_LOAD] = load
  return true
}

/**
 * Hands over the parked load, once.
 *
 * @returns the load to run after the response, or `undefined` when nothing is
 *   parked (every request but a cold proxy's first).
 */
export function takeDeferredSentry(): (() => Promise<unknown>) | undefined {
  const load = store[PENDING_LOAD]
  store[PENDING_LOAD] = undefined
  return load
}
