import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
} from 'payload'

import { revalidatePath } from 'next/cache'

import { readServedDoc } from '@/fields/slug/findPublishedSlug'
import { publicPathFor } from '@/fields/slug/slugPaths'
import { readPreviousPublishedPath } from '@/hooks/capturePublishedSlug'
import { containRevalidation } from '@/hooks/containRevalidation'

/**
 * Purges a project's case-study page, `/projects/<slug>` (#582), on every
 * save, publish and unpublish.
 *
 * @remarks The page's data is tagged `projects`, which
 * `revalidateCollectionTag` already purges. This adds the page's own path, as
 * `revalidatePost` does for an article, so a prerendered shell is dropped
 * too and an unpublished project 404s on the next request. It purges the
 * current path and the one `capturePublishedSlug` stashed for the URL the
 * project was served at before this write, so a rename drops both.
 * `createPathRedirect` also purges the old path when it writes a redirect;
 * a second purge of the same path is harmless.
 */
export const revalidateProjectPath: CollectionAfterChangeHook = async ({
  collection,
  context,
  data,
  doc,
  req,
}) => {
  if (req.context?.disableRevalidate ?? context?.disableRevalidate) return doc
  // Before the read below, which can swap `req.context` (createPathRedirect).
  const previous = readPreviousPublishedPath(
    req.context ?? context,
    collection.slug,
    doc?.id,
  )
  // A projected write (`select`) carries no slug; read the stored row then.
  const current = publicPathFor(
    'projects',
    await readServedDoc(req, 'projects', doc, data),
  )
  const paths = [...new Set([current, previous])].filter(
    (path): path is string => Boolean(path),
  )
  for (const path of paths) {
    containRevalidation(req.payload, 'project write', path, () =>
      revalidatePath(path),
    )
  }
  return doc
}

/**
 * Purges a deleted project's case-study page, so it 404s on the next request.
 */
export const revalidateProjectPathDelete: CollectionAfterDeleteHook = ({
  doc,
  req,
}) => {
  if (req.context?.disableRevalidate) return doc
  const path = publicPathFor('projects', doc)
  if (path)
    containRevalidation(req.payload, 'project delete', path, () =>
      revalidatePath(path),
    )
  return doc
}
