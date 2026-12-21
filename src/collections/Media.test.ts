// @vitest-environment node
import type { PayloadRequest } from 'payload'

import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/revalidateCollection', () => ({
  revalidateCollectionTag: () => () => undefined,
  revalidateCollectionTagDelete: () => () => undefined,
}))

import {
  MEDIA_CREATE_WITHOUT_UPLOAD_ERROR,
  MEDIA_STORAGE_COORDINATES_ERROR,
  MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR,
  MEDIA_UPLOAD_EDITS_REFETCH_ERROR,
  Media,
  refuseCreateWithoutUpload,
  refuseFilelessFileRewrite,
  refuseStorageCoordinateUpload,
  refuseStorageCoordinateWrite,
  refuseUploadEditsRefetch,
} from '@/collections/Media'

/**
 * The Media create and update guards (#242) at the hook boundary.
 *
 * @remarks This pins the decision table — which operation, which `req.file`,
 * which `data` — and that the hook is wired where it runs before Payload's
 * `generateFileData`. Whether a real create with a real file still succeeds,
 * and whether the refusal reaches a caller of the real Local API, is pinned one
 * tier down, against Postgres: `evals/media-create-guard-integration.test.ts`.
 */

type HookArgs = Parameters<typeof refuseCreateWithoutUpload>[0]

const METADATA = {
  alt: 'cover',
  url: 'https://store.public.blob.vercel-storage.com/cover-ds-A.png',
  filename: 'cover-ds-A.png',
  mimeType: 'image/png',
  width: 2048,
  height: 1152,
  filesize: 2326456,
}

const run = (
  operation: string,
  data: Record<string, unknown>,
  file?: PayloadRequest['file'],
) =>
  refuseCreateWithoutUpload({
    args: { data },
    operation,
    req: { file } as PayloadRequest,
  } as unknown as HookArgs)

const aFile = {
  data: Buffer.from([137, 80, 78, 71]),
  mimetype: 'image/png',
  name: 'cover.png',
  size: 4,
} as PayloadRequest['file']

describe('refuseCreateWithoutUpload (#242)', () => {
  it('refuses a create carrying the full metadata shape with no file — the staging-176 call', () => {
    expect(() => run('create', METADATA)).toThrow(
      MEDIA_CREATE_WITHOUT_UPLOAD_ERROR,
    )
  })

  it.each(['url', 'filename', 'mimeType', 'filesize', 'width', 'height'])(
    'refuses a fileless create carrying only `%s`',
    (field) => {
      expect(() =>
        run('create', {
          alt: 'x',
          [field]: METADATA[field as keyof typeof METADATA],
        }),
      ).toThrow(expect.objectContaining({ status: 400, isPublic: true }))
    },
  )

  it('names the ingest route, so an MCP caller relaying error.message learns the supported path', () => {
    expect(MEDIA_CREATE_WITHOUT_UPLOAD_ERROR).toContain(
      'POST /api/media/ingest',
    )
  })

  it('names the ingestMedia tool in every refusal, the one path a caller with only an MCP key can take (#241)', () => {
    for (const message of [
      MEDIA_CREATE_WITHOUT_UPLOAD_ERROR,
      MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR,
      MEDIA_UPLOAD_EDITS_REFETCH_ERROR,
    ]) {
      expect(message).toContain(
        'use the ingestMedia MCP tool or POST /api/media/ingest.',
      )
    }
  })

  it('lets a create with a file through, whatever metadata it carries', () => {
    const args = run('create', METADATA, aFile)
    expect(args).toEqual({ data: METADATA })
  })

  it('lets a fileless create with no file metadata through (Payload then reports the missing file itself)', () => {
    expect(run('create', { alt: 'x' })).toEqual({ data: { alt: 'x' } })
    // The admin's Duplicate posts `{}`.
    expect(run('create', {})).toEqual({ data: {} })
  })

  it('never fires on an update, even one carrying file metadata', () => {
    expect(run('update', { alt: 'new alt', filename: 'x.png' })).toEqual({
      data: { alt: 'new alt', filename: 'x.png' },
    })
  })

  it('treats null metadata as absent', () => {
    expect(run('create', { alt: 'x', url: null })).toEqual({
      data: { alt: 'x', url: null },
    })
  })

  it('is wired as a beforeOperation hook, which runs before generateFileData', () => {
    // `includes` + `toBe(true)`, not `toContain`: `expect(undefined)
    // .toContain(fn)` PASSES on vitest 4.1 (measured while proving this test
    // fails without the wiring), so it cannot catch the hook being dropped.
    expect(
      Media.hooks?.beforeOperation?.includes(refuseCreateWithoutUpload),
    ).toBe(true)
  })
})

