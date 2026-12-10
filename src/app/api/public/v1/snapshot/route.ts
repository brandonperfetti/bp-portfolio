import { connection, NextResponse } from 'next/server'

import { getBposSnapshot } from '@/lib/bpos/snapshot'

/**
 * `GET /api/public/v1/snapshot`: the read-only projection bpOS reads at build
 * time (#568). bpOS is the macOS-style portfolio rebuild at
 * https://bpos.brandonperfetti.com.
 *
 * @remarks
 * **Versioning.** `v1` changes only additively. A breaking change ships as
 * `/api/public/v2/…` beside this route, and `v1` stays until bpOS has moved.
 * The shape and its rules live in `src/lib/bpos/projection.ts`.
 *
 * **Caching.** The data is cached by tag (`SNAPSHOT_CACHE_TAGS`), so a
 * CMS publish, unpublish or delete purges it the way it purges pages
 * (`revalidateTag(tag, { expire: 0 })`). The response itself carries no
 * shared-cache lifetime: a CDN copy would not be purged by tag and could
 * outlive the publish that #569's deploy hook rebuilds bpOS for.
 * `connection()` keeps the handler dynamic, so each request reads the
 * tag-purged data cache instead of a build-time prerender. Next runs the
 * purge after the CMS save has answered (`waitUntil`), so a read in the
 * moments between can still see the old entry; #569's deploy hook builds bpOS
 * minutes after a publish, well past that window.
 *
 * **No CORS.** bpOS fetches this server-side during its build, so the route
 * sends no `Access-Control-Allow-Origin` and browsers on other origins cannot
 * read it. Adding CORS is a separate decision (#573 covers bpOS's browser
 * calls, to Corvus only).
 */
export async function GET() {
  await connection()
  const snapshot = await getBposSnapshot()
  return NextResponse.json(snapshot, {
    headers: { 'cache-control': 'public, max-age=0, must-revalidate' },
  })
}

/**
 * `HEAD` answers like `GET` without a body.
 *
 * @remarks Next would derive `HEAD` from `GET` on its own; it is explicit so
 * the method list in {@link OPTIONS} is the whole truth.
 */
export async function HEAD() {
  const response = await GET()
  return new NextResponse(null, {
    status: response.status,
    headers: response.headers,
  })
}

/**
 * `OPTIONS` is refused.
 *
 * @remarks Next answers an unexported `OPTIONS` with `204` and an `Allow`
 * header on its own. #568 asks for a route that answers only `GET` and
 * `HEAD`, so this returns `405` with the same `Allow` list the other
 * unexported methods get.
 */
export function OPTIONS() {
  return new NextResponse(null, {
    status: 405,
    headers: { allow: 'GET, HEAD' },
  })
}
