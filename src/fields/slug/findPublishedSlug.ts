import type { PayloadRequest } from 'payload'

import type { SlugRoutedCollection } from './slugPaths'
import { hasStoredPath } from './slugPaths'

/**
 * As much of the published row as a caller can need to name its public URL.
 *
 * @remarks `path` is the computed, stored, root-relative path. Pages always
 * carry one; Posts carry one only when placed (#153). Both members are optional
 * because this is a `select`ed projection, not a full document.
 */
export type PublishedRow = {
  /** A project's stored last published slug (#582); main-table reads only. */
  lastPublishedSlug?: unknown
  /** The computed public path, or `null`/absent when the document is unplaced. */
  path?: unknown
  /** The slug the document is published under. */
  slug?: unknown
}

/**
 * Ask the database which row the *published* version of a document is currently
 * serving, projected to just the fields that name its URL.
 *
 * @param req - The in-flight request, forwarded so the lookup joins the same
 * transaction as the write that triggered it.
 * @param collectionSlug - A slug-routed collection (`slugPaths.ts`).
 * @param id - The document id.
 * @returns The published row's `{ slug, path }` (`path` only for a
 * collection that stores one, `hasStoredPath`), or `null` when the document
 * has never been published.
 *
 * @remarks **This function owns the `where` clause that defines "the live
 * URL".** That is the whole point of it living here: for a drafts-enabled
 * collection Payload writes the main table row on publish and keeps unpublished
 * edits in the `_v` versions table, so a row matching `_status: 'published'` is
 * exactly the live URL — and `originalDoc` is not, because after any autosave it
 * is the draft (see {@link capturePublishedSlug} for the measured version of
 * that trap).
 *
 * A second copy of this query elsewhere is the thing that drifts: a future
 * `where` clause added to one and not the other (a locale filter, a tenant
 * scope) would let one caller protect a slug while another recorded a different
 * one. #155 briefly had exactly that — a `findPublishedRow` inside
 * `capturePublishedSlug` that needed `path` as well as `slug` — and it is folded
 * back here instead, with {@link findPublishedSlug} kept as the thin slug-only
 * wrapper the other three callers already use.
 *
 * **Cost.** A single indexed lookup at `depth: 0` selecting two columns. Every
 * caller reaches it only on the paths that actually need it.
 */
export const findPublishedRow = async (
  req: PayloadRequest,
  collectionSlug: SlugRoutedCollection,
  id: number | string,
): Promise<null | PublishedRow> => {
  const { docs } = await req.payload.find({
    collection: collectionSlug,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    // Projects have no stored `path` (#582) and are asked for the slug alone.
    select: hasStoredPath(collectionSlug)
      ? { path: true, slug: true }
      : { slug: true },
    where: {
      and: [{ id: { equals: id } }, { _status: { equals: 'published' } }],
    },
  })
  return (docs[0] as PublishedRow | undefined) ?? null
}

/**
 * Read a document's **main-table** row, whatever its publish status.
 *
 * @param req - The in-flight request, forwarded so the lookup joins the same
 * transaction as the write that triggered it.
 * @param collectionSlug - A slug-routed collection (`slugPaths.ts`).
 * @param id - The document id.
 * @returns The main row's `{ slug, path }` (`path` only where
 * `hasStoredPath`), or `null` when no row exists.
 *
 * @remarks **The same projection as {@link findPublishedRow} with the
 * `_status` clause deliberately dropped**, and the difference is the whole
 * point: this answers "what did the main table hold before this write?" rather
 * than "what URL is live?". For a document that has never been published those
 * are different questions with different answers — there is no live URL, but
 * the main row still exists (Payload's `create` writes it even for a
 * `_status: 'draft'` document) and still carries the `path` that every
 * descendant's own stored `path` was composed from.
 *
 * **Why a `find` with no `draft` flag reads the main table.**
 * `[read-from-source, payload 3.88.0, collections/operations/find.js:103]` the
 * operation branches on the conjunction of `hasDraftsEnabled(collectionConfig)`
 * and `draftsEnabled` — only then does it call `payload.db.queryDrafts` (:112),
 * which reads the `_v` versions table. With `draft` omitted (`draftsEnabled`
 * undefined) it falls to the `else` at :129 and calls `payload.db.find`, the
 * plain main-table read. So omitting the flag is not an accident of the call
 * site; it is the documented switch.
 *
 * **Cost.** One indexed lookup at `depth: 0` selecting two columns, and only on
 * the branch where {@link findPublishedRow} already came back empty — a first
 * publish or an unpublish of a never-published document. It is never on the
 * autosave path, which returns before any query at all.
 */
export const findMainTableRow = async (
  req: PayloadRequest,
  collectionSlug: SlugRoutedCollection,
  id: number | string,
): Promise<null | PublishedRow> => {
  const { docs } = await req.payload.find({
    collection: collectionSlug,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    select: hasStoredPath(collectionSlug)
      ? { path: true, slug: true }
      : { lastPublishedSlug: true, slug: true },
    where: { id: { equals: id } },
  })
  return (docs[0] as PublishedRow | undefined) ?? null
}

