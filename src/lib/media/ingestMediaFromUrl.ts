import type { Payload } from 'payload'
import sharp from 'sharp'

import type { Media } from '@/payload-types'

/**
 * Hosts an ingest may fetch from (SSRF guard).
 *
 * @remarks Widen only for hosts we control. Cloudinary shares this host
 * across accounts, so ingest also checks the account path segment.
 */
export const INGEST_ALLOWED_SOURCE_HOSTS: ReadonlySet<string> = new Set([
  'res.cloudinary.com',
])

// The cover workflow uses the same public Cloudinary cloud in every environment.
const INGEST_CLOUD_NAME = 'dgwdyrmsn'

/**
 * Largest source accepted: 12 MB.
 *
 * @remarks Enforced here only. The Media collection sets no size limit of its
 * own; the figure matches the SEO plugin's meta-image guidance.
 */
export const INGEST_MAX_BYTES = 12 * 1024 * 1024

/**
 * Longest an ingest waits for the source, headers and body together: 30 s.
 *
 * @remarks The MCP endpoint runs in Payload's generated catch-all route, which
 * sets no `maxDuration`, so without this a slow source would hold a tool call
 * open until the platform's own limit (#241).
 */
export const INGEST_FETCH_TIMEOUT_MS = 30_000

/** The raster types an ingest stores, each one the Media collection accepts. */
export type RasterImageType =
  'image/avif' | 'image/gif' | 'image/jpeg' | 'image/png' | 'image/webp'

/** What an ingest answers: the stored row's handles, or a refusal. */
export type IngestMediaResult =
  | {
      media: {
        filename: Media['filename']
        id: Media['id']
        url: Media['url']
      }
      ok: true
    }
  | {
      error: string
      /** Set when the row was created but could not be read back. */
      media?: { id: Media['id'] }
      ok: false
      /** The HTTP status the ingest route answers with. */
      status: 400 | 413 | 415 | 422 | 500 | 502 | 504
    }

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const startsWithBytes = (
  bytes: Uint8Array,
  signature: readonly number[],
  offset = 0,
): boolean =>
  bytes.byteLength >= offset + signature.length &&
  signature.every((byte, index) => bytes[offset + index] === byte)

const ascii = (bytes: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...bytes.subarray(start, end))

/**
 * Name the raster type a file's leading bytes declare, or `null`.
 *
 * @remarks The source's `Content-Type` is a claim by the server. Payload
 * re-detects the type from the bytes and stores what it finds, and the Media
 * collection also accepts SVG (which can carry script) and PDF. So a check on
 * the header alone lets those in under a raster label. This reads the
 * signature instead: PNG, JPEG, GIF, WebP (`RIFF…WEBP`) and AVIF (an ISO
 * `ftyp` box naming the `avif` or `avis` brand).
 *
 * @param bytes - The file bytes, including the complete file-type box for AVIF.
 */
