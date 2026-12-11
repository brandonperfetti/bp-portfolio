import type {
  CollectionConfig,
  DateFieldValidation,
  TextFieldValidation,
} from 'payload'
import { validations } from 'payload'

import { authenticated } from '@/access/authenticated'
import { authenticatedOrPublished } from '@/access/authenticatedOrPublished'
import { slugField } from '@/fields/slug'
import {
  captureServedBeforeDelete,
  captureServedForBpos,
  queueBposDeployOnChange,
  queueBposDeployOnDelete,
} from '@/hooks/queueBposDeployHook'
import {
  revalidateCollectionTag,
  revalidateCollectionTagDelete,
} from '@/hooks/revalidateCollection'

const dayOnly = {
  date: {
    pickerAppearance: 'dayOnly',
    displayFormat: 'MMM d, yyyy',
  },
  position: 'sidebar',
} as const

/**
 * Whether a credential link is safe to publish as a link: an absolute
 * `https:` URL, written out with its `//` and a host.
 *
 * @remarks The value leaves this site as an `href` in bpOS's gallery, so
 * `http:`, `javascript:`, `data:` and relative values are refused at save
 * rather than trusted to every reader to filter (#566). The text itself must
 * begin `https://`: the WHATWG parser reads `https:issuer.example/cert` as an
 * absolute URL, but a browser resolves that same `href` against the page it
 * sits on (same special scheme, so it is relative), which would send a reader
 * to bpOS's own host. Backslash and space forms fail the same prefix test.
 *
 * @param value - The stored text.
 * @returns `true` for an absolute `https://` URL with a host.
 */
export const isHttpsUrl = (value: string): boolean => {
  if (!/^https:\/\/[^/\\\s]/i.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname !== ''
  } catch {
    return false
  }
}

/**
 * `credentialUrl` validation: empty, or an absolute `https:` URL.
 *
 * @remarks Runs Payload's own text validation first, so a future
 * `maxLength` or `required` on the field still applies.
 */
export const validateCredentialUrl: TextFieldValidation = (value, options) => {
  const base = validations.text(value, options)
  if (base !== true) return base
  if (value === null || value === undefined || value === '') return true
  // A scalar string only: an array would pass on its string coercion and then
  // be written to the varchar column as JSON text.
  if (typeof value !== 'string') {
    return 'Use a single https:// address.'
  }
  return isHttpsUrl(value)
    ? true
    : 'Use a full https:// address, such as https://example.com/certificate/123.'
}

/**
 * A date's UTC calendar day as a day count since the epoch, or `undefined`
 * when unreadable.
 *
 * @remarks Both date fields are day-only, so they compare by day. Comparing
 * instants would refuse a same-day expiry whenever the two arrive in different
 * forms: an issue date stored at noon UTC (the convention for day-only fields
 * here) against an expiry sent as a bare `2026-04-01`, which parses as midnight.
 */
const utcDay = (value: unknown): number | undefined => {
  const time = new Date(value as string | Date).getTime()
  // A day number, not an ISO string slice: extended years (`+010000-…`)
  // make string slices compare wrongly.
  return Number.isNaN(time) ? undefined : Math.floor(time / 86_400_000)
}

/**
 * Whether an expiry falls on or after the issue date, by calendar day. Either
 * one missing is not a conflict: the expiry is optional, and a missing issue
 * date is `issuedDate`'s own `required` error.
 *
 * @param issued - The issue date, as Payload holds it (a `Date` or an ISO string).
 * @param expiry - The expiry date, in the same forms.
 * @returns `false` only when both are readable dates and the expiry's day is
 *   earlier than the issue's.
 */
export const expiryNotBeforeIssued = (
  issued: unknown,
  expiry: unknown,
): boolean => {
  if (!issued || !expiry) return true
  const issuedDay = utcDay(issued)
  const expiryDay = utcDay(expiry)
  if (issuedDay === undefined || expiryDay === undefined) return true
  return expiryDay >= issuedDay
}

/**
 * `expiryDate` validation: Payload's date check, then no earlier than
 * `issuedDate`.
 */
