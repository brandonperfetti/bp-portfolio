import type {
  CollectionBeforeOperationHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
} from 'payload'

import { APIError } from 'payload'

import { anyone } from '@/access/anyone'
import { authenticated } from '@/access/authenticated'
import {
  revalidateCollectionTag,
  revalidateCollectionTagDelete,
} from '@/hooks/revalidateCollection'
import {
  pointMediaUrlAtReadOnlyOrigin,
  refuseFileWriteInReadOnlyMedia,
  refuseUploadInReadOnlyMedia,
} from '@/lib/storage/readOnlyMedia'

/**
 * The upload-derived fields a caller can put in `data` without sending a file.
 * Payload fills every one of them itself from the bytes of a real upload.
 */
const FILE_METADATA_FIELDS = [
  'url',
  'filename',
  'mimeType',
  'filesize',
  'width',
  'height',
] as const

/** The refusal text, exported so tests pin the exact wording callers see. */
export const MEDIA_CREATE_WITHOUT_UPLOAD_ERROR =
  'Media rows are created from an upload. To attach an image from a URL use the ingestMedia MCP tool or POST /api/media/ingest.'

/**
 * Payload's own refusal of a create that carries a URL to fetch, raised by
 * `upload.pasteURL: false` below (payload 3.94.2
 * `uploads/generateFileData.js:78-81`). Exported so tests pin the exact text
 * REST and MCP callers see.
 */
export const MEDIA_CREATE_FROM_URL_ERROR =
  'Uploading files from URLs is disabled for this collection.'

/**
 * Refuse a Media create that carries file metadata but no file (#242).
 *
 * @remarks **Which callers this hook still sees (corrected 2026-12-02,
 * #533).** Since payload 3.94.2 an access-enforced create — REST, the MCP
 * `createMedia` tool, any `overrideAccess: false` call — keeps
 * `{ filename, url }` aside as its own fetch source and strips both (and
 * `sizes`) from `data` before any `beforeOperation` hook runs
 * (`collections/operations/create.js:34-52`,
 * `uploads/sanitizeUploadData.js:5-13` sets them aside, `:76-78` strips them). So on those paths this hook never
 * sees `filename` or `url`, and a create carrying only those two (plus
 * `alt`) passed it and Payload fetched the caller's URL (measured on the pg
 * tier, `evals/media-url-create-guard-integration.test.ts`). That case is
 * refused by `upload.pasteURL: false` on the collection, which Payload checks
 * before any fetch with a 400 of its own (`MEDIA_CREATE_FROM_URL_ERROR`).
 * This hook still refuses, with its own text naming the ingest tool and route,
 * `mimeType`/`filesize`/`width`/`height` on those paths (Payload does not
 * strip them) and all six fields on the privileged Local API
 * (`overrideAccess: true`: scripts, seeds, server code), where `data`
 * arrives unchanged. Do not rely on the history below for the access-enforced
 * ordering; it describes payload 3.88.0.
 *
 * @remarks Without this, the generated MCP `createMedia` called with `alt`,
 * `url`, `filename`, `mimeType`, `width`, `height` and `filesize` (and no
 * file) is accepted (staging media 176, measured 2026-09-23 on #237).
 *
 * Corrected 2026-09-27: an earlier version of this remark said such a create
 * "mints a row with no bytes behind it" because the storage adapter uploads
 * only `req.file`; do not rely on that. What payload 3.88.0 does: given a
 * `filename` + `url` and no file, `generateFileData` fetches the `url`
 * server-side (`getExternalFile`, any public host — no allowlist), throws if
 * the fetch fails, and on success puts the fetched bytes on `req.file`
 * (`generateFileData.js:262,285`) under the caller's `filename`, with
 * `overwriteExistingFiles` forced on so no safe-name suffix is added
 * (`:68,76,190`). The storage adapter's `afterChange` then uploads `req.file`
 * (`plugin-cloud-storage` `hooks/afterChange.js:10`). Measured on local disk
 * (no Blob token), the create stored the fetched bytes at that filename. So
 * the hazard is a server-side fetch of an arbitrary URL written to a
 * caller-chosen path in the store, bypassing the ingest path's guard rails —
 * not a row without bytes.
 *
 * Guarded on the presence of the file, not on the caller, so every path that
 * sends bytes — admin uploads, the ingest path's and the scripts' Local API
 * `payload.create({ file })` (Local API sets `req.file` from `file`) — is
 * untouched, and updates never reach it. The admin's Duplicate posts `{}` as
 * `data`, so it carries none of these fields and passes too. (Added
 * 2026-09-27: the update-path counterpart is `refuseFilelessFileRewrite`
 * below — a fileless update does not fetch, but it can re-point the row.)
 *
 * It is a `beforeOperation` hook, not `beforeValidate`/`beforeChange`, because
 * Payload's create runs `generateFileData` BEFORE those hooks, and with no file
 * but a `filename` + `url` in `data` that step itself fetches the caller's URL
 * server-side (`generateFileData` → `getExternalFile`, payload 3.88.0). Refusing
 * here stops the request before any fetch. An `APIError` (400, public) rather
 * than a field `ValidationError`, because the MCP tool relays only
 * `error.message` and a `ValidationError`'s message names the field, not the
 * supported path.
 */
