import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionSlug,
  GlobalAfterChangeHook,
  Payload,
  PayloadRequest,
} from 'payload'

import { bposDeployHookUrl, queueBposDeploy } from '@/lib/jobs/bposDeploy'

/**
 * The main-table row of a document: what readers, and bpOS's build, are
 * served.
 */
type ServedRow = { _status?: unknown; updatedAt?: unknown }

/**
 * Each request's served rows from before its writes, by collection and id.
 *
 * @remarks Keyed by the request object rather than kept in `req.context`, which
 * nested Local API calls on the same request swap out while they run.
 */
const servedBefore = new WeakMap<PayloadRequest, Map<string, ServedRow>>()

const keyOf = (collection: string, id: unknown) => `${collection}:${String(id)}`

/** The main-table row, read through the adapter: no hooks, no access. */
const readServed = async (
  req: PayloadRequest,
  collection: CollectionSlug,
  id: unknown,
): Promise<null | ServedRow> =>
  (await req.payload.db.findOne({
    collection,
    req,
    select: { _status: true, updatedAt: true },
    where: { id: { equals: id } },
  })) as null | ServedRow

/**
 * Queue the deploy, and never let it fail the save it follows.
 *
 * @remarks The error is logged by name only: nothing that could carry the
 * hook's URL is written out.
 */
const queueSafely = async (payload: Payload, what: string): Promise<void> => {
  try {
    await queueBposDeploy(payload)
  } catch (error) {
    payload.logger.error(
      `[bpos] could not queue the deploy after ${what} (${error instanceof Error ? error.name : 'unknown error'}); the next published change will queue it`,
    )
  }
}

/**
 * `beforeChange`: remember the served row before an update writes (#569).
 *
 * @remarks Needed to tell an unpublish from a draft save. Both arrive with
 * `_status: 'draft'`, and `previousDoc` is the newest version, which is a draft
 * whenever one was saved after the last publish. The served row says what
 * readers saw. Nothing is read while the hook is unset.
 */
export const captureServedForBpos: CollectionBeforeChangeHook = async ({
  collection,
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'update' || !bposDeployHookUrl()) return data
  const id = (originalDoc as { id?: unknown } | undefined)?.id
  if (id === undefined || id === null) return data
  try {
    const row = await readServed(req, collection.slug as CollectionSlug, id)
    if (row) {
      const rows = servedBefore.get(req) ?? new Map<string, ServedRow>()
      rows.set(keyOf(collection.slug, id), row)
      servedBefore.set(req, rows)
    }
  } catch (error) {
    req.payload.logger.error(
      `[bpos] could not read ${collection.slug} ${String(id)} before its save (${error instanceof Error ? error.name : 'unknown error'})`,
    )
  }
  return data
}

/**
 * `afterChange`: queue a bpOS deploy when the save changed what readers are
 * served, and the document was or is published (#569).
 *
 * @remarks Pair it with {@link captureServedForBpos}.
 *
 * | save | served row written | was or is published | queues |
 * | --- | --- | --- | --- |
 * | publish, or an edit to a published document | yes | yes | yes |
 * | unpublish | yes | was | yes |
 * | draft save or autosave, published or not | no | — | no |
 * | an unpublished document saved as a draft | yes, on create | no | no |
 *
 * A draft save writes versions only, so the served row's `updatedAt` does not
 * move; any write to the served row moves it. A create has no row before.
 */
export const queueBposDeployOnChange: CollectionAfterChangeHook = async ({
  collection,
  doc,
  operation,
  req,
}) => {
  if (!bposDeployHookUrl()) return doc
  const id = (doc as { id?: unknown }).id
  const key = keyOf(collection.slug, id)
  const before = servedBefore.get(req)?.get(key)
  servedBefore.get(req)?.delete(key)
  if (operation === 'update' && !before) return doc

  let after: null | ServedRow
  try {
    after = await readServed(req, collection.slug as CollectionSlug, id)
  } catch (error) {
    req.payload.logger.error(
      `[bpos] could not read ${collection.slug} ${String(id)} after its save (${error instanceof Error ? error.name : 'unknown error'})`,
    )
    return doc
  }
  if (!after) return doc

  const wroteServedRow = !before || before.updatedAt !== after.updatedAt
  const published =
    before?._status === 'published' || after._status === 'published'
  if (wroteServedRow && published) {
    await queueSafely(req.payload, `${collection.slug} ${String(id)}`)
  }
  return doc
}

/**
 * `beforeDelete`: remember the served row before a delete removes it (#569).
 *
 * @remarks `afterDelete`'s `doc` is the caller's selection of the deleted
 * document, so a delete that selects only a title would hand it no `_status`.
 * The row is read here instead, while it is still stored.
 */
export const captureServedBeforeDelete: CollectionBeforeDeleteHook = async ({
  collection,
  id,
  req,
}) => {
  if (!bposDeployHookUrl()) return
  try {
    const row = await readServed(req, collection.slug as CollectionSlug, id)
    if (row) {
      const rows = servedBefore.get(req) ?? new Map<string, ServedRow>()
      rows.set(keyOf(collection.slug, id), row)
      servedBefore.set(req, rows)
    }
  } catch (error) {
    req.payload.logger.error(
      `[bpos] could not read ${collection.slug} ${String(id)} before its delete (${error instanceof Error ? error.name : 'unknown error'})`,
    )
  }
}

/**
 * `afterDelete`: queue a bpOS deploy when a published document is deleted.
 *
 * @remarks Pair it with {@link captureServedBeforeDelete}: the status is the
 * stored row's, not the caller's selection. With no capture (its read failed)
 * it falls back to `doc`, which holds `_status` unless the caller selected
 * fields without it.
 */
export const queueBposDeployOnDelete: CollectionAfterDeleteHook = async ({
  collection,
  doc,
  id,
  req,
}) => {
  if (!bposDeployHookUrl()) return doc
  const key = keyOf(collection.slug, id)
  const before = servedBefore.get(req)?.get(key) ?? (doc as ServedRow)
  servedBefore.get(req)?.delete(key)
  if (before._status === 'published') {
    await queueSafely(req.payload, `deleting ${collection.slug} ${String(id)}`)
  }
  return doc
}

/**
 * `afterChange` on a global: queue a bpOS deploy on every save.
 *
 * @remarks For a global without drafts, Identity and Site Settings among
 * them: each save is served at once. A draft save, should the global ever get
 * drafts, is skipped by its status; a global with drafts would also need the
 * unpublish case the collection hooks handle.
 */
export const queueBposDeployOnGlobalChange: GlobalAfterChangeHook = async ({
  doc,
  global,
  req,
}) => {
  if (!bposDeployHookUrl()) return doc
  if ((doc as ServedRow)._status === 'draft') return doc
  await queueSafely(req.payload, `saving ${global.slug}`)
  return doc
}