/**
 * A project's stored `lastPublishedSlug`, read from the main table (#582).
 *
 * @remarks The main table, never `originalDoc`. `originalDoc` is the latest
 * version, and a draft can carry a value no publish ever served: restoring an
 * old version **as a draft** runs `beforeChange` with that version's
 * `_status: 'published'` and forces the draft status only afterwards
 * (payload 3.94 `restoreVersion.js`), so the tracker records the old slug in
 * the draft. A draft save never writes the main table, so its value is the
 * one the last publish or unpublish left there.
 *
 * @param req - The in-flight request, so the read joins its transaction.
 * @param id - The project id.
 * @returns The stored slug, or `null` when there is none.
 */
export const findStoredLastPublishedSlug = async (
  req: PayloadRequest,
  id: number | string,
): Promise<null | string> => {
  const value = (await findMainTableRow(req, 'projects', id))?.lastPublishedSlug
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * The document an `afterChange` hook should read its URL from: the one in
 * hand, or the stored row when the response was projected.
 *
 * @remarks Payload 3.94 applies a write's `select` in `afterRead`, BEFORE the
 * `afterChange` hooks run (`collections/operations/utilities/update.js`), so
 * `payload.update({ select: { title: true } })` hands the hooks a document
 * with no `_status`, `slug` or `path`. A hook reading those would see a
 * document with no URL and skip its redirect, purge or subtree move, while
 * the write itself did move the URL. When any of them is missing, this reads
 * those columns from the main-table row at `depth: 0`, in the write's own
 * transaction, where a publish has already landed. An unprojected write,
 * which is every admin and MCP save, costs nothing.
 *
 * **The write's own `_status` wins over the row's.** A draft save writes only
 * a version, so the main-table row still says `published`; Payload sets
 * `data._status` to `'draft'` for that save (`update.js`, `isSavingDraft`),
 * and that is the status the hooks must act on, or a projected draft save
 * would pass for a publish.
 *
 * @param req - The in-flight request.
 * @param collectionSlug - A slug-routed collection.
 * @param doc - The `afterChange` document.
 * @param data - The write's `data`, as `afterChange` receives it.
 * @returns A document carrying `_status`, `slug` and, where stored, `path`.
 */
export const readServedDoc = async <T extends Record<string, unknown>>(
  req: PayloadRequest,
  collectionSlug: SlugRoutedCollection,
  doc: T,
  data?: Record<string, unknown>,
): Promise<T> => {
  // What each collection's URL is built from (`publicPathFor`): a page's
  // stored path alone, a post's path or slug, a project's slug.
  const complete =
    '_status' in doc &&
    (collectionSlug === 'pages' || 'slug' in doc) &&
    (!hasStoredPath(collectionSlug) || 'path' in doc)
  if (complete || doc.id === undefined || doc.id === null) return doc
  const stored = (await req.payload.findByID({
    collection: collectionSlug,
    id: doc.id as number | string,
    depth: 0,
    disableErrors: true,
    overrideAccess: true,
    req,
    select: hasStoredPath(collectionSlug)
      ? { _status: true, path: true, slug: true }
      : { _status: true, slug: true },
  })) as null | Record<string, unknown>
  if (!stored) return doc
  const status =
    typeof data?._status === 'string' ? data._status : stored._status
  return { ...doc, ...stored, _status: status } as T
}

/**
 * Ask the database which slug the *published* version of a document is
 * currently serving.
 *
 * @param req - The in-flight request, forwarded so the lookup joins the same
 * transaction as the write that triggered it.
 * @param collectionSlug - A slug-routed collection (`slugPaths.ts`).
 * @param id - The document id.
 * @returns The live slug, or `null` when the document has never been published.
 *
 * @remarks The slug-only face of {@link findPublishedRow}, kept for the one
 * caller that genuinely only asks "does a public URL exist for this document,
 * and what is its slug?" — `enforceSlugFreeze` (should this slug be allowed to
 * move?). It had three: `refuseNestedSlugRename` and `refusePlacedSlugRename`
 * asked the same question (has this ever been published?) and #150 deleted them
 * both, because the hole they plugged was that a redirect row's `from` was
 * spelled from a slug. Callers that must name a *placed* document's URL need
 * the row, because a slug alone cannot produce `/work/brytecore` (#148) — which
 * is exactly why the two guards are gone and this wrapper is down to one
 * caller.
 *
 * It delegates rather than issuing its own query, so the `where` that decides
 * what "published" means exists exactly once.
 */
export const findPublishedSlug = async (
  req: PayloadRequest,
  collectionSlug: SlugRoutedCollection,
  id: number | string,
): Promise<null | string> => {
  const slug = (await findPublishedRow(req, collectionSlug, id))?.slug
  return typeof slug === 'string' && slug.length > 0 ? slug : null
}