export const refuseCreateWithoutUpload: CollectionBeforeOperationHook = ({
  args,
  operation,
  req,
}) => {
  if (operation !== 'create' || req.file) {
    return args
  }
  const data = (args as { data?: Record<string, unknown> }).data ?? {}
  const carried = FILE_METADATA_FIELDS.filter(
    (field) => data[field] !== undefined && data[field] !== null,
  )
  if (carried.length > 0) {
    throw new APIError(
      MEDIA_CREATE_WITHOUT_UPLOAD_ERROR,
      400,
      { carried },
      true,
    )
  }
  return args
}

/**
 * The stored fields that describe a row's bytes. An update may carry them
 * unchanged (a client round-tripping the doc), but only an upload may change
 * them. `url` is not listed because a caller-sent `url` is never stored: the
 * `url` field's own `beforeChange` hook recomputes it from `filename` on
 * every write. Corrected 2026-09-27 (CodeRabbit round 1 on #271): this said
 * "the storage adapter recomputes it" — do not rely on that wording; it is
 * the mechanism only with a Blob token (`plugin-cloud-storage` `hooks/beforeChange.js:7-13`, through
 * `generateFileURL`; `[source]`, unmeasured). Without one the adapter is off
 * and payload's own upload `url` field recomputes it
 * (`uploads/getBaseFields.js:108-116` → `generateFilePathOrURL.js:11-24`;
 * with `serverURL` unset no value counts as external) — measured on local
 * disk: a fileless `url`-only update, by id and by `where`, leaves the column
 * at `/api/media/file/<filename>`. What a body `url` can do is drive a
 * re-fetch under `uploadEdits`; `refuseUploadEditsRefetch` owns that.
 * `prefix` and `_objectKey` (Payload 3.90) also decide where the bytes are,
 * but they are not listed either: Media is kept flat, so they are refused by
 * a stricter rule of their own, `refuseStorageCoordinateWrite` (#339).
 */
const FILE_IDENTITY_FIELDS = [
  'filename',
  'mimeType',
  'filesize',
  'width',
  'height',
] as const

/** The update refusal text, exported so tests pin the exact wording. */
export const MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR =
  "A Media row's file is changed by uploading a new one, not by editing its filename or file metadata. To attach an image from a URL use the ingestMedia MCP tool or POST /api/media/ingest."

/** Same value for our purposes: both absent, or equal once stringified. */
const sameStoredValue = (incoming: unknown, stored: unknown): boolean =>
  (incoming ?? null) === null
    ? (stored ?? null) === null
    : String(incoming) === String(stored ?? '')

