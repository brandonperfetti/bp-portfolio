import { sql } from '@payloadcms/db-postgres'
import type { CollectionBeforeChangeHook, Field } from 'payload'

import { isStaff } from '@/access/authenticated'
import { transactionDb } from '@/access/transactionDb'
import { findStoredLastPublishedSlug } from '@/fields/slug/findPublishedSlug'

/**
 * The slug a document was last published under, kept through an unpublish.
 *
 * @remarks #582. `capturePublishedSlug` names the URL a write moves away from
 * by reading the published row. After a full unpublish there is no published
 * row, and Payload's admin Unpublish rewrites the latest version in place
 * (#581), so version history cannot say which slug was last served either.
 * Without this field, unpublishing a project, changing its slug and
 * republishing would leave the old `/projects/<slug>` a 404 with no redirect.
 *
 * Hidden from the admin form and from anonymous reads: it is bookkeeping, and
 * {@link trackLastPublishedSlug} sets it on every write, whatever the request
 * sends.
 */
export const lastPublishedSlugField: Field = {
  name: 'lastPublishedSlug',
  type: 'text',
  access: {
    read: ({ req: { user } }) => isStaff(user),
  },
  admin: {
    hidden: true,
    readOnly: true,
  },
}

/**
 * Keeps `lastPublishedSlug` equal to the slug of the last publish.
 *
 * @remarks Every write sets the field, so a value a request sends is never
 * stored:
 * - A save that leaves the document published (a publish, or an update to a
 *   published document that sends no `_status`) records the slug it is saved
 *   under.
 * - Any other save (a draft save, an unpublish, an update to an unpublished
 *   document) carries the stored value forward.
 *
 * The resulting status is `data._status`, or the stored one when the request
 * sends none: Payload's update leaves `_status` unset in that case and the
 * field merge keeps the stored value
 * (`collections/operations/utilities/update.js`). Runs after
 * `capturePublishedSlug`, which reads the stored value as the previous
 * published slug when no published row exists.
 *
 * The carried-forward value is read from the main table, which only a publish
 * or an unpublish writes. A save that only writes a version (a draft save, or
 * a restore as draft, which runs this hook with the restored version's
 * `published` status) records a value there that nothing reads, so it can
 * never become the slug a later republish redirects from.
 */
export const trackLastPublishedSlug: CollectionBeforeChangeHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (!data) return data
  // The main table's value, not `originalDoc`'s: the latest version can be a
  // draft whose value no publish ever served (a draft restore of an old
  // version, `findStoredLastPublishedSlug`). A create has no stored row.
  const id = operation === 'update' ? originalDoc?.id : undefined
  const status: unknown =
    data._status === undefined ? originalDoc?._status : data._status
  if (id != null && status !== 'published' && (await req.transactionID)) {
    // An unpublish carries this value forward. Hold the row through the
    // write so an overlapping publish cannot leave us with an older slug.
    const db = await transactionDb(req)
    await db.execute(
      sql`SELECT id FROM projects WHERE id = ${id} FOR NO KEY UPDATE`,
    )
  }
  const previous =
    id != null ? await findStoredLastPublishedSlug(req, id) : null
  if (status !== 'published') {
    data.lastPublishedSlug = previous
    return data
  }
  const slug: unknown = data.slug ?? originalDoc?.slug
  data.lastPublishedSlug = typeof slug === 'string' && slug ? slug : previous
  return data
}
