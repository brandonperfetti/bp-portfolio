// @vitest-environment node
import type { CollectionAfterChangeHook, Config } from 'payload'

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The `@vercel/blob` module the adapter itself imports. It is not a direct
 * dependency of this repo, so a bare `vi.mock('@vercel/blob')` would register
 * a module the adapter never loads, and the real client would run (measured
 * while writing this file: with a bare id the dummy token reached Vercel's
 * API and got "This store does not exist"). The adapter is inlined
 * (`vitest.config.ts`) so its import goes through this mock.
 */
const blobModule = vi.hoisted(async () => {
  const { createRequire } = await import('node:module')
  const { dirname, join } = await import('node:path')
  const fromHere = createRequire(import.meta.url)
  const adapterEntry = fromHere.resolve('@payloadcms/storage-vercel-blob')
  const blobCjs = createRequire(adapterEntry).resolve('@vercel/blob')
  return join(dirname(blobCjs), 'index.js')
})

// Backstop: should the mock ever miss, the real client talks to a closed
// loopback port, never to Vercel.
vi.hoisted(() => {
  process.env.VERCEL_BLOB_API_URL = 'http://127.0.0.1:9'
})

/**
 * An in-memory stand-in for the one shared Vercel Blob store, so no test
 * writes to the real one (#452: no staging or production upload is
 * authorized). It follows the documented `put` contract
 * [source: Vercel Blob SDK docs, `put` options]: with `addRandomSuffix` the
 * store appends a random token to the pathname's basename, before the
 * extension, and returns the pathname it chose; without it the object goes at
 * the requested pathname, and an existing object there is replaced only with
 * `allowOverwrite`.
 */
const store = new Map<string, string>()
let suffixes = 0

vi.mock(await blobModule, () => ({
  del: vi.fn(),
  head: vi.fn(),
  put: vi.fn(
    async (
      pathname: string,
      body: Buffer,
      options: { addRandomSuffix?: boolean; allowOverwrite?: boolean },
    ) => {
      let key = pathname
      if (options.addRandomSuffix) {
        suffixes += 1
        const dot = pathname.lastIndexOf('.')
        const token = `Zq${suffixes}xRandomSuffix`
        key =
          dot > 0
            ? `${pathname.slice(0, dot)}-${token}${pathname.slice(dot)}`
            : `${pathname}-${token}`
      }
      if (store.has(key) && !options.allowOverwrite) {
        throw new Error(`blob already exists: ${key}`)
      }
      store.set(key, body.toString())
      return {
        pathname: key,
        url: `https://zzmediablob.public.blob.vercel-storage.com/${key}`,
      }
    },
  ),
}))

const { put } = await import(/* @vite-ignore */ await blobModule)
const { mediaBlobStorage } = await import('./mediaBlobStorage')
const { vercelBlobStorage } = await import('@payloadcms/storage-vercel-blob')

/** A well-formed token for a store that does not exist. */
const TOKEN = 'vercel_blob_rw_zzmediablob_notarealsecret0000000000000000'
const ORIGIN = 'https://zzmediablob.public.blob.vercel-storage.com'

/** The smallest config the storage plugin accepts: one upload collection. */
const baseConfig = {
  collections: [
    { slug: 'media', fields: [{ name: 'alt', type: 'text' }], upload: {} },
  ],
} as unknown as Config

/** The cloud-storage plugin's upload hook, appended after the collection's own. */
const uploadHook = (plugin: (config: Config) => Config | Promise<Config>) => {
  const config = plugin(baseConfig) as Config
  const media = config.collections?.find((c) => c.slug === 'media')
  const hooks = media?.hooks?.afterChange ?? []
  return hooks[hooks.length - 1] as CollectionAfterChangeHook
}

/**
 * Run one upload through the REAL adapter and plugin hook: what a Media
 * create does after Payload has picked a "safe" filename from this
 * environment's rows only (`getSafeFileName`), and the shape the hook sees.
 */