/**
 * Refuse a Media update that re-points the row at another file, or rewrites
 * the file's metadata, without an upload (#242, added 2026-09-27).
 *
 * @remarks Measured on local disk on 2026-09-27 (wave 9 lane D, addendum 2): a
 * fileless `payload.update` — what the MCP `updateMedia` tool calls, by id or
 * by `where` — carrying a new `filename` succeeded, fetched nothing, wrote
 * nothing, and left the row naming a path with no bytes of its own while
 * orphaning its old file. One carrying `mimeType`/`filesize`/`width`/`height`
 * rewrote them to whatever was sent. On Blob the re-pointed `url` resolves to
 * whatever object sits at that path in the shared store (`[source]`: with no
 * `req.file` the cloud-storage `afterChange` neither uploads nor deletes) —
 * the same plausible-but-not-its-own row the create guard exists for.
 *
 * Refused: any of `filename`, `mimeType`, `filesize`, `width`, `height` that
 * DIFFERS from the stored value, with no file on the request. Metadata-only
 * rewrites are refused too, not only a changed `filename`: those five fields
 * describe the bytes, Payload itself only ever writes them from a file
 * (`generateFileData`, which runs with `req.file` set), and a fileless write
 * can only make them disagree with the bytes that are served — width and
 * height feed image layout and OG metadata. Passed: `alt`, focal point and
 * every other field but the storage coordinates `prefix` and `_objectKey`,
 * which `refuseStorageCoordinateWrite` refuses (#339); any of the five sent back UNCHANGED (a client
 * round-tripping the doc — and Payload itself: measured 2026-09-27, the
 * `data` this hook sees on an alt-only or focal-only Local API update already
 * carries the stored file fields, so a presence check here would refuse every
 * update; the comparison is load-bearing); any update with a file (a real re-upload sets
 * `req.file`, and Payload fills these from it).
 *
 * Also passed: the storage adapter's own metadata write-back, which runs
 * with `context.skipCloudStorage` set and `req.file` cleared right after it
 * uploaded the bytes (`plugin-cloud-storage` `hooks/afterChange.js`). With
 * `addRandomSuffix` on, that write-back changes `filename` to the suffixed
 * name the Blob store chose (`uploadFile.js`); on for Blob since #452
 * (`lib/storage/mediaBlobStorage.ts`), so this exemption lets every Blob upload
 * finish. `context` is server-side only — no request body can set it.
 *
 * A `beforeValidate` hook, not `beforeOperation` like the create guard,
 * because the comparison needs the stored doc and Payload hands it to
 * `beforeValidate` per document, for id and `where` updates alike. Nothing
 * earlier in the update path fetches or writes for this shape (measured in
 * addendum 2; `updateByID.js:98-106` passes no `originalDoc` to
 * `generateFileData`) — unless the request carries an `uploadEdits` query.
 * Corrected 2026-09-27 (CodeRabbit round 1 on #271, #270): this said that path
 * was "unmeasured and not covered" — do not rely on that; it is now measured
 * and guarded one step earlier by `refuseUploadEditsRefetch`, because that
 * re-fetch sets `req.file` and so passes this hook.
 */
export const refuseFilelessFileRewrite: CollectionBeforeValidateHook = ({
  context,
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'update' || req.file || context?.skipCloudStorage) {
    return data
  }
  const incoming = (data ?? {}) as Record<string, unknown>
  const stored = (originalDoc ?? {}) as Record<string, unknown>
  const changed = FILE_IDENTITY_FIELDS.filter(
    (field) =>
      incoming[field] !== undefined &&
      !sameStoredValue(incoming[field], stored[field]),
  )
  if (changed.length > 0) {
    throw new APIError(
      MEDIA_UPDATE_WITHOUT_UPLOAD_ERROR,
      400,
      { changed },
      true,
    )
  }
  return data
}

/**
 * The storage coordinates the cloud-storage adapter folds into an object's
 * path since Payload 3.90 (#257): `prefix/_objectKey/filename`
 * [source: plugin-cloud-storage 3.90.2 `utilities/buildPrefixWithObjectKey.js`,
 * `hooks/afterChange.js`, `hooks/beforeChange.js`].
 */
