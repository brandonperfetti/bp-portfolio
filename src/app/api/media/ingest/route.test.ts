import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const createMock = vi.fn()
const findByIDMock = vi.fn()
const loggerErrorMock = vi.fn()

vi.mock('payload', () => ({
  getPayload: vi.fn(async () => ({
    create: createMock,
    findByID: findByIDMock,
    logger: { error: loggerErrorMock },
  })),
}))
vi.mock('@payload-config', () => ({ default: {} }))

import { POST } from '@/app/api/media/ingest/route'

/**
 * Validation-path suite for the agent media-ingest route. The happy path
 * (Blob write) is exercised against staging post-deploy; these tests pin
 * the guard rails: secret, alt, URL shape, host and account checks, content type.
 */

const makeRequest = (body: unknown) =>
  new Request('https://example.test/api/media/ingest', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

const SECRET = 'test-ingest-secret'
const SOURCE =
  'https://res.cloudinary.com/dgwdyrmsn/image/upload/v1/bp-portfolio/images/articles/my-post/cover-A.png'

beforeEach(() => {
  vi.stubEnv('CMS_REVALIDATE_SECRET', SECRET)
  createMock.mockReset()
  findByIDMock.mockReset()
  loggerErrorMock.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('POST /api/media/ingest', () => {
  it('rejects a missing or wrong secret', async () => {
    const res = await POST(makeRequest({ secret: 'nope', url: 'x', alt: 'y' }))
    expect(res.status).toBe(401)
  })

  it('rejects a missing alt', async () => {
    const res = await POST(makeRequest({ secret: SECRET, url: SOURCE }))
    expect(res.status).toBe(400)
  })

  it('rejects an unparseable url', async () => {
    const res = await POST(
      makeRequest({ secret: SECRET, url: 'not a url', alt: 'cover' }),
    )
    expect(res.status).toBe(400)
  })

  it('rejects hosts outside the allowlist (SSRF guard)', async () => {
    const res = await POST(
      makeRequest({
        secret: SECRET,
        url: 'https://evil.example/image.png',
        alt: 'cover',
      }),
    )
    expect(res.status).toBe(400)
  })

  it('rejects another Cloudinary account before fetching', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const res = await POST(
      makeRequest({
        secret: SECRET,
        url: 'https://res.cloudinary.com/another-cloud/image/upload/cover.png',
        alt: 'cover',
      }),
    )

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'url must use the BP Portfolio Cloudinary account',
      ok: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
  })

  it('rejects non-image content types', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<html></html>', {
            headers: { 'content-type': 'text/html' },
          }),
      ),
    )
    const res = await POST(
      makeRequest({
        secret: SECRET,
        url: 'https://res.cloudinary.com/dgwdyrmsn/raw/upload/page.html',
        alt: 'cover',
      }),
    )
    expect(res.status).toBe(415)
    expect(createMock).not.toHaveBeenCalled()
  })

  it('creates a media doc from an allowlisted image', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
            headers: { 'content-type': 'image/png' },
          }),
      ),
    )
    createMock.mockResolvedValue({
      id: 99,
      url: 'https://examplestore.public.blob.vercel-storage.com/my-post-cover-A.png',
      filename: 'my-post-cover-A.png',
    })
    findByIDMock.mockResolvedValue({
      id: 99,
      url: 'https://examplestore.public.blob.vercel-storage.com/my-post-cover-A.png',
      filename: 'my-post-cover-A.png',
    })

    const res = await POST(
      makeRequest({
        secret: SECRET,
        url: SOURCE,
        alt: 'Cover for my post',
      }),
    )

    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      media: { id: number; filename: string }
    }
    expect(json.ok).toBe(true)
    expect(json.media.id).toBe(99)
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'media',
        data: { alt: 'Cover for my post' },
        file: expect.objectContaining({
          name: 'my-post-cover-A.png',
          mimetype: 'image/png',
        }),
      }),
    )
  })

  /** An allowlisted PNG source, for the read-back cases. */
  const ingestPng = () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
            headers: { 'content-type': 'image/png' },
          }),
      ),
    )
    return POST(
      makeRequest({
        secret: SECRET,
        url: SOURCE,
        alt: 'Cover for my post',
      }),
    )
  }

  it('returns the stored url and filename, read back after the create (#452)', async () => {
    // With `addRandomSuffix` the adapter renames the row after the upload,
    // and the doc `create` returns still carries the url built from the
    // pre-suffix name (`src/lib/storage/mediaBlobStorage.test.ts`), which
    // names no object. The route answers with the row as stored.
    const ORIGIN = 'https://examplestore.public.blob.vercel-storage.com'
    createMock.mockResolvedValue({
      id: 99,
      url: `${ORIGIN}/my-post-cover-A.png`,
      filename: 'my-post-cover-A-Zq1xRandomSuffix.png',
    })
    findByIDMock.mockResolvedValue({
      id: 99,
      url: `${ORIGIN}/my-post-cover-A-Zq1xRandomSuffix.png`,
      filename: 'my-post-cover-A-Zq1xRandomSuffix.png',
    })

    const res = await ingestPng()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      media: {
        id: 99,
        url: `${ORIGIN}/my-post-cover-A-Zq1xRandomSuffix.png`,
        filename: 'my-post-cover-A-Zq1xRandomSuffix.png',
      },
    })
    expect(findByIDMock).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'media', depth: 0, id: 99 }),
    )
  })

  it('names the created id when the read-back fails, instead of a stale url', async () => {
    createMock.mockResolvedValue({
      id: 99,
      url: 'https://examplestore.public.blob.vercel-storage.com/my-post-cover-A.png',
      filename: 'my-post-cover-A-Zq1xRandomSuffix.png',
    })
    findByIDMock.mockRejectedValue(new Error('connection reset'))

    const res = await ingestPng()

    expect(res.status).toBe(500)
    const json = (await res.json()) as {
      ok: boolean
      error: string
      media: Record<string, unknown>
    }
    expect(json.ok).toBe(false)
    expect(json.media).toEqual({ id: 99 })
    expect(json.error).toMatch(/created/)
  })
})
