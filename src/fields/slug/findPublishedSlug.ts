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
      : { slug: true },
    where: { id: { equals: id } },
  })
  return (docs[0] as PublishedRow | undefined) ?? null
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
