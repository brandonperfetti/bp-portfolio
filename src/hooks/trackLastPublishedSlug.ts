import type { CollectionBeforeChangeHook, Field } from 'payload'

import { isStaff } from '@/access/authenticated'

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
 */
export const trackLastPublishedSlug: CollectionBeforeChangeHook = ({
  data,
  originalDoc,
}) => {
  if (!data) return data
  const stored: unknown = originalDoc?.lastPublishedSlug
  const previous = typeof stored === 'string' && stored ? stored : null
  const status: unknown = data._status ?? originalDoc?._status
  if (status !== 'published') {
    data.lastPublishedSlug = previous
    return data
  }
  const slug: unknown = data.slug ?? originalDoc?.slug
  data.lastPublishedSlug = typeof slug === 'string' && slug ? slug : previous
  return data
}
