// @vitest-environment node
import { randomUUID } from 'node:crypto'

import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * The `ingestMedia` MCP tool end to end (#241): the REAL `POST /api/mcp`
 * endpoint on a REAL Payload and Postgres, with API-key rows stored in the
 * real key table.
 *
 * @remarks **Why this tier.** `src/plugins/mcpIngestMediaTool.test.ts` drives
 * the real plugin chain over a stubbed database. Only here is the per-key
 * grant a stored column, read back by the plugin's own resolver: a key
 * created with the tool unmentioned must store `false`
 * (`defaultMcpCustomToolsOff`; the plugin's own default is `true`), and only
 * a key whose row says `true` may reach the tool. And only here does the
 * create run through the real Media collection: its guards, its image sizes,
 * and the storage adapter's random suffix, which is why the answer is read
 * back from the row.
 *
 * **No real store or source is touched.** Blob is enabled with a dummy token
 * over an in-memory `@vercel/blob`, as in
 * `media-random-suffix-integration.test.ts`. The global `fetch` is replaced by
 * one that serves a PNG for the one source URL and fails the test for any
 * other. `next/cache` is stubbed, as in every file of this tier.
 *
 * Runs in the pg tier (`vitest run --root evals`) with `DATABASE_URI` set.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const connectionString = process.env.DATABASE_URI

const DUMMY_BLOB_TOKEN =
  'vercel_blob_rw_zzmcpingest241_notarealsecret00000000000000'
const ORIGIN = 'https://zzmcpingest241.public.blob.vercel-storage.com'
const MARKER = `zz-mcp-ingest-media-${randomUUID()}`
const SOURCE = `https://res.cloudinary.com/dgwdyrmsn/image/upload/v1/${MARKER}/cover-A.png`
const ALT = {
  cover: `${MARKER} cover`,
  offList: `${MARKER} off-list`,
  refused: `${MARKER} refused`,
}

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

type Pool = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>
}

type RpcAnswer = {
  error?: { code: number; message: string }
  result?: {
    content?: { text: string; type: string }[]
    isError?: boolean
    tools?: { name: string }[]
  }
}

describe('MCP ingestMedia integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(
      connectionString,
      'the e2e job must set DATABASE_URI, or this tier silently skips',
    ).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'POST /api/mcp ingestMedia (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let config: Awaited<typeof import('../src/payload.config').default>
    let png: Buffer
    const tickedKey = randomUUID()
    const defaultKey = randomUUID()
    const fetched: string[] = []
    const keyIds: number[] = []
    let userId: number | undefined
    const pool = () => (payload.db as unknown as { pool: Pool }).pool

    const mediaRows = async () =>
      (
        await pool().query(
          'select id, alt, filename, url, mime_type from media where alt = any($1::text[]) order by id',
          [Object.values(ALT)],
        )
      ).rows

    const cleanup = async () => {
      if (!payload) return
      const rows = await mediaRows()
      await pool().query('delete from media where id = any($1::int[])', [
        rows.map(({ id }) => id),
      ])
      for (const id of keyIds) {
        await payload.delete({
          collection: 'payload-mcp-api-keys',
          id,
          overrideAccess: true,
        })
      }
      if (userId !== undefined) {
        await payload.delete({
          collection: 'users',
          id: userId,
          overrideAccess: true,
        })
      }
    }

    const rpc = async (
      apiKey: string,
      message: Record<string, unknown>,
    ): Promise<RpcAnswer> => {
      const { handleEndpoints } = await import('payload')
      const response = await handleEndpoints({
        config,
        path: '/api/mcp',
        request: new Request('http://localhost:3000/api/mcp', {
          body: JSON.stringify({ id: 1, jsonrpc: '2.0', ...message }),
          headers: {
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          method: 'POST',
        }),
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      const data = text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice('data: '.length)
      return JSON.parse(data ?? text) as RpcAnswer
    }

    const ingest = (apiKey: string, args: Record<string, unknown>) =>
      rpc(apiKey, {
        method: 'tools/call',
        params: { arguments: args, name: 'ingestMedia' },
      })

    const refusal = (answer: RpcAnswer) =>
      answer.error
        ? answer.error.message
        : answer.result?.isError
          ? answer.result.content?.[0]?.text
          : undefined

    beforeAll(async () => {
      vi.stubEnv('BLOB_READ_WRITE_TOKEN', DUMMY_BLOB_TOKEN)
      vi.stubEnv('STORAGE_VERCEL_BLOB_BASE_URL', '')
      png = await sharp({
        create: {
          background: { b: 153, g: 102, r: 51 },
          channels: 3,
          height: 12,
          width: 16,
        },
      })
        .png()
        .toBuffer()
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown) => {
          const url = String(input)
          fetched.push(url)
          if (url !== SOURCE) throw new Error(`unexpected fetch: ${url}`)
          return new Response(new Uint8Array(png), {
            // A wrong claim on purpose: the stored type comes from the bytes.
            headers: { 'content-type': 'image/jpeg' },
          })
        }),
      )

      const { getPayload } = await import('payload')
      config = await (await import('../src/payload.config')).default
      payload = await getPayload({ config })
      const user = await payload.create({
        collection: 'users',
        overrideAccess: true,
        data: {
          email: `${MARKER}@example.test`,
          name: MARKER,
          password: randomUUID(),
        },
      })
      userId = user.id
      const ticked = await payload.create({
        collection: 'payload-mcp-api-keys',
        overrideAccess: true,
        data: {
          apiKey: tickedKey,
          enableAPIKey: true,
          label: `${MARKER} ticked`,
          'payload-mcp-tool': { ingestMedia: true },
          user: user.id,
        } as never,
      })
      keyIds.push(ticked.id)
      // Every other Media permission, and no word about the tool: what a key
      // made in /admin holds when nobody ticks the new box.
      const unticked = await payload.create({
        collection: 'payload-mcp-api-keys',
        overrideAccess: true,
        data: {
          apiKey: defaultKey,
          enableAPIKey: true,
          label: `${MARKER} default`,
          media: { create: true, find: true, update: true },
          user: user.id,
        } as never,
      })
      keyIds.push(unticked.id)
    }, 120_000)

    afterAll(async () => {
      try {
        await cleanup()
      } finally {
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

    it('stores the grant as off for a key created without it', async () => {
      const { rows } = await pool().query(
        'select label, payload_mcp_tool_ingest_media as granted, media_create from payload_mcp_api_keys where id = any($1::int[]) order by label',
        [keyIds],
      )
      expect(rows).toEqual([
        { granted: false, label: `${MARKER} default`, media_create: true },
        // The tool is its own grant: this key holds no Media permission.
        { granted: true, label: `${MARKER} ticked`, media_create: false },
      ])
    })

    it('hides the tool from a key that holds every Media permission but not the grant', async () => {
      fetched.length = 0
      const listed = await rpc(defaultKey, { method: 'tools/list' })
      const names = (listed.result?.tools ?? []).map((tool) => tool.name)
      expect(names).toContain('createMedia')
      expect(names).not.toContain('ingestMedia')

      const answer = await ingest(defaultKey, {
        alt: ALT.refused,
        url: SOURCE,
      })
      expect(refusal(answer)).toMatch(/not found/i)
      expect(fetched).toEqual([])
      expect(await mediaRows()).toEqual([])
    }, 60_000)

    it.each([
      {
        source: 'a different host',
        url: 'https://zz-241.invalid/cover.png',
        message: 'url host must be one of: res.cloudinary.com',
      },
      {
        source: 'a different Cloudinary account',
        url: 'https://res.cloudinary.com/demo/image/upload/cover.png',
        message: 'url must use the BP Portfolio Cloudinary account',
      },
    ])(
      'refuses $source before fetching or writing',
      async ({ url, message }) => {
        fetched.length = 0
        const answer = await ingest(tickedKey, { alt: ALT.offList, url })
        expect(answer.result?.isError).toBe(true)
        expect(refusal(answer)).toContain(message)
        expect(fetched).toEqual([])
        expect(await mediaRows()).toEqual([])
      },
      60_000,
    )

    it('creates one Media row for a ticked key and answers with the row as stored', async () => {
      fetched.length = 0
      const listed = await rpc(tickedKey, { method: 'tools/list' })
      expect((listed.result?.tools ?? []).map((tool) => tool.name)).toContain(
        'ingestMedia',
      )

      const answer = await ingest(tickedKey, {
        alt: ALT.cover,
        url: SOURCE,
      })

      expect(refusal(answer)).toBeUndefined()
      const text = answer.result?.content?.[0]?.text ?? ''
      const media = JSON.parse(
        /```json\n(.+)\n```/.exec(text)?.[1] ?? 'null',
      ) as { filename: string; id: number; url: string }
      expect(fetched).toEqual([SOURCE])

      const rows = await mediaRows()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        alt: ALT.cover,
        id: media.id,
        // The bytes are a PNG; the source claimed JPEG.
        mime_type: 'image/png',
      })
      // The adapter's random suffix is in the stored name, the answer names
      // the stored row, and that object exists in the store (#452).
      expect(media.filename).toMatch(
        new RegExp(`^${MARKER}-cover-A-Zq\\d+xRandomSuffix\\.png$`),
      )
      expect(rows[0].filename).toBe(media.filename)
      expect(media.url).toBe(`${ORIGIN}/${media.filename}`)
      expect(store.get(media.filename)?.equals(png)).toBe(true)
    }, 60_000)
  },
)