type UpdateHookArgs = Parameters<typeof refuseFilelessFileRewrite>[0]

const STORED = {
  id: 7,
  alt: 'cover',
  filename: 'my-post-cover-A.png',
  mimeType: 'image/png',
  filesize: 2326456,
  width: 2048,
  height: 1152,
  focalX: 50,
  focalY: 50,
}

const runUpdate = (
  data: Record<string, unknown>,
  {
    file,
    operation = 'update',
    context = {},
  }: {
    file?: PayloadRequest['file']
    operation?: string
    context?: Record<string, unknown>
  } = {},
) =>
  refuseFilelessFileRewrite({
    context,
    data,
    operation,
    originalDoc: STORED,
    req: { file } as PayloadRequest,
  } as unknown as UpdateHookArgs)

describe('refuseFilelessFileRewrite (#242, update path)', () => {
  it('refuses a fileless update that re-points filename away from the stored one', () => {
    expect(() => runUpdate({ filename: 'other-post-cover-A.png' })).toThrow(
      MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR,
    )
  })

  it('refuses the addendum-2 shape: url + new filename, no file', () => {
    expect(() =>
      runUpdate({
        url: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        filename: 'zz-new.jpg',
      }),
    ).toThrow(expect.objectContaining({ status: 400, isPublic: true }))
  })

  it.each([
    ['mimeType', 'image/jpeg'],
    ['filesize', 999],
    ['width', 4096],
    ['height', 1],
  ])('refuses a fileless metadata-only rewrite of `%s`', (field, value) => {
    expect(() => runUpdate({ [field]: value })).toThrow(
      MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR,
    )
  })

  it('names the ingest route', () => {
    expect(MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR).toContain(
      'POST /api/media/ingest',
    )
  })

  it('passes alt and focal-point edits', () => {
    expect(runUpdate({ alt: 'new alt' })).toEqual({ alt: 'new alt' })
    expect(runUpdate({ focalX: 30, focalY: 70 })).toEqual({
      focalX: 30,
      focalY: 70,
    })
  })

  it('passes the file fields sent back unchanged (a client round-tripping the doc)', () => {
    const { id: _id, ...roundTrip } = STORED
    expect(runUpdate({ ...roundTrip, alt: 'edited' })).toEqual({
      ...roundTrip,
      alt: 'edited',
    })
    // A form may stringify numbers; the stored value is what counts.
    expect(runUpdate({ filesize: '2326456', width: '2048' })).toEqual({
      filesize: '2326456',
      width: '2048',
    })
  })

  it('passes a url-only update (Payload recomputes the stored url from filename; pinned on the pg tier)', () => {
    expect(runUpdate({ url: 'https://elsewhere.test/x.png' })).toEqual({
      url: 'https://elsewhere.test/x.png',
    })
  })

  it('passes any update that carries a file (a real re-upload)', () => {
    expect(
      runUpdate({ filename: 'replacement.png', filesize: 10 }, { file: aFile }),
    ).toEqual({ filename: 'replacement.png', filesize: 10 })
  })

  it("passes the storage adapter's own write-back (context.skipCloudStorage)", () => {
    expect(
      runUpdate(
        { filename: 'my-post-cover-A-x7Yz.png' },
        { context: { skipCloudStorage: true } },
      ),
    ).toEqual({ filename: 'my-post-cover-A-x7Yz.png' })
  })

  it('never fires on a create (the create guard owns that)', () => {
    expect(
      runUpdate({ filename: 'other.png' }, { operation: 'create' }),
    ).toEqual({ filename: 'other.png' })
  })

  it('is wired as a beforeValidate hook, where Payload hands it the stored doc', () => {
    expect(
      Media.hooks?.beforeValidate?.includes(refuseFilelessFileRewrite),
    ).toBe(true)
  })
})

type RefetchHookArgs = Parameters<typeof refuseUploadEditsRefetch>[0]

/** The row as `findByID` returns it — `url` already through `afterRead`. */
const AS_READ = {
  ...STORED,
  url: '/api/media/file/my-post-cover-A.png',
}

const CROP = {
  crop: { x: 0, y: 0, width: 50, height: 50, unit: '%' },
  widthInPixels: 1024,
  heightInPixels: 576,
}