const STORAGE_COORDINATE_FIELDS = ['prefix', '_objectKey'] as const

/** The coordinate refusal text, exported so tests pin the exact wording. */
export const MEDIA_STORAGE_COORDINATES_ERROR =
  "Media files are stored flat: a write may not set or change a Media row's prefix or _objectKey. Upload the file without them."

/** `''`, `null` and absent are one value: no coordinate. */
const isEmptyCoordinate = (value: unknown): boolean =>
  value === undefined || value === null || value === ''

/** Same coordinate: both empty, or equal once stringified. */
const sameCoordinate = (incoming: unknown, stored: unknown): boolean =>
  isEmptyCoordinate(incoming)
    ? isEmptyCoordinate(stored)
    : !isEmptyCoordinate(stored) && String(incoming) === String(stored)

/**
 * Keep Media storage flat: refuse a write that sets or changes `prefix` or
 * `_objectKey` (#339).
 *
 * @remarks Payload 3.90 put both fields on Media (#334, `alwaysInsertFields`)
 * and the adapter builds every object path, upload and served URL from them.
 * They are only `admin.hidden`/`readOnly`, with no field access
 * [source: plugin-cloud-storage 3.90.2 `fields/getFields.js:15-31`].
 *
 * Which callers reach this hook with a coordinate depends on the trust path
 * (corrected 2026-11-15, independent re-review 4 on #340). With access
 * enforced — REST, the MCP `createMedia`/`updateMedia` tools, any Local API
 * call with `overrideAccess: false` — payload 3.90.2 sanitizes upload data
 * before any collection hook runs (`uploads/sanitizeUploadData.js`, first
 * step of the create, update and updateByID operations): it drops
 * `_objectKey` always, drops `prefix` on update, and keeps a submitted
 * `prefix` only with a file or on create. A dropped coordinate is ignored,
 * not refused: the write succeeds and the row keeps its stored, flat
 * coordinates (pinned on the pg tier). What survives that step, and every
 * coordinate on the privileged Local API (`overrideAccess: true`, the Local
 * API's default: scripts, seeds, server code), reaches this hook and is
 * refused. Measured by the
 * release review (2026-11-15, F1) with the real adapter hooks in memory: a
 * privileged fileless update of either field alone passed
 * `refuseFilelessFileRewrite` and moved the row's URL to
 * `/<coordinate>/<filename>`, where no bytes of its own were. And an upload
 * carrying them stores the bytes at `prefix/_objectKey/filename`, which the
 * media backup, built on filename-is-the-pathname, would not copy (F2).
 *
 * This app never needs either: no collection prefix is configured and client
 * uploads, the only path where the adapter itself sets `_objectKey`
 * [source: `utilities/resolveSignedURLKey.js:33`], are off
 * (`src/payload.config.ts`). So the rule is the flat invariant, not a
 * per-write identity check:
 *
 * - a create may not carry a non-empty value of either, file or no file;
 * - an update may not change either to a non-empty value, and without a file
 *   may not change either at all (clearing a stored one re-points the URL
 *   just as setting one does);
 * - an update that sends them back as stored passes (a client round-tripping
 *   the doc, and Payload itself, whose `data` here already carries the stored
 *   fields — see `refuseFilelessFileRewrite`), as do alt edits, a normal
 *   upload (`prefix: ''`, no `_objectKey`) and a re-upload that flattens a
 *   stored coordinate.
 *
 * The adapter's own metadata write-back is not exempted: it deletes both
 * fields from what it writes (`hooks/afterChange.js`), so it never needs to.
 * The backup refuses a non-flat row on its own side too
 * (`scripts/media-backup-references.sql`), so a row written before this hook,
 * or by SQL, cannot pass its check either. Adopting a prefix or client
 * uploads means replacing this hook and teaching the backup the full path.
 *
 * A `beforeValidate` hook for the reason `refuseFilelessFileRewrite` is: the
 * comparison needs the stored doc, which Payload hands it per document for
 * id and `where` updates alike. It runs before the adapter's prefix
 * normalization (`beforeChange`) and its upload (`afterChange`), so a refused
 * write stores and uploads nothing. It is NOT early enough for an update that
 * carries a file: Payload deletes the stored file before `beforeValidate`, so
 * `refuseStorageCoordinateUpload` refuses those first.
 */
