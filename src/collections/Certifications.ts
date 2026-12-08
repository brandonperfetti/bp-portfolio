import type {
  CollectionConfig,
  DateFieldValidation,
  TextFieldValidation,
} from 'payload'
import { validations } from 'payload'

import { authenticated } from '@/access/authenticated'
import { authenticatedOrPublished } from '@/access/authenticatedOrPublished'
import { slugField } from '@/fields/slug'

const dayOnly = {
  date: {
    pickerAppearance: 'dayOnly',
    displayFormat: 'MMM d, yyyy',
  },
  position: 'sidebar',
} as const

/**
 * Whether a credential link is safe to publish as a link: an absolute
 * `https:` URL.
 *
 * @remarks The value leaves this site as an `href` in bpOS's gallery, so
 * `http:`, `javascript:`, `data:` and relative values are refused at save
 * rather than trusted to every reader to filter (#566).
 *
 * @param value - The stored text.
 * @returns `true` for an absolute `https:` URL with a host.
 */
export const isHttpsUrl = (value: string): boolean => {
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
  return isHttpsUrl(String(value))
    ? true
    : 'Use a full https:// address, such as https://example.com/certificate/123.'
}

/**
 * Whether an expiry falls on or after the issue date. Either one missing is
 * not a conflict: the expiry is optional, and a missing issue date is
 * `issuedDate`'s own `required` error.
 *
 * @param issued - The issue date, as Payload holds it (a `Date` or an ISO string).
 * @param expiry - The expiry date, in the same forms.
 * @returns `false` only when both are readable dates and the expiry is earlier.
 */
export const expiryNotBeforeIssued = (
  issued: unknown,
  expiry: unknown,
): boolean => {
  if (!issued || !expiry) return true
  const issuedAt = new Date(issued as string | Date).getTime()
  const expiresAt = new Date(expiry as string | Date).getTime()
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) return true
  return expiresAt >= issuedAt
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
 *   form, saved deliberately.
 * - **The slug is an addressing key, not a route**, as on `WorkHistory`
 *   (#137): bpOS gives every document a URL, and its ingest refuses a
 *   collection that holds one slug twice, hence `unique`. No route on this
 *   site resolves a certification, so `enforceSlugFreeze` is inert here.
 * - No page on this site renders the collection yet, so it carries no
 *   revalidation hook and no Corvus embedding; whichever change adds a reader
 *   adds those (#568, #569).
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
        unique: true,
        admin: {
          description:
            'Addressing key, not a URL on this site: bpOS names this certification by it. Derived from the name.',
        },
      },
    }),
  ],
  versions: {
    drafts: true,
  },
  defaultSort: 'sortOrder',
}