const runRefetch = (
  args: Record<string, unknown>,
  {
    file,
    operation = 'update',
    query = { uploadEdits: CROP },
    stored = AS_READ,
  }: {
    file?: PayloadRequest['file']
    operation?: string
    query?: Record<string, unknown>
    stored?: Record<string, unknown> | null
  } = {},
) => {
  const findByID = vi.fn(async () => stored)
  const result = refuseUploadEditsRefetch({
    args,
    collection: { slug: 'media' },
    operation,
    req: { file, query, payload: { findByID } } as unknown as PayloadRequest,
  } as unknown as RefetchHookArgs)
  return { result, findByID }
}

describe('refuseUploadEditsRefetch (#270, update path under ?uploadEdits)', () => {
  it("refuses a crop whose body url is not the row's own — the re-fetch would pull it server-side", async () => {
    const { result } = runRefetch({
      id: 7,
      data: {
        url: 'https://attacker.example/x.png',
        filename: AS_READ.filename,
      },
    })
    await expect(result).rejects.toMatchObject({
      message: MEDIA_UPLOAD_EDITS_REFETCH_ERROR,
      status: 400,
      isPublic: true,
    })
  })

  it('refuses a crop whose body filename names another file — the bytes would be written there', async () => {
    const { result } = runRefetch({
      id: 7,
      data: {
        url: '/api/media/file/other-post-cover.png',
        filename: 'other-post-cover.png',
      },
    })
    await expect(result).rejects.toThrow(MEDIA_UPLOAD_EDITS_REFETCH_ERROR)
  })

  it('refuses a focal-point-only uploadEdits carrying a foreign url (a changed focal point re-fetches too)', async () => {
    const { result } = runRefetch(
      { id: 7, data: { url: 'https://attacker.example/x.png' } },
      { query: { uploadEdits: { focalPoint: { x: 10, y: 90 } } } },
    )
    await expect(result).rejects.toThrow(MEDIA_UPLOAD_EDITS_REFETCH_ERROR)
  })

  it('refuses a where (bulk) update carrying url or filename under uploadEdits, without reading any row', async () => {
    const { result, findByID } = runRefetch({
      where: { id: { in: [7, 8] } },
      data: { url: AS_READ.url, filename: AS_READ.filename },
    })
    await expect(result).rejects.toThrow(MEDIA_UPLOAD_EDITS_REFETCH_ERROR)
    expect(findByID).not.toHaveBeenCalled()
  })

  it("passes the admin's crop: the doc as read, both fields matching the stored row", async () => {
    const { id: _id, ...asRead } = AS_READ
    const args = { id: 7, data: { ...asRead, alt: 'cover' } }
    const { result, findByID } = runRefetch(args)
    await expect(result).resolves.toBe(args)
    expect(findByID).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'media', id: 7, depth: 0 }),
    )
  })

  it("passes the admin's focal-point edit sent with uploadEdits and the doc as read", async () => {
    const { id: _id, ...asRead } = AS_READ
    const args = { id: 7, data: { ...asRead, focalX: 10, focalY: 90 } }
    const { result } = runRefetch(args, {
      query: { uploadEdits: { focalPoint: { x: 10, y: 90 } } },
    })
    await expect(result).resolves.toBe(args)
  })

  it('passes an update with neither url nor filename (Payload has nothing to fetch), without reading the row', async () => {
    const args = { id: 7, data: { alt: 'new alt' } }
    const { result, findByID } = runRefetch(args)
    await expect(result).resolves.toBe(args)
    expect(findByID).not.toHaveBeenCalled()
  })

  it('ignores updates without an uploadEdits object, updates with a file, and creates', async () => {
    const foreign = {
      id: 7,
      data: { url: 'https://attacker.example/x.png', filename: 'x.png' },
    }
    for (const opts of [
      { query: {} },
      { query: { uploadEdits: 'crop' } },
      { file: aFile },
      { operation: 'create' },
    ]) {
      const { result, findByID } = runRefetch(foreign, opts)
      await expect(result).resolves.toBe(foreign)
      expect(findByID).not.toHaveBeenCalled()
    }
  })

  it('leaves an id that finds no row to Payload, which 404s before it would fetch', async () => {
    const args = { id: 999, data: { url: 'https://attacker.example/x.png' } }
    const { result } = runRefetch(args, { stored: null })
    await expect(result).resolves.toBe(args)
  })

  it("names the ingest route and the upload path, in its own words (not the update guard's)", () => {
    expect(MEDIA_UPLOAD_EDITS_REFETCH_ERROR).toContain('POST /api/media/ingest')
    expect(MEDIA_UPLOAD_EDITS_REFETCH_ERROR).toContain('upload a new file')
    expect(MEDIA_UPLOAD_EDITS_REFETCH_ERROR).not.toBe(
      MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR,
    )
  })

  it('is wired as a beforeOperation hook, which runs before generateFileData re-fetches', () => {
    expect(
      Media.hooks?.beforeOperation?.includes(refuseUploadEditsRefetch),
    ).toBe(true)
  })
})