const upload = async (
  hook: CollectionAfterChangeHook,
  filename: string,
  bytes: string,
) => {
  const update = vi.fn(async () => ({}))
  const doc = {
    id: 7,
    alt: 'a cover',
    filename,
    mimeType: 'image/png',
    prefix: '',
    url: `${ORIGIN}/${filename}`,
  }
  const req = {
    context: {},
    file: {
      data: Buffer.from(bytes),
      mimetype: 'image/png',
      name: filename,
      size: bytes.length,
    },
    payload: { logger: { error: vi.fn() }, update },
    query: {},
  }
  const result = (await hook({
    collection: {} as never,
    context: {},
    data: doc,
    doc,
    operation: 'create',
    previousDoc: {},
    req: req as never,
  })) as typeof doc
  const writeBack = (
    update.mock.calls[0] as unknown as [{ data: typeof doc }]
  )?.[0]?.data
  return { result, writeBack }
}

afterAll(() => {
  delete process.env.VERCEL_BLOB_API_URL
})

beforeEach(() => {
  store.clear()
  suffixes = 0
  vi.mocked(put).mockClear()
})

describe('media Blob storage cannot overwrite an existing object (#452)', () => {
  it('reproduces the hazard with the adapter defaults (the control)', async () => {
    // Production's row `cover-1.png`; staging, whose own rows hold only
    // `cover.png`, picks `cover-1.png` too and writes the same pathname.
    store.set('cover-1.png', 'production bytes')
    const hook = uploadHook(
      vercelBlobStorage({ collections: { media: true }, token: TOKEN }),
    )

    await upload(hook, 'cover-1.png', 'staging bytes')

    expect(store.get('cover-1.png')).toBe('staging bytes')
  })

  it("leaves another environment's object untouched and stores the upload under a new pathname", async () => {
    store.set('cover-1.png', 'production bytes')
    const hook = uploadHook(mediaBlobStorage({ token: TOKEN }))

    const { writeBack } = await upload(hook, 'cover-1.png', 'staging bytes')

    expect(store.get('cover-1.png')).toBe('production bytes')
    expect(put).toHaveBeenCalledWith(
      'cover-1.png',
      expect.anything(),
      expect.objectContaining({ addRandomSuffix: true }),
    )
    // The row records the pathname the store chose, so its URL, the backup's
    // filename-is-the-pathname check and a later delete all name its own
    // object.
    expect(writeBack.filename).toBe('cover-1-Zq1xRandomSuffix.png')
    expect(store.get(writeBack.filename)).toBe('staging bytes')
  })

  it('gives two uploads of one name two objects (the ingest route on both environments)', async () => {
    const hook = uploadHook(mediaBlobStorage({ token: TOKEN }))

    const first = await upload(hook, 'my-post-cover-gpt-B.jpg', 'staging')
    const second = await upload(hook, 'my-post-cover-gpt-B.jpg', 'production')

    expect(first.writeBack.filename).not.toBe(second.writeBack.filename)
    expect(store.get(first.writeBack.filename)).toBe('staging')
    expect(store.get(second.writeBack.filename)).toBe('production')
  })

  it('keeps Media flat: the write-back carries no storage coordinates (#339)', async () => {
    const hook = uploadHook(mediaBlobStorage({ token: TOKEN }))

    const { writeBack } = await upload(hook, 'cover.png', 'bytes')

    expect(writeBack.filename).not.toContain('/')
    expect(writeBack).not.toHaveProperty('prefix')
    expect(writeBack).not.toHaveProperty('_objectKey')
  })

  it("returns the hook's doc with the stale pre-suffix url, which is why the ingest route reads the row back", async () => {
    const hook = uploadHook(mediaBlobStorage({ token: TOKEN }))

    const { result } = await upload(hook, 'cover.png', 'bytes')

    expect(result.filename).toBe('cover-Zq1xRandomSuffix.png')
    expect(result.url).toBe(`${ORIGIN}/cover.png`)
  })
})
