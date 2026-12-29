import type {
  CollectionConfig,
  FieldHook,
  TextFieldSingleValidation,
} from 'payload'

import { anyone } from '@/access/anyone'
import { authenticated } from '@/access/authenticated'
import { slugField } from '@/fields/slug'
import {
  queueBposDeployOnDraftlessChange,
  queueBposDeployOnDraftlessDelete,
} from '@/hooks/queueBposDeployHook'
import {
  revalidateCollectionTag,
  revalidateCollectionTagDelete,
} from '@/hooks/revalidateCollection'
import {
  deleteCorvusEmbeddings,
  refreshCorvusEmbeddings,
} from '@/hooks/corvusEmbeddings'
import {
  captureWorkHistorySurfaces,
  readCapturedWorkHistorySurfaces,
  workHistoryCardPaths,
} from '@/hooks/workHistorySurfaces'

/**
 * The shape a role-page slug must take: one lowercase path segment, as
 * `formatSlug` writes a Page slug. Not a path: `/work/` is composed by the
 * consumer, so `work/brytecore` or `/work/brytecore` here would cite
 * `/work/work/brytecore`.
 */
const ROLE_PAGE_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

/**
 * Trim a typed role page, and store a cleared one as `null`, so an emptied
 * field falls back to the slug instead of citing `/work/`.
 *
 * @remarks An omitted value is returned as `undefined`, which Payload reads as
 * "leave it alone", so a partial update that does not send `rolePage` can never
 * clear it. On Payload 3.94.2 the hook already receives the stored value for an
 * omitted field (`getFallbackValue` reads the stored document first), so this
 * guards a later change to that order rather than a bug seen today.
 */
