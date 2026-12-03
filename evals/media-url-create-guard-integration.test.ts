// @vitest-environment node
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { MEDIA_CREATE_FROM_URL_ERROR } from '../src/collections/Media'

/**
 * An access-enforced Media create that carries `filename` + `url` and no file
 * is refused with a 400 before Payload fetches anything (#533), through the
 * REAL config, the REAL Local API, the REAL MCP `createMedia` tool and the REAL
 * Postgres schema.
 *
 * @remarks **Why a second file.** `media-create-guard-integration.test.ts`
 * pins the #242 guard on the privileged Local API (`overrideAccess: true`),
 * where Payload hands the guard the caller's `data` unchanged. With access
 * enforced (REST, the MCP tool, any `overrideAccess: false` call) payload
 * 3.94.2 keeps `{ filename, url }` aside as its own fetch source and strips
 * both from `data` before any collection hook runs
 * (`collections/operations/create.js:34-52`,
 * `uploads/sanitizeUploadData.js:5-13` sets them aside, `:76-78` strips them), so a guard that reads `data` cannot
 * see them. Only this tier runs that ordering.
 *
 * **How a fetch is observed without touching the network.** Payload fetches a
 * caller's URL through `safeFetch`, which resolves the host with
 * `_internal_safeFetchGlobal.lookup` (exported for exactly this). Each case
 * replaces it with one that records the host and fails resolution, so a
 * recorded host IS a fetch Payload began, and no socket ever opens. The
 * hosts are on the reserved `.invalid` TLD as a second backstop.
 *
 * The one case that needs a fetch to complete (to record what the MCP tool
 * returns, CodeRabbit r4776978247 on #532) routes its host past `safeFetch`
 * with the collection's own `skipSafeFetch` option, for that case only, and
 * answers it from a stubbed `fetch`. With the fix it never gets that far.
 * Recorded while red (2026-12-02, in-memory Blob): the tool's response
 * carried the pre-suffix `url` (`…-fetchable.png`) while the stored row and
 * its read carried the suffixed one (`…-fetchable-<suffix>.png`), so the
 * response `url` did NOT match the stored row.
 *
 * The refusal is `upload.pasteURL: false` on Media (Brandon, 2026-12-02):
 * Payload checks it before any fetch, with its own 400 text.
 *
 * **No real store is touched.** Blob is enabled with a dummy token over an
 * in-memory `@vercel/blob`, as in `media-random-suffix-integration.test.ts`,
 * so a create that did succeed gets the same random suffix production would.
 * Rows are swept with SQL by `MARKER`.
 *
 * Runs in the pg tier (`vitest run --root evals`) with `DATABASE_URI` set.
 */

const connectionString = process.env.DATABASE_URI

const DUMMY_BLOB_TOKEN =
  'vercel_blob_rw_zzurlcreate533_notarealsecret00000000000000'
const ORIGIN = 'https://zzurlcreate533.public.blob.vercel-storage.com'
const MARKER = 'zz-media-url-create-guard-integration'

/** The `@vercel/blob` the adapter itself imports (not a direct dependency). */
const blobModule = vi.hoisted(async () => {
  const { createRequire } = await import('node:module')
  const { dirname, join } = await import('node:path')
  const fromHere = createRequire(import.meta.url)
  const adapterEntry = fromHere.resolve('@payloadcms/storage-vercel-blob')
  const blobCjs = createRequire(adapterEntry).resolve('@vercel/blob')
  return join(dirname(blobCjs), 'index.js')
})

const { store, ambientBlobApiUrl } = vi.hoisted(() => {
  const ambientBlobApiUrl = process.env.VERCEL_BLOB_API_URL
  // Backstop: should the mock ever miss, the client talks to loopback.
  process.env.VERCEL_BLOB_API_URL = 'http://127.0.0.1:9'
  return { store: new Map<string, Buffer>(), ambientBlobApiUrl }
})

vi.mock(await blobModule, () => ({
  del: vi.fn(),
  head: vi.fn(),
  put: vi.fn(
    async (
      pathname: string,
      body: Buffer | Blob,
      options: { addRandomSuffix?: boolean },
    ) => {
      const dot = pathname.lastIndexOf('.')
      const key = options.addRandomSuffix
        ? `${pathname.slice(0, dot)}-Zq${store.size}xRandomSuffix${pathname.slice(dot)}`
        : pathname
      const bytes = Buffer.isBuffer(body)
        ? body
        : Buffer.from(await body.arrayBuffer())
      store.set(key, bytes)
      return { pathname: key, url: `${ORIGIN}/${key}` }
    },
  ),
}))

