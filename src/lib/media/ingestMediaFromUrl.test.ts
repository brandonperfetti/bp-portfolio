// @vitest-environment node
import type { Payload } from 'payload'
import sharp from 'sharp'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  filenameFromUrl,
  INGEST_ALLOWED_SOURCE_HOSTS,
  INGEST_FETCH_TIMEOUT_MS,
  INGEST_MAX_BYTES,
  ingestMediaFromUrl,
  sniffRasterImageType,
} from './ingestMediaFromUrl'

/**
 * Pins for every rail of the one path a URL takes into Media (#241). The
 * route and the `ingestMedia` MCP tool both run this function, so a rail
 * dropped here is dropped for both.
 */

const SOURCE =
  'https://res.cloudinary.com/dgwdyrmsn/image/upload/v1/bp-portfolio/images/articles/my-post/cover-A.png'

const bytes = (...values: number[]) => new Uint8Array(values)
const text = (value: string) => new TextEncoder().encode(value)

const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13)
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46)
const GIF = text('GIF89a\u0001\u0000\u0001\u0000')
const WEBP = new Uint8Array([
  ...text('RIFF'),
  0x24,
  0,
  0,
  0,
  ...text('WEBPVP8 '),
])
/** An ISO `ftyp` box: size, `ftyp`, major brand, minor version, brands. */
const ftyp = (major: string, ...compatible: string[]) => {
  const size = 16 + compatible.length * 4
  return new Uint8Array([
    0,
    0,
    0,
    size,
    ...text('ftyp'),
    ...text(major),
    0,
    0,
    0,
    0,
    ...compatible.flatMap((brand) => [...text(brand)]),
  ])
}
const SVG = text('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')
const PDF = text('%PDF-1.7\n%âãÏÓ\n')

const createMock = vi.fn()
const findByIDMock = vi.fn()
const loggerErrorMock = vi.fn()
const payload = {
  create: createMock,
  findByID: findByIDMock,
  logger: { error: loggerErrorMock },
} as unknown as Payload
const getPayload = vi.fn(async () => payload)