export const normalizeRolePage: FieldHook = ({ value }) => {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return value ?? null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/**
 * Accept an empty role page, or a single lowercase slug segment.
 *
 * @returns `true`, or the message the admin shows beside the field.
 */
export const validateRolePage: TextFieldSingleValidation = (value) => {
  if (value === null || value === undefined || value === '') return true
  return ROLE_PAGE_PATTERN.test(value)
    ? true
    : 'Use the Page’s slug alone, in lowercase — brytecore, not /work/brytecore.'
}

/**
 * Résumé entries for the home-page Work block.
 *
 * @remarks Sourced from the Notion planning DB by the one-time seed
 * (`scripts/seed-cms-from-notion.ts`); edited here from then on. The
 * home page falls back to a hard-coded list while this collection is empty.
 *
 * ## The slug is an addressing key, not a route (#137)
 *
 * `work-history` is **not** in `SLUG_ROUTED_COLLECTIONS`: no route resolves a
 * work-history row, and adding one is explicitly out of scope — the narrative
 * for a role is a **Page** under `/work`, and this collection stays the
 * structured facts behind it (Brandon, 2026-08-30). The slug exists for two
 * consumers that need to name a role without holding its numeric id:
 *
 * 1. **Corvus.** `sourceUrlFor('work-history', slug)` composes `/work/<slug>`
 *    so a work-history chunk cites the role's section page instead of the
 *    near-uncitable `/` it cited before (`src/lib/ai/chunking.ts`).
 * 2. **The editor.** The `workHistoryCard` block's `entry` relationship and the
 *    role Page it sits on agree by convention on one spelling, so a page at
 *    `work/northwind` and the row it renders are obviously the same thing.
 *
 * Because nothing routes on it, `enforceSlugFreeze` is inert here (it keys on
 * `isSlugRoutedCollection`) — the shared field's own description says as much.
 * `unique: true` is what makes the slug a dependable key for (1): two rows
 * spelling themselves `northwind` would make the composed citation ambiguous.
 * Derived from `company` rather than `title`, since the company is what the
 * URL segment reads as.
 *
 * ## Two rows can share one role page (#552)
 *
 * One employer can hold two titles in a row (Brytecore: Frontend Developer,
 * then Senior Frontend Engineer), and the site tells both stories on one Page,
 * `/work/brytecore`. The slug cannot carry that: it is unique, so the second
 * row needs a spelling of its own, and `/work/<that spelling>` would cite a
 * page that does not exist. `rolePage` names the Page instead, and every
 * consumer that composes a role URL reads `rolePage ?? slug` (today only
 * `sourceUrlFor`). The slug keeps its meaning and its uniqueness; `rolePage` is
 * empty for a row whose slug already names its Page, which is every row but
 * the second one at an employer.
 */
export const WorkHistory: CollectionConfig = {
  slug: 'work-history',
  access: {
    create: authenticated,
    delete: authenticated,
    read: anyone,
    update: authenticated,
  },
  admin: {
    defaultColumns: ['company', 'title', 'startDate', 'current'],
    useAsTitle: 'company',
  },
  fields: [
    {
      name: 'company',
      type: 'text',
      required: true,
    },
    {
      name: 'title',
      type: 'text',
      required: true,
    },
    {
      name: 'description',
      type: 'textarea',
    },
    {
      name: 'highlights',
      type: 'array',
      admin: {
        description:
          'Short résumé highlights in the order bpOS should show them.',
      },
      fields: [{ name: 'text', type: 'text', required: true }],
    },
    {
      name: 'logo',
      type: 'upload',
      relationTo: 'media',
    },
    {
      name: 'startDate',
      type: 'date',
      required: true,
      admin: {
        date: {
          pickerAppearance: 'dayOnly',
          displayFormat: 'MMM d, yyyy',
        },
        position: 'sidebar',
      },
    },
    {
      name: 'endDate',
      type: 'date',
      admin: {
        date: {
          pickerAppearance: 'dayOnly',
          displayFormat: 'MMM d, yyyy',
        },
        description: 'Leave empty for a current role.',
        position: 'sidebar',
      },
    },
    {
      name: 'current',
      type: 'checkbox',
      admin: {
        position: 'sidebar',
      },
      defaultValue: false,
    },
    ...slugField('company', {
      slugOverrides: {
        unique: true,
        admin: {
          description:
            'Addressing key, not a URL: Corvus cites this role at /work/<slug>, or at /work/<role page> when Role page is set, and the role’s Page under /work should use the same spelling. Derived from the company name.',
        },
      },
    }),
    {
      name: 'rolePage',
      type: 'text',
      label: 'Role page',
      hooks: { beforeValidate: [normalizeRolePage] },
      validate: validateRolePage,
      admin: {
        description:
          'Optional. The slug of the role’s Page under /work when it is not this row’s own slug, e.g. brytecore for a second title held at Brytecore. Corvus cites /work/<role page>, or /work/<slug> when this is empty.',
        position: 'sidebar',
      },
    },
    {
      name: 'sortOrder',
      type: 'number',
      admin: {
        description: 'Lower numbers sort first (most recent role on top).',
        position: 'sidebar',
      },
    },
  ],
  hooks: {
    /**
     * Resolve the row's rendering surfaces while the relationship still exists
     * (#207).
     *
     * @remarks Not optional plumbing: `entry_id` is `ON DELETE SET NULL`, so an
     * `afterDelete` derivation matches nothing — the capture is the delete
     * path's only window. See `captureWorkHistorySurfaces`.
     */
    beforeDelete: [captureWorkHistorySurfaces],
    afterChange: [
      // `['/']` is the home-page Resume card, which is a surface no query can
      // find: it reads the collection directly rather than through a
      // `workHistoryCard` block. Everything else is DERIVED (#207) — the pages
      // and posts whose `layout` carries a `workHistoryCard` block naming this
      // row — because #137 proved a hard-coded list goes stale the moment a
      // second surface is added and says nothing when it does.
      revalidateCollectionTag('work-history', ['/'], workHistoryCardPaths),
      refreshCorvusEmbeddings('work-history'),
      queueBposDeployOnDraftlessChange,
    ],
    afterDelete: [
      revalidateCollectionTagDelete(
        'work-history',
        ['/'],
        readCapturedWorkHistorySurfaces,
      ),
      deleteCorvusEmbeddings('work-history'),
      queueBposDeployOnDraftlessDelete,
    ],
  },
  defaultSort: 'sortOrder',
}