export const sniffRasterImageType = (
  bytes: Uint8Array,
): RasterImageType | null => {
  if (startsWithBytes(bytes, PNG_SIGNATURE)) return 'image/png'
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (bytes.byteLength >= 6) {
    const head = ascii(bytes, 0, 6)
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (
    bytes.byteLength >= 12 &&
    ascii(bytes, 0, 4) === 'RIFF' &&
    ascii(bytes, 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  if (bytes.byteLength >= 16 && ascii(bytes, 4, 8) === 'ftyp') {
    // Box size (big-endian), then `ftyp`, the major brand, a 4-byte minor
    // version, then the compatible brands to the end of the box.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const boxEnd = view.getUint32(0)
    if (boxEnd < 16 || boxEnd > bytes.byteLength || boxEnd % 4 !== 0) {
      return null
    }
    const brands = [ascii(bytes, 8, 12)]
    for (let at = 16; at < Math.min(boxEnd, 256); at += 4) {
      brands.push(ascii(bytes, at, at + 4))
    }
    if (brands.includes('avif') || brands.includes('avis')) return 'image/avif'
  }
  return null
}

const hasAvifMetadata = async (buffer: Buffer): Promise<boolean> => {
  // A compatible brand identifies the container. Confirm the image codec
  // with the same image library Media uses before handing it to Payload.
  try {
    const { format, compression } = await sharp(buffer).metadata()
    return format === 'heif' && compression === 'av1'
  } catch {
    return false
  }
}

/**
 * Derive the requested filename from a source URL path, e.g.
 * `.../bp-portfolio/images/articles/my-post/cover-B.png` →
 * `my-post-cover-B.png`.
 *
 * @remarks Only the name asked for. The Blob store appends a random suffix
 * (#452), so the stored name comes from the row read back after the create.
 */
export const filenameFromUrl = (url: URL): string => {
  const segments = url.pathname.split('/').filter(Boolean)
  const tail = segments.slice(-2).join('-') || 'ingested-image'
  return tail.replace(/[^a-zA-Z0-9._-]/g, '-')
}

/**
 * Read a response body to the end, stopping as soon as it passes the cap.
 *
 * @remarks Returns `null` on overflow and cancels the source, so a response
 * with no declared length is never buffered past the cap.
 */
const readBounded = async (
  source: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Buffer | null> => {
  if (!source) return Buffer.alloc(0)
  const reader = source.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks, received)
    received += value.byteLength
    if (received > maxBytes) {
      await reader.cancel('media ingest size cap').catch(() => {})
      return null
    }
    chunks.push(value)
  }
}

const refuse = (
  status: Extract<IngestMediaResult, { ok: false }>['status'],
  error: string,
): IngestMediaResult => ({ error, ok: false, status })

/**
 * Fetch an image from BP Portfolio's Cloudinary cloud and create a Media row.
 *
 * @remarks The one guarded path a URL takes into Media, shared by
 * `POST /api/media/ingest` (shared secret) and the `ingestMedia` MCP tool
 * (per-key grant, #241). The caller authenticates; this function does not.
 * Refusals carry bounded response metadata or a Media id where applicable.
 * Upstream and database exception messages stay out of the response.
 *
 * The rails, in order: `alt` present; an `https:` URL on an allowlisted host
 * with the configured cloud name as its first path segment;
 * a fetch that refuses redirects and is bounded in time; a 2xx answer; a
 * raster `image/*` content type; a declared length within the cap; a body
 * read that stops at the cap; bytes whose signature is a raster type.
 * AVIF also requires readable AV1 image metadata. Then one
 * `payload.create`, and a read-back of the row as stored.
 *
 * Takes only types from `payload`, and looks `fetch` up at call time: the
 * route's test replaces the `payload` module and stubs `fetch` per case.
 *
 * @param args - `url`: the source, as the caller sent it. `alt`: alt text,
 * required as on every Media row. `getPayload`: resolves the Payload
 * instance, and is called only once the source has passed every rail.
 */
export const ingestMediaFromUrl = async ({
  alt: rawAlt,
  getPayload,
  url,
}: {
  alt: unknown
  getPayload: () => Payload | Promise<Payload>
  url: unknown
}): Promise<IngestMediaResult> => {
  const alt = typeof rawAlt === 'string' ? rawAlt.trim() : ''
  if (!alt) return refuse(400, 'alt is required')

  let sourceUrl: URL
  try {
    sourceUrl = new URL(String(url ?? ''))
  } catch {
    return refuse(400, 'url is not a valid URL')
  }

  if (
    sourceUrl.protocol !== 'https:' ||
    !INGEST_ALLOWED_SOURCE_HOSTS.has(sourceUrl.host)
  ) {
    return refuse(
      400,
      `url host must be one of: ${[...INGEST_ALLOWED_SOURCE_HOSTS].join(', ')}`,
    )
  }

  if (!sourceUrl.pathname.startsWith(`/${INGEST_CLOUD_NAME}/`)) {
    return refuse(400, 'url must use the BP Portfolio Cloudinary account')
  }

  const timeout = AbortSignal.timeout(INGEST_FETCH_TIMEOUT_MS)
  const timedOut = () =>
    refuse(
      504,
      `source fetch timed out after ${INGEST_FETCH_TIMEOUT_MS / 1000} seconds`,
    )

  // redirect: 'error' — the https+allowlist check above runs on the FIRST
  // hop only, so following redirects would let a 3xx from the allowlisted
  // host land anywhere (second-pass review 2026-08-10, finding N2).
  // Cloudinary delivery URLs serve directly; a redirect here is always
  // unexpected and rejecting it keeps the SSRF allowlist airtight.
  let upstream: Response
  try {
    upstream = await fetch(sourceUrl, { redirect: 'error', signal: timeout })
  } catch {
    if (timeout.aborted) return timedOut()
    return refuse(502, 'source fetch failed (network error or redirect)')
  }
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {})
    return refuse(502, `source fetch failed: ${upstream.status}`)
  }

  const claimedType = (upstream.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  // svg+xml passes an `image/*` prefix check but can carry scripts, and
  // an ingest is for raster covers — reject it outright (N4).
  if (!claimedType.startsWith('image/') || claimedType === 'image/svg+xml') {
    await upstream.body?.cancel().catch(() => {})
    return refuse(
      415,
      `source is not a raster image (${claimedType.replace(/[^a-z0-9.+/-]/g, '') || 'unknown'})`,
    )
  }

  // Reject oversized responses BEFORE reading when the upstream declares a
  // length (N3); the bounded read below enforces the cap for chunked or
  // undeclared responses.
  const declaredLength = Number(upstream.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > INGEST_MAX_BYTES) {
    await upstream.body?.cancel().catch(() => {})
    return refuse(
      413,
      `source size out of bounds (${declaredLength} bytes declared)`,
    )
  }

  let buffer: Buffer | null
  try {
    buffer = await readBounded(upstream.body, INGEST_MAX_BYTES)
  } catch {
    if (timeout.aborted) return timedOut()
    return refuse(502, 'source fetch failed while reading the body')
  }
  if (buffer === null) {
    return refuse(
      413,
      `source size out of bounds (more than ${INGEST_MAX_BYTES} bytes)`,
    )
  }
  if (buffer.byteLength === 0) {
    return refuse(413, 'source size out of bounds (0 bytes)')
  }

  const mimeType = sniffRasterImageType(buffer)
  if (
    !mimeType ||
    (mimeType === 'image/avif' && !(await hasAvifMetadata(buffer)))
  ) {
    return refuse(
      415,
      'source bytes are not a PNG, JPEG, GIF, WebP or AVIF image',
    )
  }

  let payload: Payload
  try {
    payload = await getPayload()
  } catch {
    return refuse(500, 'media ingest is unavailable')
  }

  let media
  try {
    media = await payload.create({
      collection: 'media',
      data: { alt },
      file: {
        data: buffer,
        name: filenameFromUrl(sourceUrl),
        mimetype: mimeType,
        size: buffer.byteLength,
      },
    })
  } catch (error) {
    // e.g. read-only media mode, a Blob upload failure, or a type the Media
    // collection refuses — the cause stays in the log, not the answer.
    payload.logger.error({ err: error }, 'media ingest: payload.create failed')
    return refuse(422, 'media creation rejected (unsupported type?)')
  }

  // Answer with the row as stored, not the doc `create` returned. Blob
  // uploads get a random suffix (#452, `src/lib/storage/mediaBlobStorage.ts`),
  // which the adapter writes back to the row after the upload; the doc
  // `create` returns has the new filename but still the url built from the
  // pre-suffix name, which names no object.
  let stored
  try {
    stored = await payload.findByID({
      collection: 'media',
      depth: 0,
      id: media.id,
    })
  } catch (error) {
    payload.logger.error(
      { err: error, id: media.id },
      'media ingest: read-back after create failed',
    )
    return {
      error: 'media created, but reading it back failed: look it up by id',
      media: { id: media.id },
      ok: false,
      status: 500,
    }
  }

  return {
    media: { filename: stored.filename, id: stored.id, url: stored.url },
    ok: true,
  }
}