export const refuseStorageCoordinateWrite: CollectionBeforeValidateHook = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'create' && operation !== 'update') {
    return data
  }
  const incoming = (data ?? {}) as Record<string, unknown>
  const stored = (operation === 'update' ? (originalDoc ?? {}) : {}) as Record<
    string,
    unknown
  >
  const changed = STORAGE_COORDINATE_FIELDS.filter((field) => {
    const value = incoming[field]
    if (value === undefined || sameCoordinate(value, stored[field])) {
      return false
    }
    return !req.file || !isEmptyCoordinate(value)
  })
  if (changed.length > 0) {
    throw new APIError(MEDIA_STORAGE_COORDINATES_ERROR, 400, { changed }, true)
  }
  return data
}

/**
 * Refuse a file-carrying Media update that sets a coordinate, before Payload
 * deletes the stored file (#339; found by CodeRabbit round 1 on #340).
 *
 * @remarks `refuseStorageCoordinateWrite` alone is too late for these. When an
 * update carries a file, payload 3.90.2's `updateDocument` unlinks the row's
 * stored file from `staticDir` (`deleteAssociatedFiles`) BEFORE the
 * collection `beforeValidate` hooks run
 * (`collections/operations/utilities/update.js:90` vs `:137`). A refusal there
 * left the row naming a deleted file — measured on local disk, 2026-11-15:
 * the original was gone (ENOENT) after the 400. The same holds when an
 * `uploadEdits` query makes Payload re-fetch the row's own file, which sets
 * `req.file` inside the operation. On Blob the adapter disables local
 * storage, so the unlink finds nothing there; the hook still runs.
 *
 * So for an update that carries a file or an `uploadEdits` query, this
 * `beforeOperation` hook applies the same rule one step earlier: an incoming
 * non-empty `prefix` or `_objectKey` that differs from the stored row is
 * refused. By id it reads the stored row, so an unchanged value and a
 * re-upload that flattens one still pass; a `where` (bulk) update has no
 * single stored row to compare, so it refuses any non-empty coordinate, as
 * `refuseUploadEditsRefetch` does for its fields. Fileless updates and every
 * create are left to `refuseStorageCoordinateWrite` (no deletion happens on
 * those paths before it runs), which keeps their per-document bulk errors.
 */
export const refuseStorageCoordinateUpload: CollectionBeforeOperationHook =
  async ({ args, collection, operation, req }) => {
    const edits = req.query?.uploadEdits
    const carriesFile =
      Boolean(req.file) || (typeof edits === 'object' && edits !== null)
    if (operation !== 'update' || !carriesFile) {
      return args
    }
    const { data, id } = args as {
      data?: Record<string, unknown>
      id?: number | string
    }
    const incoming = data ?? {}
    const sent = STORAGE_COORDINATE_FIELDS.filter(
      (field) => !isEmptyCoordinate(incoming[field]),
    )
    if (sent.length === 0) {
      return args
    }
    const stored =
      id === undefined
        ? null
        : ((await req.payload.findByID({
            collection: collection.slug as 'media',
            depth: 0,
            disableErrors: true,
            id,
            overrideAccess: true,
            req,
          })) as Record<string, unknown> | null)
    // An id that finds nothing: Payload 404s before it would delete.
    if (id !== undefined && stored === null) {
      return args
    }
    const changed = stored
      ? sent.filter((field) => !sameCoordinate(incoming[field], stored[field]))
      : sent
    if (changed.length > 0) {
      throw new APIError(
        MEDIA_STORAGE_COORDINATES_ERROR,
        400,
        { changed },
        true,
      )
    }
    return args
  }

/**
 * The two body fields Payload's re-fetch reads to find the bytes it re-crops
 * (`generateFileData.js:55`).
 */
