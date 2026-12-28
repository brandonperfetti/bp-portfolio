import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionSlug,
  GlobalAfterChangeHook,
  PayloadRequest,
} from 'payload'

import { bposDeployHookUrl, queueBposDeploy } from '@/lib/jobs/bposDeploy'

/**
 * The main-table row of a document: what readers, and bpOS's build, are
 * served.
 */
type ServedRow = { _status?: unknown; updatedAt?: unknown }

/** Where a request keeps its served rows from before its writes. */
const SERVED = Symbol('bpos served rows')

type HoldsServed = { [SERVED]?: Map<string, ServedRow> }

/**
 * A request's served rows from before its writes, by collection and id.
 *
 * @remarks A property of the request rather than an entry in `req.context`,
 * which nested Local API calls on the same request swap out while they run.
 * Not a map keyed by the request object either: `restoreVersion` hands
 * `beforeChange` a proxy of the request (`isolateObjectProperty`, which
 * isolates only the locale fields) and `afterChange` the request itself. A
 * property set through that proxy lands on the request, so both hooks reach
 * the same rows.
 */
const servedRows = (req: PayloadRequest): Map<string, ServedRow> =>
  ((req as unknown as HoldsServed)[SERVED] ??= new Map<string, ServedRow>())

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
const queueSafely = async (
  req: PayloadRequest,
  what: string,
): Promise<void> => {
  try {
    await queueBposDeploy(req.payload, req)
  } catch (error) {
    req.payload.logger.error(
      `[bpos] could not queue the deploy after ${what} (${error instanceof Error ? error.name : 'unknown error'}); the next change that queues one will queue it`,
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
      servedRows(req).set(keyOf(collection.slug, id), row)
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
  const before = servedRows(req).get(key)
  servedRows(req).delete(key)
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
    await queueSafely(req, `${collection.slug} ${String(id)}`)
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
      servedRows(req).set(keyOf(collection.slug, id), row)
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
  const before = servedRows(req).get(key) ?? (doc as ServedRow)
  servedRows(req).delete(key)
  if (before._status === 'published') {
    await queueSafely(req, `deleting ${collection.slug} ${String(id)}`)
  }
  return doc
}

/**
 * `afterChange` on a collection without drafts: queue a bpOS deploy on every
 * save (#569).
 *
 * @remarks For Work History, Tech Stack, Uses and Tags: with no drafts, each
 * save is served at once, so there is no served row to compare and nothing to
 * capture first. {@link queueBposDeployOnChange} would never queue for them:
 * it asks for a `published` status these rows do not have.
 *
 * A Tags save queues whether or not a published post carries the tag: finding
 * out would cost a query per save, and a spare call is absorbed by the
 * debounce or costs one build. A document saved as a draft, should one of
 * these collections ever get drafts, is skipped by its status; that collection
 * would then need the draft-aware pair, which knows an unpublish.
 */
export const queueBposDeployOnDraftlessChange: CollectionAfterChangeHook =
  async ({ collection, doc, req }) => {
    if (!bposDeployHookUrl()) return doc
    if ((doc as ServedRow)._status === 'draft') return doc
    await queueSafely(
      req,
      `${collection.slug} ${String((doc as { id?: unknown }).id)}`,
    )
    return doc
  }

/**
 * `afterDelete` on a collection without drafts: queue a bpOS deploy on every
 * delete (#569).
 *
 * @remarks The pair of {@link queueBposDeployOnDraftlessChange}. Every stored
 * row was served, so the delete needs no status and no capture before it. A
 * `_status` of `draft` on the deleted document skips it, for the same reason
 * as on a save.
 */
export const queueBposDeployOnDraftlessDelete: CollectionAfterDeleteHook =
  async ({ collection, doc, id, req }) => {
    if (!bposDeployHookUrl()) return doc
    if ((doc as null | ServedRow)?._status === 'draft') return doc
    await queueSafely(req, `deleting ${collection.slug} ${String(id)}`)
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
  await queueSafely(req, `saving ${global.slug}`)
  return doc
}