/** The plugin's own `createMedia` tool module (not in its exports map). */
const mcpCreateModule = vi.hoisted(async () => {
  const { createRequire } = await import('node:module')
  const { dirname, join } = await import('node:path')
  const entry = createRequire(import.meta.url).resolve('@payloadcms/plugin-mcp')
  return join(dirname(entry), 'mcp/tools/resource/create.js')
})

type Pool = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

type McpResult = { content: { type: string; text: string }[] }
type McpHandler = (params: Record<string, unknown>) => Promise<McpResult>

/** A staff user, as `authenticated` checks it; never written to the DB. */
const STAFF = { id: 1, collection: 'users', email: 'zz-533@example.invalid' }

describe('media url create guard integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(
      connectionString,
      'the e2e job must set DATABASE_URI, or this tier silently skips',
    ).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'Access-enforced Media create from a URL (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let safeFetchGlobal: {
      lookup: (...args: unknown[]) => void
    }
    let originalLookup: (...args: unknown[]) => void
    let createMedia: McpHandler
    const pool = () => (payload.db as unknown as { pool: Pool }).pool

    /** Hosts Payload began to fetch, in order, since the last reset. */
    const looked: string[] = []

    const sweep = () =>
      pool().query('delete from media where alt like $1', [`%${MARKER}%`])

    const countMarked = async () =>
      Number(
        (
          await pool().query(
            'select count(*)::int as n from media where alt like $1',
            [`%${MARKER}%`],
          )
        ).rows[0]?.n ?? 0,
      )

    beforeAll(async () => {
      vi.stubEnv('BLOB_READ_WRITE_TOKEN', DUMMY_BLOB_TOKEN)
      vi.stubEnv('STORAGE_VERCEL_BLOB_BASE_URL', '')
      const payloadModule = await import('payload')
      safeFetchGlobal =
        payloadModule._internal_safeFetchGlobal as unknown as typeof safeFetchGlobal
      originalLookup = safeFetchGlobal.lookup
      safeFetchGlobal.lookup = (hostname, _options, callback) => {
        looked.push(String(hostname))
        ;(callback as (err: Error) => void)(
          Object.assign(new Error(`zz-533: no resolution for ${hostname}`), {
            code: 'ENOTFOUND',
          }),
        )
      }
      const config = await (await import('../src/payload.config')).default
      payload = await payloadModule.getPayload({ config })
      await sweep()

      // Register the plugin's real tool on a stand-in server and keep its
      // handler: the same `payload.create({ overrideAccess: false, req,
      // user })` the MCP endpoint runs.
      const { createResourceTool } = (await import(
        /* @vite-ignore */ await mcpCreateModule
      )) as {
        createResourceTool: (...args: unknown[]) => void
      }
      const schema = payloadModule.configToJSONSchema(payload.config)
        .definitions?.media
      const req = await payloadModule.createLocalReq(
        { context: { disableRevalidate: true }, user: STAFF as never },
        payload,
      )
      const server = {
        registerTool: (name: string, _def: unknown, handler: McpHandler) => {
          if (name === 'createMedia') createMedia = handler
        },
      }
      createResourceTool(
        server,
        req,
        STAFF,
        false,
        'media',
        { media: { enabled: { create: true } } },
        schema,
      )
      expect(createMedia, 'createMedia was not registered').toBeTypeOf(
        'function',
      )
    }, 120_000)

    afterAll(async () => {
      try {
        if (payload) await sweep()
      } finally {
        // Process-wide state first, so a rejected destroy cannot skip it.
        if (safeFetchGlobal) safeFetchGlobal.lookup = originalLookup
        vi.unstubAllEnvs()
        vi.unstubAllGlobals()
        if (ambientBlobApiUrl === undefined) {
          delete process.env.VERCEL_BLOB_API_URL
        } else {
          process.env.VERCEL_BLOB_API_URL = ambientBlobApiUrl
        }
        await payload?.db?.destroy?.()
      }
    }, 60_000)

    /** An access-enforced create, as REST's `POST /api/media` JSON body runs it. */
    const restCreate = (data: Record<string, unknown>) =>
      payload.create({
        collection: 'media',
        context: { disableRevalidate: true },
        data: data as never,
        overrideAccess: false,
        user: STAFF as never,
      })

    it('refuses the REST-shaped create with a 400, before any fetch, and writes no row', async () => {
      looked.length = 0
      const before = await countMarked()
      const outcome = await restCreate({
        alt: `${MARKER} rest`,
        filename: `${MARKER}-rest.png`,
        url: 'https://zz-533-rest.invalid/cover.png',
      }).then(
        (doc) => ({ accepted: doc }),
        (error: unknown) => error,
      )
      expect(looked, 'Payload began to fetch the caller URL').toEqual([])
      expect(outcome).toMatchObject({
        message: MEDIA_CREATE_FROM_URL_ERROR,
        status: 400,
      })
      expect(await countMarked()).toBe(before)
    })

    it('refuses the same create sent through the MCP createMedia tool, before any fetch', async () => {
      looked.length = 0
      const before = await countMarked()
      const result = await createMedia({
        alt: `${MARKER} mcp`,
        filename: `${MARKER}-mcp.png`,
        url: 'https://zz-533-mcp.invalid/cover.png',
      })
      const text = result.content.map((part) => part.text).join('\n')
      expect(looked, 'Payload began to fetch the caller URL').toEqual([])
      expect(text).toBe(
        `Error creating resource in collection "media": ${MEDIA_CREATE_FROM_URL_ERROR}`,
      )
      expect(await countMarked()).toBe(before)
    })

    it('refuses the MCP create even when the fetch would succeed (records the response url against the stored row while red)', async () => {
      const host = 'zz-533-fetchable.invalid'
      const png = await sharp({
        create: {
          width: 4,
          height: 3,
          channels: 3,
          background: { r: 40, g: 120, b: 60 },
        },
      })
        .png()
        .toBuffer()
      const fetched: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown) => {
          fetched.push(String(input))
          return new Response(new Uint8Array(png), {
            headers: {
              'content-length': String(png.byteLength),
              'content-type': 'image/png',
            },
            status: 200,
          })
        }),
      )
      const upload = payload.collections.media.config.upload as {
        skipSafeFetch?: unknown
      }
      const previousSkip = upload.skipSafeFetch
      upload.skipSafeFetch = [{ hostname: host }]
      try {
        const result = await createMedia({
          alt: `${MARKER} mcp-fetchable`,
          filename: `${MARKER}-fetchable.png`,
          url: `https://${host}/cover.png`,
        })
        const text = result.content.map((part) => part.text).join('\n')
        if (!text.startsWith('Error')) {
          // Red: the create went through. Record what the tool told the
          // caller against what was stored, then fail.
          const json = /```json\n([\s\S]*?)\n```/.exec(text)?.[1] ?? '{}'
          const response = JSON.parse(json) as {
            filename?: string
            id?: number
            url?: string
          }
          const { rows } = await pool().query(
            'select filename, url from media where id = $1',
            [response.id],
          )
          const stored = await payload.findByID({
            collection: 'media',
            depth: 0,
            id: response.id!,
            overrideAccess: true,
          })
          const record = {
            fetched,
            responseFilename: response.filename,
            responseUrl: response.url,
            storedColumns: rows[0],
            storedReadFilename: stored.filename,
            storedReadUrl: stored.url,
            urlMatchesStoredRow: response.url === stored.url,
            blobKeys: [...store.keys()],
          }
          console.info(`[#533 record] ${JSON.stringify(record)}`)
          expect.fail(
            `the access-enforced URL create was accepted: ${JSON.stringify(record)}`,
          )
        }
        expect(fetched, 'Payload fetched the caller URL').toEqual([])
        expect(text).toBe(
          `Error creating resource in collection "media": ${MEDIA_CREATE_FROM_URL_ERROR}`,
        )
      } finally {
        upload.skipSafeFetch = previousSkip
        vi.unstubAllGlobals()
        await sweep()
      }
    })

    it('still accepts an access-enforced create that carries a file', async () => {
      const png = await sharp({
        create: {
          width: 4,
          height: 3,
          channels: 3,
          background: { r: 10, g: 10, b: 90 },
        },
      })
        .png()
        .toBuffer()
      try {
        const created = await payload.create({
          collection: 'media',
          context: { disableRevalidate: true },
          data: { alt: `${MARKER} with-file` },
          file: {
            data: png,
            mimetype: 'image/png',
            name: `${MARKER}-with-file.png`,
            size: png.byteLength,
          },
          overrideAccess: false,
          user: STAFF as never,
        })
        expect(created).toMatchObject({ mimeType: 'image/png', width: 4 })
      } finally {
        await sweep()
      }
    })
  },
)
