import { NextResponse } from 'next/server'
import { getPayload } from 'payload'

import configPromise from '@payload-config'
import { ingestMediaFromUrl } from '@/lib/media/ingestMediaFromUrl'
import { isValidSecret } from '@/lib/security/timingSafeSecret'

export const maxDuration = 60

/**
 * Agent-facing media ingestion: fetch an image from an allowlisted host
 * (Cloudinary) server-side and create a Payload Media doc from it, so
 * content runs can attach hero images without a browser.
 *
 * @remarks The shell path: POST `{ secret, url, alt }` → Media doc in Blob →
 * `{ id, url, filename }`. The `ingestMedia` MCP tool is the same ingest for
 * a caller that holds only an MCP API key (#241); both run
 * `ingestMediaFromUrl`, which holds every rail. Auth here reuses
 * `CMS_REVALIDATE_SECRET` (same trust level as the revalidate route: agent
 * ops, never public). Deliberately NOT rate-limited: the secret gate already
 * restricts callers to trusted automation, and a limit here would only
 * throttle our own content runs.
 */
export async function POST(request: Request) {
  const secret = process.env.CMS_REVALIDATE_SECRET
  const body = await request.json().catch(() => ({}))

  if (!isValidSecret(body?.secret, secret)) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized' },
      { status: 401 },
    )
  }

  const result = await ingestMediaFromUrl({
    alt: body?.alt,
    getPayload: () => getPayload({ config: configPromise }),
    url: body?.url,
  })

  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: result.error,
        ...(result.media ? { media: result.media } : {}),
      },
      { status: result.status },
    )
  }

  return NextResponse.json({ ok: true, media: result.media })
}
