const BPOS_ORIGINS = [
  'https://bpos.brandonperfetti.com',
  'https://staging.bpos.brandonperfetti.com',
  'https://bp-os-preview.vercel.app',
] as const

/**
 * Origins eligible for a per-surface bpOS allowlist: Corvus's
 * `BPOS_CORVUS_ALLOWED_ORIGINS` (#573) and the contact form's
 * `BPOS_CONTACT_ALLOWED_ORIGINS` (#571). Each surface reads only its own
 * setting, so enabling one never opens the other.
 */
export type BposOrigin = (typeof BPOS_ORIGINS)[number]

/**
 * Select an exact bpOS origin only when the deployment has opted it in.
 *
 * @remarks The comma-separated setting can select a subset of the approved
 * origins. A bad entry cannot authorize a new origin. The request's Origin is
 * compared verbatim so a Referer, alias, or URL normalization cannot grant CORS.
 */
export function getBposOrigin(
  request: Request,
  configuredOrigins: string | undefined,
): BposOrigin | null {
  const origin = request.headers.get('Origin')
  const enabled = configuredOrigins?.split(',').map((entry) => entry.trim())
  return (
    BPOS_ORIGINS.find(
      (candidate) => candidate === origin && enabled?.includes(candidate),
    ) ?? null
  )
}

/**
 * Add bpOS CORS to a route-owned, mutable response while preserving other
 * cache variation and streaming headers.
 */
export function withBposCors(response: Response, origin: BposOrigin): Response {
  response.headers.set('Access-Control-Allow-Origin', origin)
  response.headers.delete('Access-Control-Allow-Credentials')
  const vary = response.headers
    .get('Vary')
    ?.toLowerCase()
    .split(',')
    .map((value) => value.trim())
  if (!vary?.includes('origin') && !vary?.includes('*')) {
    response.headers.append('Vary', 'Origin')
  }
  return response
}

/** Let the approved caller send a JSON chat request with a Clerk bearer. */
export function bposPreflight(origin: BposOrigin): Response {
  return withBposCors(
    new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      },
    }),
    origin,
  )
}
