// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AGENT_MEDIA_ERRORS } from '../src/access/agentMedia'

/**
 * An agent's upload through the REAL Blob adapter (#489; CodeRabbit round 1 on
 * #497).
 *
 * @remarks Every deployment stores media with the adapter, and the rest of the
 * pg tier runs without it. The difference matters to the agent rules: after it
 * has stored the bytes, the adapter writes the row's metadata back with the
 * uploader's own request, and the alt-only rule used to refuse that write.
 *
 * The Blob API here is a server on loopback and the token is made up, so
 * nothing can reach the shared store, whatever the environment holds. The
 * plugin reads its token when the config is imported, so this is a file of its
 * own.
 */

const connectionString = process.env.DATABASE_URI
const MARKER = 'zz-agent-blob'
const NAMES = [
  'BLOB_READ_WRITE_TOKEN',
  'STORAGE_VERCEL_BLOB_BASE_URL',
  'VERCEL_BLOB_API_URL',
] as const
const ORIGIN = 'https://store-489.invalid'

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}))

describe.skipIf(!connectionString)(
  'agent uploads with the Blob adapter on (real Payload, real Postgres)',
  () => {
    const ambient = Object.fromEntries(
      NAMES.map((name) => [name, process.env[name]]),
    )
    /** What reached the Blob API, as `METHOD target`. */
    const stored: string[] = []
    let blob: Server
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>
    let config: Awaited<typeof import('../src/payload.config').default>
    let handleEndpoints: typeof import('payload').handleEndpoints
    const tokens: Record<string, string> = {}
    const password = randomUUID()

    const call = async (
      method: string,
      path: string,
      as: string | null,
      body: unknown,
    ) => {
      const form = body instanceof FormData
      const response = await handleEndpoints({
        config,
        path: `/api${path}`,
        request: new Request(`http://localhost:3000/api${path}`, {
          method,
          headers: {
            ...(as ? { Authorization: `JWT ${tokens[as]}` } : {}),
            ...(form ? {} : { 'Content-Type': 'application/json' }),
          },
          body: form ? body : JSON.stringify(body),
        }),
      })
      const text = await response.text()
      return {
        json: JSON.parse(text) as Record<string, unknown>,
        status: response.status,
        text,
      }
    }

    const image = async (alt: string) => {
      const bytes = await sharp({
        create: { width: 4, height: 3, channels: 3, background: '#123456' },
      })
        .png()
        .toBuffer()
      const form = new FormData()
      form.set(
        'file',
        new File([new Uint8Array(bytes)], `${MARKER}.png`, {
          type: 'image/png',
        }),
      )
      form.set('_payload', JSON.stringify({ alt }))
      return form
    }

    const cleanup = async () => {
      if (!payload) return
      await payload.delete({
        collection: 'media',
        where: { filename: { like: MARKER } },
        overrideAccess: true,
      })
      await payload.delete({
        collection: 'users',
        where: { email: { like: MARKER } },
        overrideAccess: true,
      })
    }

    beforeAll(async () => {
      blob = createServer((request, response) => {
        const target = new URL(request.url ?? '/', 'http://blob.invalid')
        const pathname = target.searchParams.get('pathname') ?? ''
        stored.push(`${request.method} ${pathname || target.pathname}`)
        request.resume().on('end', () => {
          response.setHeader('Content-Type', 'application/json')
          response.end(
            JSON.stringify({ pathname, url: `${ORIGIN}/${pathname}` }),
          )
        })
      })
      await new Promise<void>((resolve) =>
        blob.listen(0, '127.0.0.1', () => resolve()),
      )
      const { port } = blob.address() as AddressInfo
      process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_store489_notasecret'
      process.env.STORAGE_VERCEL_BLOB_BASE_URL = ORIGIN
      process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${port}`

      const core = await import('payload')
      handleEndpoints = core.handleEndpoints
      config = await (await import('../src/payload.config')).default
      payload = await core.getPayload({ config })
      await cleanup()
      for (const role of ['owner', 'agent'] as const) {
        const { email } = await payload.create({
          collection: 'users',
          data: { email: `${MARKER}-${role}@example.test`, password, role },
        })
        const login = await call('POST', '/users/login', null, {
          email,
          password,
        })
        expect(login.status, login.text).toBe(200)
        tokens[role] = String(login.json.token)
      }
    }, 120_000)

    afterAll(async () => {
      try {
        await cleanup()
      } finally {
        await payload?.db?.destroy?.()
        await new Promise((resolve) => blob?.close(resolve))
        for (const name of NAMES) {
          if (ambient[name] === undefined) delete process.env[name]
          else process.env[name] = ambient[name]
        }
      }
    }, 60_000)

    it.each(['owner', 'agent'])('stores an upload by the %s', async (as) => {
      stored.length = 0
      const reply = await call('POST', '/media', as, await image(MARKER))
      expect(reply.status, reply.text).toBe(201)
      const doc = reply.json.doc as { filename: string; url: string }
      expect(stored).toEqual([`PUT ${doc.filename}`])
      expect(doc).toMatchObject({
        alt: MARKER,
        url: `${ORIGIN}/${doc.filename}`,
        width: 4,
      })
    })

    it('still lets an agent change only the alt text, and stores nothing for a refusal', async () => {
      const made = await call('POST', '/media', 'agent', await image(MARKER))
      const { filename, id } = made.json.doc as {
        filename: string
        id: number
      }
      stored.length = 0
      for (const body of [
        { createdAt: '2020-01-01T00:00:00.000Z' },
        { alt: 'x', focalX: 1 },
        await image('x'),
      ]) {
        const reply = await call('PATCH', `/media/${id}`, 'agent', body)
        expect(reply.status, reply.text).toBe(403)
        expect(Object.values(AGENT_MEDIA_ERRORS)).toContain(
          (reply.json.errors as { message: string }[])[0].message,
        )
      }
      const alt = await call('PATCH', `/media/${id}`, 'agent', {
        alt: `${MARKER} new`,
      })
      expect(alt.status, alt.text).toBe(200)
      expect(stored).toEqual([])
      expect(await payload.findByID({ collection: 'media', id })).toMatchObject(
        { alt: `${MARKER} new`, filename },
      )
    })
  },
)