const REFETCH_SOURCE_FIELDS = ['url', 'filename'] as const

/**
 * The `uploadEdits` refusal text, exported so tests pin the exact wording. Its
 * own text, not the update guard's: this refusal fires on a `url` too, and on a
 * bulk update even when the values sent are the stored ones.
 */
export const MEDIA_UPLOAD_EDITS_REFETCH_ERROR =
  "A crop, resize or focal-point edit re-reads the Media row's own file, so it may send only that row's own url and filename, and a bulk update may send neither. To change the image, upload a new file; to attach an image from a URL use the ingestMedia MCP tool or POST /api/media/ingest."

/**
 * Refuse a Media update whose `uploadEdits` query would make Payload re-fetch
 * the file from a body `url`/`filename` that is not the row's own (#270; found
 * by CodeRabbit round 1 on #271, 2026-09-27).
 *
 * @remarks What payload 3.88.0 does. On update, `generateFileData` takes its
 * edits from `req.query.uploadEdits` (`generateFileData.js:342`); a body
 * `focalX`/`focalY` alone never re-fetches, because with no `originalDoc` it
 * is compared with itself (`:24-30`, `:362-367`). A query crop,
 * `widthInPixels`/`heightInPixels`, or a focal point that differs from the
 * body's makes it re-fetch the file when there is no `req.file` (`:16-33`,
 * `:54`), from the BODY's `filename` and `url` (`:55`):
 * a `url` starting with `/` is read from local disk at `staticDir/<filename>`
 * (`:59-68`, skipped when local storage is disabled, as it is with Blob);
 * otherwise `getExternalFile` fetches the `url` (`:69-76`; `safeFetch`, which
 * refuses private addresses but allows any public host). Either way it forces
 * `overwriteExistingFiles` and puts the bytes on `req.file` (`:262`, `:285`)
 * under the body's `filename` — so `refuseFilelessFileRewrite` sees a file and
 * lets the update through, and the ingest path's rails (Cloudinary-only,
 * `redirect: 'error'`, 12 MB) never run. The update operation calls it before
 * any `beforeValidate` hook (`updateByID.js:98`, `update.js:135`), so the
 * guard is a `beforeOperation` hook, like the create guard.
 *
 * Measured on local disk (no Blob token), 2026-09-27 (#270, #271): with a body `url`
 * of `http://127.0.0.1:9/…` the update failed only because `safeFetch` refused
 * the loopback address ("Failed to fetch from http://127.0.0.1:9/…") — Payload
 * had tried to fetch the body's URL. With a body `filename` naming ANOTHER
 * row's file (and `url` `/api/media/file/<that name>`), the other row's file on
 * disk was overwritten with the 3×2 crop, although the request then failed
 * `filename`'s unique check and neither row changed. A public-host fetch was
 * not measured (no network was used).
 *
 * Refused, with an `uploadEdits` query and no file: a `url` or `filename` that
 * differs from the stored row's value as read (after `afterRead`); and a
 * `where` (bulk) update carrying either — Payload runs `generateFileData` once
 * per request, before its loop over the matched rows (`update.js:135-145`),
 * and hands that one result to every row's update, so there is no single
 * stored row to compare against; and no admin bulk-edit view sends
 * `uploadEdits` (in `@payloadcms/ui` only the document view, the upload field
 * and bulk UPLOAD reference it). Passed: an update that sends the row's own
 * `url` and `filename` as read — measured on local disk, an admin-SHAPED crop
 * and focal-point edit (the doc as `findByID` returns it, plus `uploadEdits`)
 * pass and apply, and a crop with neither field changes nothing. That the
 * REAL admin form posts that shape is `[inference]`, unmeasured: its edit
 * view loads the doc with `findByID` at depth 0 (`@payloadcms/next`
 * `views/Document/getDocumentData.js:23-36`) and puts `uploadEdits` in the
 * action URL (`@payloadcms/ui` `providers/DocumentInfo/index.js:296-306`)
 * `[source]`; that it posts the hidden `url`/`filename` is inferred from
 * Payload's crop being unable to re-fetch without them. Unmeasured on Blob.
 * Also passed: any update without `uploadEdits`, any with a real file, and
 * one that sends neither field.
 */
