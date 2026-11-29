import type { CollectionBeforeOperationHook, PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import {
  AGENT_MEDIA_ERRORS,
  ownUploads,
  rasterTypeOf,
  refuseAgentFileWrites,
  stampUploader,
} from './agentMedia'

const agent = { id: 2, collection: 'users', role: 'agent' }
const owner = { id: 1, collection: 'users', role: 'owner' }

const SIGNATURES: [string, string, Buffer][] = [
  ['image/png', 'png', Buffer.from('\x89PNG\r\n\x1a\n....', 'latin1')],
  ['image/jpeg', 'jpg', Buffer.from('\xff\xd8\xff\xe0....', 'latin1')],
  ['image/jpeg', 'JPEG', Buffer.from('\xff\xd8\xff\xe0....', 'latin1')],
  ['image/gif', 'gif', Buffer.from('GIF89a....', 'latin1')],
  ['image/webp', 'webp', Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')],
  ['image/avif', 'avif', Buffer.from('\0\0\0\x20ftypavif\0', 'latin1')],
]

const run = (
  operation: string,
  req: Record<string, unknown>,
  args: Record<string, unknown> = {},
) =>
  refuseAgentFileWrites({
    args,
    collection: {},
    context: {},
    operation,
    req: { query: {}, user: agent, ...req } as unknown as PayloadRequest,
  } as unknown as Parameters<CollectionBeforeOperationHook>[0])

const file = (name: string, mimetype: string, data: Buffer) => ({
  data,
  mimetype,
  name,
  size: data.length,
})

describe('rasterTypeOf', () => {
  it.each(SIGNATURES)('%s (.%s)', (type, _extension, bytes) => {
    expect(rasterTypeOf(bytes)).toBe(type)
  })

  it.each([
    ['svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['pdf', '%PDF-1.4'],
    ['html', '<!doctype html>'],
    ['a RIFF that is not WebP', 'RIFF\0\0\0\0WAVEfmt '],
    ['an ISO file that is not AVIF', '\0\0\0\x20ftypheic'],
    ['nothing', ''],
  ])('%s is not a raster image', (_name, text) => {
    expect(rasterTypeOf(Buffer.from(text, 'latin1'))).toBeNull()
  })
})

describe('refuseAgentFileWrites (#489)', () => {
  it.each(SIGNATURES)('lets a real %s upload through (.%s)', (type, ext, b) => {
    expect(() =>
      run('create', { file: file(`a.${ext}`, type, b) }),
    ).not.toThrow()
  })

  it('stores an accepted upload under a name nobody can choose', () => {
    const names = [1, 2].map(() => {
      const req = {
        file: file('../My cover.png', 'image/png', SIGNATURES[0][2]),
        query: {},
        user: agent,
      }
      refuseAgentFileWrites({
        args: {},
        operation: 'create',
        req,
      } as unknown as Parameters<CollectionBeforeOperationHook>[0])
      return req.file.name
    })
    for (const name of names) {
      expect(name).toMatch(/^-My-cover-[0-9a-f-]{36}\.png$/)
    }
    expect(names[0]).not.toBe(names[1])
  })

  it.each([
    ['no file', undefined],
    ['another type', file('a.png', 'image/svg+xml', SIGNATURES[0][2])],
    ['another extension', file('a.svg', 'image/png', SIGNATURES[0][2])],
    ['no extension', file('a', 'image/png', SIGNATURES[0][2])],
    ['other bytes', file('a.png', 'image/png', Buffer.from('<svg/>'))],
    [
      'a client-upload reference',
      {
        ...file('a.png', 'image/png', SIGNATURES[0][2]),
        clientUploadContext: {},
      },
    ],
  ])('refuses a create with %s', (_name, upload) => {
    expect(() => run('create', { file: upload })).toThrow(
      AGENT_MEDIA_ERRORS.type,
    )
  })

  it('refuses a replacement, an edit of the file, a duplicate and a delete', () => {
    const png = file('a.png', 'image/png', SIGNATURES[0][2])
    expect(() => run('update', { file: png })).toThrow(
      AGENT_MEDIA_ERRORS.replace,
    )
    expect(() => run('update', { query: { uploadEdits: {} } })).toThrow(
      AGENT_MEDIA_ERRORS.replace,
    )
    expect(() => run('create', { file: png }, { duplicateFromID: 1 })).toThrow(
      AGENT_MEDIA_ERRORS.replace,
    )
    expect(() => run('delete', {})).toThrow(AGENT_MEDIA_ERRORS.delete)
    expect(() => run('update', {})).not.toThrow()
  })

  it('lets the Blob adapter write back what it stored, and nothing like it', () => {
    const data = { filename: 'stored.png', alt: 'x' }
    const context = { skipCloudStorage: true }
    const png = file('a.png', 'image/png', SIGNATURES[0][2])
    const writeBack = { data, overrideAccess: true }
    expect(() => run('update', { context }, writeBack)).not.toThrow()
    for (const [req, args] of [
      [{ context }, { data }],
      [{ context }, { data, overrideAccess: false }],
      [{ context: {} }, writeBack],
    ]) {
      expect(() => run('update', req, args)).toThrow(AGENT_MEDIA_ERRORS.edit)
    }
    expect(() => run('update', { context, file: png }, writeBack)).toThrow(
      AGENT_MEDIA_ERRORS.replace,
    )
  })

  it('does not concern anyone else', () => {
    expect(() => run('create', { user: owner })).not.toThrow()
    expect(() => run('delete', { user: null })).not.toThrow()
  })
})

describe('who uploaded a row', () => {
  const stamp = (
    operation: 'create' | 'update',
    user: unknown,
    originalDoc?: unknown,
  ) =>
    (
      stampUploader({
        data: { uploadedBy: 99 },
        operation,
        originalDoc,
        req: { user } as unknown as PayloadRequest,
      } as unknown as Parameters<typeof stampUploader>[0]) as {
        uploadedBy: unknown
      }
    ).uploadedBy

  it('is the signed-in agent at create, never what the caller sent', () => {
    expect(stamp('create', agent)).toBe(2)
    expect(stamp('create', owner)).toBeNull()
    expect(stamp('create', null)).toBeNull()
    expect(stamp('create', { id: 7, collection: 'payload-mcp-api-keys' })).toBe(
      null,
    )
  })

  it('never changes afterwards', () => {
    expect(stamp('update', owner, { uploadedBy: 2 })).toBe(2)
    expect(stamp('update', agent, {})).toBeNull()
  })

  it('decides which rows an agent may edit', () => {
    const update = (user: unknown) =>
      ownUploads({ req: { user } as unknown as PayloadRequest })
    expect(update(owner)).toBe(true)
    expect(update(agent)).toEqual({ uploadedBy: { equals: 2 } })
    expect(update({ id: 2, collection: 'users' })).toBe(false)
    expect(update(null)).toBe(false)
  })
})