export const validateExpiryDate: DateFieldValidation = (value, options) => {
  const base = validations.date(value, options)
  if (base !== true) return base
  const issued = (options.siblingData as { issuedDate?: unknown } | undefined)
    ?.issuedDate
  return expiryNotBeforeIssued(issued, value)
    ? true
    : 'The expiry date cannot be earlier than the issue date.'
}

/**
 * Brandon's certifications and course credentials (#566), read by bpOS's
 * certificates gallery through the public REST API.
 *
 * @remarks
 * - **Published means Payload's draft status**, the way Posts and Pages model
 *   it: `authenticatedOrPublished` turns it into a `_status` constraint, so an
 *   anonymous read never returns an unpublished certification and no reader
 *   needs a filter of its own. Drafts without autosave: an entry is a short
 *   form, saved deliberately. `drafts.validate` is on, because Payload
 *   otherwise skips field validation on a draft save, and a draft would then
 *   hold a link or date the published version could never carry.
 * - **The slug is an addressing key, not a route**, as on `WorkHistory`
 *   (#137): bpOS gives every document a URL, and its ingest refuses a
 *   collection that holds one slug twice, hence `unique`. No route on this
 *   site resolves a certification, so `enforceSlugFreeze` is inert here. It is
 *   `required`, because the shared formatter derives an empty slug from a name
 *   with no Latin letters or digits, and bpOS's ingest refuses a document with
 *   an empty slug; such a name needs a slug typed by hand.
 * - No page on this site renders the collection, so its purge hooks name a
 *   tag and no paths: the `certifications` tag the bpOS snapshot caches under
 *   (#568). It has no Corvus embedding; #569's deploy hook is separate.
 */
export const Certifications: CollectionConfig = {
  slug: 'certifications',
  access: {
    create: authenticated,
    delete: authenticated,
    read: authenticatedOrPublished,
    update: authenticated,
  },
  admin: {
    defaultColumns: ['name', 'issuer', 'issuedDate', '_status'],
    useAsTitle: 'name',
  },
  fields: [
    {
      name: 'name',
      type: 'text',
      required: true,
    },
    {
      name: 'issuer',
      type: 'text',
      required: true,
      admin: {
        description: 'Who awarded it, such as a school, platform or vendor.',
      },
    },
    {
      name: 'credentialUrl',
      type: 'text',
      validate: validateCredentialUrl,
      admin: {
        description:
          'Optional. Where the credential can be checked or seen; https:// only.',
      },
    },
    {
      name: 'credentialId',
      type: 'text',
      admin: {
        description: 'Optional. The ID the issuer printed on the credential.',
      },
    },
    {
      name: 'badge',
      type: 'upload',
      relationTo: 'media',
    },
    {
      name: 'tech',
      type: 'relationship',
      hasMany: true,
      relationTo: 'tech-stack',
      admin: {
        description: 'Optional. The stack items this credential covers.',
      },
    },
    {
      name: 'issuedDate',
      type: 'date',
      required: true,
      admin: dayOnly,
    },
    {
      name: 'expiryDate',
      type: 'date',
      validate: validateExpiryDate,
      admin: {
        ...dayOnly,
        description: 'Leave empty when it does not expire.',
      },
    },
    {
      name: 'sortOrder',
      type: 'number',
      admin: {
        description: 'Lower numbers sort first.',
        position: 'sidebar',
      },
    },
    ...slugField('name', {
      slugOverrides: {
        required: true,
        unique: true,
        admin: {
          description:
            'Addressing key, not a URL on this site: bpOS names this certification by it. Derived from the name.',
        },
      },
    }),
  ],
  // The bpOS snapshot (#568) caches certifications under this tag, so a
  // publish, unpublish or delete reaches its next response. No site page
  // renders certifications yet, hence no paths.
  hooks: {
    beforeChange: [captureServedForBpos],
    afterChange: [
      revalidateCollectionTag('certifications'),
      queueBposDeployOnChange,
    ],
    beforeDelete: [captureServedBeforeDelete],
    afterDelete: [
      revalidateCollectionTagDelete('certifications'),
      queueBposDeployOnDelete,
    ],
  },
  versions: {
    drafts: {
      validate: true,
    },
  },
  defaultSort: 'sortOrder',
}