type CoordinateHookArgs = Parameters<typeof refuseStorageCoordinateWrite>[0]

/** A flat row as Payload stores it since 3.90 (#257, #339). */
const FLAT = { ...STORED, prefix: '', _objectKey: null }

const runCoordinates = (
  data: Record<string, unknown>,
  {
    file,
    operation = 'update',
    context = {},
    originalDoc = FLAT,
  }: {
    file?: PayloadRequest['file']
    operation?: string
    context?: Record<string, unknown>
    originalDoc?: Record<string, unknown> | undefined
  } = {},
) =>
  refuseStorageCoordinateWrite({
    context,
    data,
    operation,
    originalDoc: operation === 'create' ? undefined : originalDoc,
    req: { file } as PayloadRequest,
  } as unknown as CoordinateHookArgs)

describe('refuseStorageCoordinateWrite (#339, Media stays flat)', () => {
  it.each([
    ['prefix', 'other-folder'],
    ['_objectKey', 'other-key'],
  ])(
    'refuses a fileless update that sets `%s` — the release review F1 shape',
    (field, value) => {
      expect(() => runCoordinates({ [field]: value })).toThrow(
        expect.objectContaining({
          message: MEDIA_STORAGE_COORDINATES_ERROR,
          status: 400,
          isPublic: true,
        }),
      )
    },
  )

  it('refuses the round-trip shape with one coordinate changed', () => {
    const { id: _id, ...roundTrip } = FLAT
    expect(() =>
      runCoordinates({ ...roundTrip, alt: 'edited', prefix: 'elsewhere' }),
    ).toThrow(MEDIA_STORAGE_COORDINATES_ERROR)
  })

  it('refuses a re-upload that moves the row under a prefix or object key', () => {
    for (const data of [{ prefix: 'folder' }, { _objectKey: 'key' }]) {
      expect(() => runCoordinates(data, { file: aFile })).toThrow(
        MEDIA_STORAGE_COORDINATES_ERROR,
      )
    }
  })

  it.each([
    ['prefix', 'folder'],
    ['_objectKey', 'key'],
  ])(
    'refuses a create that supplies a non-empty `%s`, with or without a file',
    (field, value) => {
      for (const file of [aFile, undefined]) {
        expect(() =>
          runCoordinates(
            { alt: 'a', [field]: value },
            { file, operation: 'create' },
          ),
        ).toThrow(MEDIA_STORAGE_COORDINATES_ERROR)
      }
    },
  )

  it('refuses a fileless update that clears a stored coordinate — that re-points the url too', () => {
    expect(() =>
      runCoordinates(
        { prefix: '' },
        { originalDoc: { ...FLAT, prefix: 'legacy' } },
      ),
    ).toThrow(MEDIA_STORAGE_COORDINATES_ERROR)
  })

  it('passes a normal upload: empty prefix, no object key', () => {
    for (const data of [
      { alt: 'a' },
      { alt: 'a', prefix: '' },
      { alt: 'a', prefix: '', _objectKey: null },
    ]) {
      expect(
        runCoordinates(data, { file: aFile, operation: 'create' }),
      ).toEqual(data)
    }
  })

  it('passes alt edits and an unchanged round-trip, flat or not', () => {
    const { id: _id, ...roundTrip } = FLAT
    expect(runCoordinates({ alt: 'edited' })).toEqual({ alt: 'edited' })
    expect(runCoordinates({ ...roundTrip, alt: 'edited' })).toEqual({
      ...roundTrip,
      alt: 'edited',
    })
    // `''`, null and absent are one value: a flat row.
    expect(runCoordinates({ prefix: null, _objectKey: '' })).toEqual({
      prefix: null,
      _objectKey: '',
    })
    const legacy = { ...FLAT, prefix: 'legacy', _objectKey: 'k' }
    expect(
      runCoordinates(
        { prefix: 'legacy', _objectKey: 'k', alt: 'x' },
        { originalDoc: legacy },
      ),
    ).toEqual({ prefix: 'legacy', _objectKey: 'k', alt: 'x' })
  })

  it('passes a re-upload that flattens a stored coordinate', () => {
    expect(
      runCoordinates(
        { prefix: '' },
        { file: aFile, originalDoc: { ...FLAT, prefix: 'legacy' } },
      ),
    ).toEqual({ prefix: '' })
  })

  it("does not exempt the adapter's write-back: it never carries coordinates", () => {
    expect(() =>
      runCoordinates(
        { prefix: 'folder' },
        { context: { skipCloudStorage: true } },
      ),
    ).toThrow(MEDIA_STORAGE_COORDINATES_ERROR)
  })

  it('names the upload path and the flat-storage rule', () => {
    expect(MEDIA_STORAGE_COORDINATES_ERROR).toMatch(/prefix/)
    expect(MEDIA_STORAGE_COORDINATES_ERROR).toMatch(/_objectKey/)
  })

  it('is wired as a beforeValidate hook, where Payload hands it the stored doc', () => {
    expect(
      Media.hooks?.beforeValidate?.includes(refuseStorageCoordinateWrite),
    ).toBe(true)
  })
})