const stubFetch = (
  body: BodyInit | null,
  init: ResponseInit & { headers?: Record<string, string> } = {
    headers: { 'content-type': 'image/png' },
  },
) => {
  const fetchMock = vi.fn(
    async (_input: URL, _init?: RequestInit) => new Response(body, init),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const ingest = (overrides: { alt?: unknown; url?: unknown } = {}) =>
  ingestMediaFromUrl({
    alt: 'Cover for my post',
    getPayload,
    url: SOURCE,
    ...overrides,
  })

beforeEach(() => {
  createMock.mockReset().mockResolvedValue({ id: 99 })
  findByIDMock.mockReset().mockResolvedValue({
    filename: 'my-post-cover-A-Zq1x.png',
    id: 99,
    url: 'https://store.example/my-post-cover-A-Zq1x.png',
  })
  loggerErrorMock.mockReset()
  getPayload.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('sniffRasterImageType', () => {
  it.each([
    ['PNG', PNG, 'image/png'],
    ['JPEG', JPEG, 'image/jpeg'],
    ['GIF', GIF, 'image/gif'],
    ['WebP', WEBP, 'image/webp'],
    ['AVIF by major brand', ftyp('avif', 'mif1', 'miaf'), 'image/avif'],
    ['AVIF by compatible brand', ftyp('mif1', 'miaf', 'avif'), 'image/avif'],
    ['an AVIF sequence', ftyp('avis', 'msf1'), 'image/avif'],
  ])('names %s', (_, file, expected) => {
    expect(sniffRasterImageType(file)).toBe(expected)
  })

  it.each([
    ['SVG', SVG],
    ['PDF', PDF],
    ['HTML', text('<!doctype html><html></html>')],
    ['an empty file', bytes()],
    ['a truncated PNG signature', bytes(0x89, 0x50, 0x4e, 0x47)],
    ['a RIFF file that is not WebP', text('RIFF$\u0000\u0000\u0000WAVEfmt ')],
    ['an ISO file that is not AVIF', ftyp('isom', 'iso2', 'mp41')],
    ['a truncated AVIF file-type box', ftyp('avif', 'mif1').slice(0, 16)],
    ['HEIC', ftyp('heic', 'mif1')],
  ])('refuses %s', (_, file) => {
    expect(sniffRasterImageType(file)).toBeNull()
  })

  it('reads a view into a larger buffer from its own offset', () => {
    const padded = new Uint8Array([1, 2, 3, ...ftyp('avif')])
    expect(sniffRasterImageType(padded.subarray(3))).toBe('image/avif')
  })
})

describe('filenameFromUrl', () => {
  it('joins the last two path segments', () => {
    expect(filenameFromUrl(new URL(SOURCE))).toBe('my-post-cover-A.png')
  })

  it('replaces characters outside the safe set, and names a bare host', () => {
    expect(
      filenameFromUrl(new URL('https://res.cloudinary.com/a b/c%2Fd.png')),
    ).toBe('a-20b-c-2Fd.png')
    expect(filenameFromUrl(new URL('https://res.cloudinary.com/'))).toBe(
      'ingested-image',
    )
  })
})

describe('ingestMediaFromUrl: the source', () => {
  it('allows res.cloudinary.com only', () => {
    expect([...INGEST_ALLOWED_SOURCE_HOSTS]).toEqual(['res.cloudinary.com'])
  })

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['not a string', 42],
  ])('refuses an alt that is %s, before any fetch', async (_, alt) => {
    const fetchMock = stubFetch(PNG)
    expect(await ingest({ alt })).toEqual({
      error: 'alt is required',
      ok: false,
      status: 400,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a value that is not a URL', async () => {
    const fetchMock = stubFetch(PNG)
    expect(await ingest({ url: 'not a url' })).toMatchObject({
      error: 'url is not a valid URL',
      status: 400,
    })
    expect(await ingest({ url: undefined })).toMatchObject({ status: 400 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['another host', 'https://evil.example/image.png'],
    ['plain http', 'http://res.cloudinary.com/demo/a.png'],
    ['a port on the host', 'https://res.cloudinary.com:8443/demo/a.png'],
    ['a look-alike host', 'https://res.cloudinary.com.evil.example/a.png'],
    ['the host as userinfo', 'https://res.cloudinary.com@evil.example/a.png'],
    ['a private address', 'https://127.0.0.1/a.png'],
    ['another scheme', 'file:///etc/passwd'],
  ])('refuses %s, before any fetch (SSRF guard)', async (_, url) => {
    const fetchMock = stubFetch(PNG)
    expect(await ingest({ url })).toEqual({
      error: 'url host must be one of: res.cloudinary.com',
      ok: false,
      status: 400,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    'https://res.cloudinary.com/another-cloud/image/upload/cover.png',
    'https://res.cloudinary.com/dgwdyrmsn-other/image/upload/cover.png',
    'https://res.cloudinary.com/another-cloud/image/upload/dgwdyrmsn/cover.png',
    'https://res.cloudinary.com/',
  ])(
    'refuses a URL outside the configured cloud before fetching: %s',
    async (url) => {
      const fetchMock = stubFetch(PNG)

      expect(await ingest({ url })).toEqual({
        error: 'url must use the BP Portfolio Cloudinary account',
        ok: false,
        status: 400,
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(getPayload).not.toHaveBeenCalled()
    },
  )

  it('accepts the documented Cloudinary cover transformation', async () => {
    const url =
      'https://res.cloudinary.com/dgwdyrmsn/image/upload/c_fill,ar_16:9,g_auto,w_2048/q_auto:good,f_jpg/bp-portfolio/images/articles/my-post/cover-gpt-A.jpg'
    const fetchMock = stubFetch(JPEG, {
      headers: { 'content-type': 'image/jpeg' },
    })

    expect(await ingest({ url })).toMatchObject({ ok: true })
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(url)
  })

  it('fetches with redirects refused and a 30-second bound', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = stubFetch(PNG)
    await ingest()

    expect(INGEST_FETCH_TIMEOUT_MS).toBe(30_000)
    expect(timeoutSpy).toHaveBeenCalledExactlyOnceWith(30_000)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [target, init] = fetchMock.mock.calls[0]
    expect(String(target)).toBe(SOURCE)
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBe(timeoutSpy.mock.results[0].value)
  })

  it('answers 502 with a fixed text when the fetch throws (network error or redirect)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed: getaddrinfo ENOTFOUND internal-host')
      }),
    )
    const result = await ingest()
    expect(result).toEqual({
      error: 'source fetch failed (network error or redirect)',
      ok: false,
      status: 502,
    })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('answers 504 when the time bound ends the fetch', async () => {
    const aborted = AbortSignal.abort()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(aborted)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: URL, init?: RequestInit) => {
        throw init?.signal?.reason
      }),
    )
    expect(await ingest()).toEqual({
      error: 'source fetch timed out after 30 seconds',
      ok: false,
      status: 504,
    })
  })

  it('answers 504 when the time bound ends the body read', async () => {
    const controller = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const stalled = new ReadableStream<Uint8Array>({
      pull() {
        controller.abort()
        throw new DOMException('aborted', 'AbortError')
      },
    })
    stubFetch(stalled)
    expect(await ingest()).toMatchObject({ status: 504 })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('answers 502 when the body read fails for another reason', async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('socket hang up at 10.0.0.7')
      },
    })
    stubFetch(broken)
    expect(await ingest()).toEqual({
      error: 'source fetch failed while reading the body',
      ok: false,
      status: 502,
    })
  })

  it('answers 502 with the status for a non-2xx source', async () => {
    stubFetch('nope', {
      headers: { 'content-type': 'image/png' },
      status: 404,
    })
    expect(await ingest()).toEqual({
      error: 'source fetch failed: 404',
      ok: false,
      status: 502,
    })
  })
})

describe('ingestMediaFromUrl: the content', () => {
  it.each([
    ['HTML', 'text/html', 'text/html'],
    ['SVG', 'image/svg+xml', 'image/svg+xml'],
    [
      'SVG in other casing and spacing',
      ' Image/SVG+XML ; charset=utf-8',
      'image/svg+xml',
    ],
    ['no content type', '', 'unknown'],
  ])('refuses a source that claims %s', async (_, header, named) => {
    stubFetch(SVG, header ? { headers: { 'content-type': header } } : {})
    const result = await ingest()
    expect(result).toEqual({
      error: `source is not a raster image (${named})`,
      ok: false,
      status: 415,
    })
    expect(createMock).not.toHaveBeenCalled()
  })

  it('never echoes markup from a hostile content type', async () => {
    stubFetch(SVG, { headers: { 'content-type': 'text/<script>alert(1)' } })
    const result = await ingest()
    expect(result).toEqual({
      error: 'source is not a raster image (text/scriptalert1)',
      ok: false,
      status: 415,
    })
  })

  it.each([
    ['SVG', SVG],
    ['PDF', PDF],
    ['HTML', text('<!doctype html><html></html>')],
  ])('refuses %s bytes served under a raster content type', async (_, file) => {
    stubFetch(file, { headers: { 'content-type': 'image/png' } })
    expect(await ingest()).toEqual({
      error: 'source bytes are not a PNG, JPEG, GIF, WebP or AVIF image',
      ok: false,
      status: 415,
    })
    expect(getPayload).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
  })

  it('stores the type the bytes are, not the type the source claims', async () => {
    stubFetch(WEBP, { headers: { 'content-type': ' IMAGE/PNG ' } })
    await ingest()
    expect(createMock).toHaveBeenCalledOnce()
    expect(createMock.mock.calls[0][0].file.mimetype).toBe('image/webp')
  })

  it('refuses an AVIF container without image metadata before storage', async () => {
    stubFetch(ftyp('avif', 'mif1'), {
      headers: { 'content-type': 'image/avif' },
    })
    expect(await ingest()).toMatchObject({ ok: false, status: 415 })
    expect(getPayload).not.toHaveBeenCalled()
  })

  it('passes an AVIF with readable AV1 metadata to Media', async () => {
    const image = await sharp({
      create: { width: 2, height: 2, channels: 3, background: 'white' },
    })
      .avif()
      .toBuffer()
    stubFetch(new Uint8Array(image), {
      headers: { 'content-type': 'image/avif' },
    })
    expect(await ingest()).toMatchObject({ ok: true })
    expect(createMock.mock.calls[0][0].file.mimetype).toBe('image/avif')
  })

  it('refuses a declared length over 12 MB without reading the body', async () => {
    const pull = vi.fn()
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>(
      { cancel, pull },
      { highWaterMark: 0 },
    )
    stubFetch(body, {
      headers: {
        'content-length': String(INGEST_MAX_BYTES + 1),
        'content-type': 'image/png',
      },
    })
    expect(await ingest()).toEqual({
      error: `source size out of bounds (${INGEST_MAX_BYTES + 1} bytes declared)`,
      ok: false,
      status: 413,
    })
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('stops reading an undeclared body as soon as it passes 12 MB', async () => {
    expect(INGEST_MAX_BYTES).toBe(12 * 1024 * 1024)
    const chunk = new Uint8Array(1024 * 1024)
    let pulls = 0
    const cancel = vi.fn()
    // Endless: it never closes, so only the cap can end the read.
    const body = new ReadableStream<Uint8Array>(
      {
        cancel,
        pull(controller) {
          pulls += 1
          controller.enqueue(pulls === 1 ? new Uint8Array([...PNG]) : chunk)
        },
      },
      { highWaterMark: 0 },
    )
    stubFetch(body)

    expect(await ingest()).toEqual({
      error: `source size out of bounds (more than ${INGEST_MAX_BYTES} bytes)`,
      ok: false,
      status: 413,
    })
    // 12 bytes of PNG, then 1 MiB chunks: the 12th of those passes the cap,
    // and nothing is pulled after it.
    expect(pulls).toBe(13)
    expect(cancel).toHaveBeenCalledOnce()
    expect(createMock).not.toHaveBeenCalled()
  })

  it('accepts a body of exactly 12 MB', async () => {
    const file = new Uint8Array(INGEST_MAX_BYTES)
    file.set(PNG)
    stubFetch(file)
    expect(await ingest()).toMatchObject({ ok: true })
    expect(createMock.mock.calls[0][0].file.size).toBe(INGEST_MAX_BYTES)
  })

  it.each([
    ['an empty body', new Uint8Array()],
    ['no body', null],
  ])('refuses %s', async (_, body) => {
    stubFetch(body)
    expect(await ingest()).toEqual({
      error: 'source size out of bounds (0 bytes)',
      ok: false,
      status: 413,
    })
  })
})

describe('ingestMediaFromUrl: the create', () => {
  it('creates one Media row with the trimmed alt and the fetched file', async () => {
    stubFetch(PNG)
    const result = await ingest({ alt: '  Cover for my post  ' })

    expect(result).toEqual({
      media: {
        filename: 'my-post-cover-A-Zq1x.png',
        id: 99,
        url: 'https://store.example/my-post-cover-A-Zq1x.png',
      },
      ok: true,
    })
    expect(getPayload).toHaveBeenCalledOnce()
    expect(createMock).toHaveBeenCalledOnce()
    const args = createMock.mock.calls[0][0]
    // The whole call: no `req`, no `user`, no access override beyond the
    // Local API default, exactly as the route has always created.
    expect(Object.keys(args).sort()).toEqual(['collection', 'data', 'file'])
    expect(args.collection).toBe('media')
    expect(args.data).toEqual({ alt: 'Cover for my post' })
    expect(args.file.name).toBe('my-post-cover-A.png')
    expect(args.file.mimetype).toBe('image/png')
    expect(args.file.size).toBe(PNG.byteLength)
    expect(new Uint8Array(args.file.data)).toEqual(PNG)
  })

  it('answers with the row as stored, read back after the create (#452)', async () => {
    stubFetch(PNG)
    createMock.mockResolvedValue({
      filename: 'my-post-cover-A-Zq1x.png',
      id: 99,
      url: 'https://store.example/my-post-cover-A.png',
    })
    const result = await ingest()
    expect(findByIDMock).toHaveBeenCalledExactlyOnceWith({
      collection: 'media',
      depth: 0,
      id: 99,
    })
    expect(result).toMatchObject({
      media: { url: 'https://store.example/my-post-cover-A-Zq1x.png' },
    })
  })

  it('answers 422 with a fixed text when the create throws, and logs the cause', async () => {
    stubFetch(PNG)
    const cause = new Error(
      'insert into "media" failed: connection to 10.0.0.7:5432 refused',
    )
    createMock.mockRejectedValue(cause)

    const result = await ingest()

    expect(result).toEqual({
      error: 'media creation rejected (unsupported type?)',
      ok: false,
      status: 422,
    })
    expect(loggerErrorMock).toHaveBeenCalledExactlyOnceWith(
      { err: cause },
      'media ingest: payload.create failed',
    )
    expect(findByIDMock).not.toHaveBeenCalled()
  })

  it('names the created id when the read-back fails', async () => {
    stubFetch(PNG)
    findByIDMock.mockRejectedValue(new Error('connection reset by 10.0.0.7'))

    expect(await ingest()).toEqual({
      error: 'media created, but reading it back failed: look it up by id',
      media: { id: 99 },
      ok: false,
      status: 500,
    })
  })

  it('answers 500 with a fixed text when Payload cannot be reached', async () => {
    stubFetch(PNG)
    getPayload.mockRejectedValueOnce(new Error('ECONNREFUSED 10.0.0.7:5432'))
    expect(await ingest()).toEqual({
      error: 'media ingest is unavailable',
      ok: false,
      status: 500,
    })
  })
})