export const refuseUploadEditsRefetch: CollectionBeforeOperationHook = async ({
  args,
  collection,
  operation,
  req,
}) => {
  const edits = req.query?.uploadEdits
  if (
    operation !== 'update' ||
    req.file ||
    typeof edits !== 'object' ||
    edits === null
  ) {
    return args
  }
  const { data, id } = args as {
    data?: Record<string, unknown>
    id?: number | string
  }
  const incoming = data ?? {}
  const sent = REFETCH_SOURCE_FIELDS.filter(
    (field) => incoming[field] !== undefined && incoming[field] !== null,
  )
  if (sent.length === 0) {
    return args
  }
  const stored =
    id === undefined
      ? null
      : ((await req.payload.findByID({
          collection: collection.slug as 'media',
          depth: 0,
          disableErrors: true,
          id,
          overrideAccess: true,
          req,
        })) as Record<string, unknown> | null)
  // An id that finds nothing: Payload 404s before it would fetch.
  if (id !== undefined && stored === null) {
    return args
  }
  const changed = stored
    ? sent.filter((field) => !sameStoredValue(incoming[field], stored[field]))
    : sent
  if (changed.length > 0) {
    throw new APIError(
      MEDIA_UPLOAD_EDITS_REFETCH_ERROR,
      400,
      { changed, uploadEdits: true },
      true,
    )
  }
  return args
}

/**
 * Uploaded media (article covers, page images). Stored in Vercel Blob via
 * `@payloadcms/storage-vercel-blob` when `BLOB_READ_WRITE_TOKEN` is set;
 * without it, on local disk, or read-only from the shared store's public
 * origin when only `STORAGE_VERCEL_BLOB_BASE_URL` is set
 * (`src/lib/storage/readOnlyMedia.ts`, #328).
 *
 * @remarks SVG is allowed because legacy content uses it; SVGs can carry
 * scripts, so only trusted staff should hold editor accounts. PDF is
 * allowed for document uploads (the Identity global's CV file).
 */
export const Media: CollectionConfig = {
  slug: 'media',
  access: {
    create: authenticated,
    delete: authenticated,
    read: anyone,
    update: authenticated,
  },
  fields: [
    {
      name: 'alt',
      type: 'text',
      required: true,
    },
  ],
  upload: {
    // No create fetches a URL server-side (#533): on an access-enforced
    // create Payload strips `filename`/`url` before
    // `refuseCreateWithoutUpload` can see them, then fetches the URL itself
    // unless this is `false`. It also hides the admin's "Paste URL" button,
    // which nothing in the content workflow uses (Brandon, 2026-12-02). A URL
    // enters Media only through `ingestMediaFromUrl`, which the `ingestMedia`
    // MCP tool and `POST /api/media/ingest` both run (#241).
    pasteURL: false,
    mimeTypes: [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/avif',
      'image/gif',
      'image/svg+xml',
      'application/pdf',
    ],
  },
  // Media (alt text, refreshed uploads) renders through both the posts and
  // pages caches (fresh-eyes review 2026-08, m1).
  hooks: {
    beforeOperation: [
      refuseUploadInReadOnlyMedia,
      refuseCreateWithoutUpload,
      refuseUploadEditsRefetch,
      refuseStorageCoordinateUpload,
    ],
    beforeValidate: [
      refuseFileWriteInReadOnlyMedia,
      refuseFilelessFileRewrite,
      refuseStorageCoordinateWrite,
    ],
    afterRead: [pointMediaUrlAtReadOnlyOrigin],
    afterChange: [
      revalidateCollectionTag('posts', ['/articles']),
      revalidateCollectionTag('pages', ['/']),
    ],
    afterDelete: [
      revalidateCollectionTagDelete('posts', ['/articles']),
      revalidateCollectionTagDelete('pages', ['/']),
    ],
  },
}
