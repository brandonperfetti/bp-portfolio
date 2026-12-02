// @vitest-environment node
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * A Media upload with Blob storage ENABLED cannot overwrite an object another
 * environment uses (#452), through the REAL config, the REAL Local API create
 * and the REAL Postgres schema.
 *
 * @remarks **Why this tier.** `src/lib/storage/mediaBlobStorage.test.ts` runs
 * the adapter's upload hook alone. Only here does Payload pick the "safe"
 * filename from this database's rows (`getSafeFileName`), run the plugin's
 * metadata write-back as a real update through the Media guards, and store
 * the row the reader is served.
 *
 * **No real store is touched.** The token is a well-formed dummy, the
 * `@vercel/blob` module the adapter imports is replaced by an in-memory store
 * that follows the documented `put` contract (the adapter is inlined in
 * `evals/vitest.config.ts` so the mock applies), and as a backstop the client
 * is pointed at a closed loopback port. Fixture rows are inserted and removed
 * with SQL, so no cleanup goes through the adapter either.
 *
 * Runs in the pg tier (`vitest run --root evals`) with `DATABASE_URI` set.
 */

const connectionString = process.env.DATABASE_URI

/** A well-formed token for a store that does not exist. */
const DUMMY_BLOB_TOKEN =
  'vercel_blob_rw_zzrandomsuffix_notarealsecret000000000000000'
const ORIGIN = 'https://zzrandomsuffix.public.blob.vercel-storage.com'
const MARKER = 'zz-media-random-suffix-integration'

/** The `@vercel/blob` the adapter itself imports (not a direct dependency). */
const blobModule = vi.hoisted(async () => {
  const { createRequire } = await import('node:module')
  const { dirname, join } = await import('node:path')
  const fromHere = createRequire(import.meta.url)
  const adapterEntry = fromHere.resolve('@payloadcms/storage-vercel-blob')
  const blobCjs = createRequire(adapterEntry).resolve('@vercel/blob')
  return join(dirname(blobCjs), 'index.js')
})

const store = vi.hoisted(() => {
  // Backstop: should the mock ever miss, the client talks to loopback.
  process.env.VERCEL_BLOB_API_URL = 'http://127.0.0.1:9'
  return new Map<string, Buffer>()
})

vi.mock(await blobModule, () => ({
  del: vi.fn(),
  head: vi.fn(),
  put: vi.fn(
    async (
      pathname: string,
      body: Buffer | Blob,
      options: { addRandomSuffix?: boolean; allowOverwrite?: boolean },
    ) => {
      const dot = pathname.lastIndexOf('.')
      const key = options.addRandomSuffix
        ? `${pathname.slice(0, dot)}-Zq${store.size}xRandomSuffix${pathname.slice(dot)}`
        : pathname
      if (store.has(key) && !options.allowOverwrite) {
        throw new Error(`blob already exists: ${key}`)
      }
      const bytes = Buffer.isBuffer(body)
        ? body
        : Buffer.from(await body.arrayBuffer())
      store.set(key, bytes)
      return { pathname: key, url: `${ORIGIN}/${key}` }
    },
  ),
}))

type Pool = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

describe('media random suffix integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(
      connectionString,
      'the e2e job must set DATABASE_URI, or this tier silently skips',
    ).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'Media uploads with Blob storage enabled never overwrite (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let put: ReturnType<typeof vi.fn>
    const pool = () => (payload.db as unknown as { pool: Pool }).pool

    const sweep = () =>
      pool().query('delete from media where alt like $1', [`%${MARKER}%`])

    beforeAll(async () => {
      vi.stubEnv('BLOB_READ_WRITE_TOKEN', DUMMY_BLOB_TOKEN)
      vi.stubEnv('STORAGE_VERCEL_BLOB_BASE_URL', '')
      put = (await import(/* @vite-ignore */ await blobModule)).put
      const { getPayload } = await import('payload')
      const config = await (await import('../src/payload.config')).default
      payload = await getPayload({ config })
      await sweep()
    }, 120_000)

    afterAll(async () => {
      try {
        if (payload) await sweep()
      } finally {
        await payload?.db?.destroy?.()
        vi.unstubAllEnvs()
        delete process.env.VERCEL_BLOB_API_URL
      }
    }, 60_000)

    const png = () =>
      sharp({
        create: {
          width: 4,
          height: 3,
          channels: 3,
          background: { r: 20, g: 90, b: 160 },
        },
      })
        .png()
        .toBuffer()

    it("stores a -N upload under its own pathname, leaving the other environment's object and this one's existing rows alone", async () => {
      // This database has `<base>.png`; the other environment's row
      // `<base>-1.png` lives only in the shared store.
      const base = `${MARKER}-cover`
      const theirs = Buffer.from('production bytes')
      store.set(`${base}-1.png`, theirs)
      const { rows } = await pool().query(
        `insert into media (alt, filename, mime_type, filesize, width, height)
         values ($1, $2, 'image/png', 4, 4, 3) returning id`,
        [`${MARKER} existing`, `${base}.png`],
      )
      const existingId = rows[0].id as number

      const data = await png()
      const created = await payload.create({
        collection: 'media',
        context: { disableRevalidate: true },
        data: { alt: `${MARKER} new upload` },
        file: {
          data,
          mimetype: 'image/png',
          name: `${base}.png`,
          size: data.length,
        },
        overrideAccess: true,
      })

      // Payload picked the name free in THIS database, as #452 describes…
      expect(put).toHaveBeenCalledWith(
        `${base}-1.png`,
        expect.anything(),
        expect.objectContaining({ addRandomSuffix: true }),
      )
      // …and the other environment's object still holds its own bytes.
      expect(store.get(`${base}-1.png`)).toEqual(theirs)

      const stored = await payload.findByID({
        collection: 'media',
        depth: 0,
        id: created.id,
        overrideAccess: true,
      })
      expect(stored.filename).toMatch(
        new RegExp(`^${base}-1-Zq\\d+xRandomSuffix\\.png$`),
      )
      expect(stored.url).toBe(`${ORIGIN}/${stored.filename}`)
      expect(store.get(stored.filename as string)).toEqual(data)
      const { rows: raw } = await pool().query(
        'select filename, prefix, _objectkey from media where id = $1',
        [created.id],
      )
      expect(raw[0]).toEqual({
        filename: stored.filename,
        prefix: '',
        _objectkey: null,
      })

      // The doc `create` returns keeps the pre-suffix url, which names no
      // object: the reason `POST /api/media/ingest` reads the row back.
      expect(created.filename).toBe(stored.filename)
      expect(created.url).toBe(`${ORIGIN}/${base}-1.png`)

      // A row stored before the change keeps its filename and URL.
      const existing = await payload.findByID({
        collection: 'media',
        depth: 0,
        id: existingId,
        overrideAccess: true,
      })
      expect(existing.filename).toBe(`${base}.png`)
      expect(existing.url).toBe(`${ORIGIN}/${base}.png`)
    })
  },
)