type CoordinateUploadArgs = Parameters<typeof refuseStorageCoordinateUpload>[0]

const runCoordinateUpload = (
  args: Record<string, unknown>,
  {
    file,
    operation = 'update',
    query = {},
    stored = FLAT,
  }: {
    file?: PayloadRequest['file']
    operation?: string
    query?: Record<string, unknown>
    stored?: Record<string, unknown> | null
  } = {},
) => {
  const findByID = vi.fn(async () => stored)
  const result = refuseStorageCoordinateUpload({
    args,
    collection: { slug: 'media' },
    operation,
    req: { file, query, payload: { findByID } } as unknown as PayloadRequest,
  } as unknown as CoordinateUploadArgs)
  return { result, findByID }
}

describe('refuseStorageCoordinateUpload (#339, CodeRabbit round 1 on #340)', () => {
  it.each([
    ['prefix', 'folder'],
    ['_objectKey', 'key'],
  ])(
    'refuses a replacement upload by id that sets `%s`, before Payload deletes the stored file',
    async (field, value) => {
      const { result } = runCoordinateUpload(
        { id: 7, data: { [field]: value } },
        { file: aFile },
      )
      await expect(result).rejects.toMatchObject({
        message: MEDIA_STORAGE_COORDINATES_ERROR,
        status: 400,
      })
    },
  )

  it('refuses the same under an uploadEdits query, whose re-fetch also deletes the stored file', async () => {
    const { result } = runCoordinateUpload(
      { id: 7, data: { prefix: 'folder' } },
      { query: { uploadEdits: { crop: {} } } },
    )
    await expect(result).rejects.toThrow(MEDIA_STORAGE_COORDINATES_ERROR)
  })

  it('refuses any non-empty coordinate on a bulk update with a file, without reading a row', async () => {
    const { result, findByID } = runCoordinateUpload(
      { where: { id: { equals: 7 } }, data: { _objectKey: 'k' } },
      { file: aFile },
    )
    await expect(result).rejects.toThrow(MEDIA_STORAGE_COORDINATES_ERROR)
    expect(findByID).not.toHaveBeenCalled()
  })

  it('passes a replacement upload that sends the stored coordinates back, or flattens them', async () => {
    const legacy = { ...FLAT, prefix: 'legacy' }
    for (const data of [{ prefix: 'legacy', alt: 'x' }, { prefix: '' }, {}]) {
      const args = { id: 7, data }
      const { result } = runCoordinateUpload(args, {
        file: aFile,
        stored: legacy,
      })
      await expect(result).resolves.toBe(args)
    }
  })

  it('leaves fileless updates and creates to refuseStorageCoordinateWrite, without reading a row', async () => {
    for (const [operation, file] of [
      ['update', undefined],
      ['create', aFile],
    ] as const) {
      const args = { id: 7, data: { prefix: 'folder' } }
      const { result, findByID } = runCoordinateUpload(args, {
        file,
        operation,
      })
      await expect(result).resolves.toBe(args)
      expect(findByID).not.toHaveBeenCalled()
    }
  })

  it('leaves an id that finds no row to Payload, which 404s before it deletes', async () => {
    const args = { id: 999, data: { prefix: 'folder' } }
    const { result } = runCoordinateUpload(args, { file: aFile, stored: null })
    await expect(result).resolves.toBe(args)
  })

  it('is wired as a beforeOperation hook, which runs before Payload deletes the stored file', () => {
    expect(
      Media.hooks?.beforeOperation?.includes(refuseStorageCoordinateUpload),
    ).toBe(true)
  })
})
