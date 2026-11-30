import { randomUUID } from 'node:crypto'

import { sql } from '@payloadcms/db-postgres'
import { APIError } from 'payload'
import type {
  Access,
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
} from 'payload'

import { isAgent, isOwner } from './roles'
import { markChecked } from './checkedWrites'
import { transactionDb } from './transactionDb'

/** The agent refusals, exported so tests pin the exact wording callers see. */
export const AGENT_MEDIA_ERRORS = {
  delete: 'An agent account cannot delete media.',
  changed: 'This upload was changed while the request was running. Try again.',
  edit: 'An agent account can edit only the alt text of its own upload.',
  replace:
    'An agent account cannot replace or re-crop a file. Upload a new one and attach that.',
  type: 'An agent account can add media only by uploading a JPEG, PNG, WebP, AVIF or GIF file (POST /api/media).',
} as const

const refuse = (reason: keyof typeof AGENT_MEDIA_ERRORS): never => {
  throw new APIError(AGENT_MEDIA_ERRORS[reason], 403, undefined, true)
}

/** The image types an agent may upload, by the extensions each may carry. */
const RASTER_TYPES: Readonly<Record<string, readonly string[]>> = {
  'image/avif': ['avif'],
  'image/gif': ['gif'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
}

/**
 * The raster image type of some bytes, from their signature.
 *
 * @param bytes - The start of a file.
 * @returns A key of the allowed types, or null for anything else.
 */
export const rasterTypeOf = (bytes: Uint8Array): string | null => {
  const ascii = (from: number, to: number) =>
    Buffer.from(bytes.subarray(from, to)).toString('latin1')
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (ascii(0, 3) === '\xff\xd8\xff') return 'image/jpeg'
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return 'image/gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) {
    return 'image/avif'
  }
  return null
}

/**
 * Media update access: an owner everything; an agent the rows it uploaded.
 *
 * @remarks `uploadedBy` is stored by the server, so a row nobody is recorded
 * for (every row older than #489, every owner's upload, and everything the
 * ingest route and the scripts make) is no agent's.
 */
export const ownUploads: Access = ({ req: { user } }) => {
  if (isOwner(user)) return true
  return user && isAgent(user) ? { uploadedBy: { equals: user.id } } : false
}

/**
 * Hold an agent's media writes to new raster images and alt-text edits (#489).
 *
 * @remarks A `beforeOperation` hook for the reason
 * `refuseStorageCoordinateUpload` in `src/collections/Media.ts` is one: Payload
 * deletes the stored file of an update that carries a new one before any later
 * hook runs. Replacement is refused even on the agent's own upload, because
 * the same row may already be on a published post. SVG and PDF are refused
 * because an SVG can carry script that runs where the owner opens it; type,
 * extension and bytes must agree, since Payload falls back to the extension
 * when it cannot identify the bytes.
 *
 * An accepted file gets a random name. The Blob adapter writes with
 * `allowOverwrite: true`, and Payload picks a free name only among the rows of
 * its OWN database, while staging and production share one store. With a name
 * the agent chose, an upload on staging could replace the bytes of a published
 * image on production. Random, there is nothing to aim at.
 *
 * After it stores a new file, the Blob adapter writes the row's metadata back
 * with the uploader's own request. That one update passes: it runs with access
 * overridden, which no caller's request does, and with the adapter's
 * `skipCloudStorage` in `context`, which no request body can set.
 */
export const refuseAgentFileWrites: CollectionBeforeOperationHook = ({
  args,
  operation,
  req,
}) => {
  if (!isAgent(req.user)) return args
  if (operation === 'delete') refuse('delete')

  if (operation === 'update') {
    if (req.file || req.query?.uploadEdits) refuse('replace')
    // The image may be on a published post: the crop point and the dates are
    // as public as the file is. Alt text is the one documented exception.
    const { data, overrideAccess } = args as {
      data?: Record<string, unknown>
      overrideAccess?: boolean
    }
    if (req.context?.skipCloudStorage && overrideAccess === true) return args
    if (Object.keys(data ?? {}).some((key) => key !== 'alt')) refuse('edit')
    return args
  }

  if (operation === 'create') {
    const { duplicateFromID } = args as { duplicateFromID?: unknown }
    if (duplicateFromID !== undefined && duplicateFromID !== null) {
      refuse('replace')
    }
    const { file } = req
    // A client-upload reference names bytes that are already stored, which may
    // belong to another row.
    if (!file || file.clientUploadContext || req.query?.uploadEdits) {
      refuse('type')
    }
    const type = rasterTypeOf(file!.data)
    const extension = file!.name.split('.').pop()?.toLowerCase() ?? ''
    if (
      type === null ||
      file!.mimetype !== type ||
      !RASTER_TYPES[type].includes(extension)
    ) {
      refuse('type')
    }
    const base = file!.name
      .slice(0, -(extension.length + 1))
      .replace(/[^\w-]+/g, '-')
      .slice(0, 80)
    req.file = { ...file!, name: `${base}-${randomUUID()}.${extension}` }
  }
  return args
}

/**
 * Refuse an agent's edit of a Media row that changed since the edit read it.
 *
 * @remarks An update writes back every column it read, the file's included, so
 * an alt-text edit already running would undo an owner's file replacement. The
 * row lock makes the answer hold until the write commits. It is the lock the
 * write itself takes: `FOR UPDATE` would also wait for, and deadlock with, an
 * owner's post save that refers to this upload.
 */
export const refuseStaleAgentEdit: CollectionBeforeChangeHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'update' || !isAgent(req.user)) return data
  const db = await transactionDb(req)
  const { rows } = await db.execute(
    sql`SELECT updated_at = ${originalDoc?.updatedAt}::timestamptz AS unchanged
          FROM media WHERE id = ${Number(originalDoc?.id)} FOR NO KEY UPDATE`,
  )
  if (rows[0]?.unchanged !== true) {
    throw new APIError(AGENT_MEDIA_ERRORS.changed, 409, undefined, true)
  }
  markChecked(db, 'media', originalDoc?.id)
  return data
}

/**
 * Record which agent uploaded a Media row, once, from the request.
 *
 * @remarks The caller's value is never used, for any caller. Only an agent is
 * recorded, because the column exists to answer one question, "may this agent
 * edit this row": an owner needs no answer, and an owner who becomes an agent
 * later gains nothing on what they uploaded before.
 */
export const stampUploader: CollectionBeforeChangeHook = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation === 'create') {
    const { user } = req
    return {
      ...data,
      uploadedBy: user && isAgent(user) ? user.id : null,
    }
  }
  return { ...data, uploadedBy: originalDoc?.uploadedBy ?? null }
}
