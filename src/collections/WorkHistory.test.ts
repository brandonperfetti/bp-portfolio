// @vitest-environment node
import type { Field } from 'payload'

import { describe, expect, it, vi } from 'vitest'

// Recording factories: the point of #207 is not that TWO hooks are wired but
// that each is wired with the RESOLVER that derives its surfaces. A count
// assertion passes just as happily against `revalidateCollectionTag('work-history')`
// with the derivation dropped — the exact regression #137 already shipped once.
const { revalidateCalls, revalidateDeleteCalls } = vi.hoisted(() => ({
  revalidateCalls: [] as unknown[][],
  revalidateDeleteCalls: [] as unknown[][],
}))

vi.mock('@/hooks/revalidateCollection', () => ({
  revalidateCollectionTag: (...args: unknown[]) => {
    revalidateCalls.push(args)
    return () => undefined
  },
  revalidateCollectionTagDelete: (...args: unknown[]) => {
    revalidateDeleteCalls.push(args)
    return () => undefined
  },
}))

import {
  normalizeRolePage,
  validateRolePage,
  WorkHistory,
} from '@/collections/WorkHistory'
import { WorkHistoryCard } from '@/blocks/WorkHistoryCard/config'
import {
  captureWorkHistorySurfaces,
  readCapturedWorkHistorySurfaces,
  workHistoryCardPaths,
} from '@/hooks/workHistorySurfaces'
import { isSlugRoutedCollection } from '@/fields/slug/slugPaths'

/**
 * Config-shape pins for the `/work` section's data model (#137).
 *
 * @remarks Asserts the exported config objects rather than booting Payload:
 * these are the artefacts the migration, `payload-types.ts` and the block
 * relationship are all generated from, and a booted instance would tell us
 * nothing the objects do not. The *behaviour* these enable is pinned where it
 * lives — `chunking.test.ts` for the citation, `Component.test.tsx` for the
 * block's two modes.
 */
const findField = (fields: Field[], name: string): Field | undefined =>
  fields.find((field) => 'name' in field && field.name === name)

describe('WorkHistory slug (#137)', () => {
  const slug = findField(WorkHistory.fields, 'slug')

  it('carries a unique slug so a citation can name one role unambiguously', () => {
    expect(slug).toMatchObject({ name: 'slug', type: 'text', unique: true })
  })

  it('ships the slugLock companion the shared field pairs with it', () => {
    expect(findField(WorkHistory.fields, 'slugLock')).toMatchObject({
      type: 'checkbox',
    })
  })

  it('derives from the company, which is what the URL segment reads as', () => {
    // `slugField('company')` wires `formatSlugHook('company')` as the first
    // beforeValidate hook; the pin is that a hook pair is installed at all,
    // since the derivation itself is the shared field's tested behaviour.
    const hooks = (slug as { hooks?: { beforeValidate?: unknown[] } }).hooks
    expect(hooks?.beforeValidate).toHaveLength(2)
  })

  it('describes the slug as an addressing key rather than a URL', () => {
    // Mirrored into the schema on purpose: an agent driving /api/mcp never
    // reads the collection's TSDoc, so the guardrail travels with the tool.
    const admin = (slug as { admin?: { description?: string } }).admin
    expect(admin?.description).toMatch(/\/work\//)
  })

  it('stays OUT of the slug-routed set — nothing routes on a work-history row', () => {
    // The whole design: the narrative for a role is a Page under /work, and
    // this collection is the structured facts behind it. Adding it here would
    // extend the #120 slug freeze and the auto-redirect writer to a collection
    // with no public URL to protect.
    expect(isSlugRoutedCollection('work-history')).toBe(false)
  })
})

describe('WorkHistory rolePage (#552)', () => {
  const rolePage = findField(WorkHistory.fields, 'rolePage')
  const validate = (value: unknown) =>
    (validateRolePage as (v: unknown, o: unknown) => true | string)(value, {})
  const normalize = (value: unknown) =>
    (normalizeRolePage as (args: { value: unknown }) => unknown)({ value })

  it('is an optional, non-unique text field — two rows may name one Page', () => {
    expect(rolePage).toMatchObject({ name: 'rolePage', type: 'text' })
    expect((rolePage as { required?: boolean }).required).toBeFalsy()
    expect((rolePage as { unique?: boolean }).unique).toBeFalsy()
  })

  it('leaves the slug unique and its meaning unchanged', () => {
    expect(findField(WorkHistory.fields, 'slug')).toMatchObject({
      unique: true,
    })
  })

  it('accepts an empty value or one lowercase slug segment', () => {
    expect(validate(undefined)).toBe(true)
    expect(validate(null)).toBe(true)
    expect(validate('')).toBe(true)
    expect(validate('brytecore')).toBe(true)
    expect(validate('lone-wolf-technologies')).toBe(true)
  })

  it('refuses a path or a mixed-case value, which would cite a page that does not exist', () => {
    expect(validate('/work/brytecore')).toMatch(/brytecore, not \/work\//)
    expect(validate('work/brytecore')).toEqual(expect.any(String))
    expect(validate('Brytecore')).toEqual(expect.any(String))
    expect(validate('bryte core')).toEqual(expect.any(String))
  })

  it('trims a typed value and stores a cleared one as null', () => {
    expect(normalize(' brytecore ')).toBe('brytecore')
    expect(normalize('   ')).toBeNull()
    expect(normalize('')).toBeNull()
    expect(normalize(null)).toBeNull()
  })

  it('leaves an omitted value alone, so a partial update keeps the stored role page', () => {
    // `undefined` is Payload's "no change" from a field hook. Payload 3.94.2
    // already hands the hook the stored value for an omitted field; this pins
    // that the hook itself never turns an omission into a clear.
    expect(normalize(undefined)).toBeUndefined()
  })

  it('tells an agent on /api/mcp what the field is for', () => {
    const admin = (rolePage as { admin?: { description?: string } }).admin
    expect(admin?.description).toMatch(/\/work\/<role page>/)
  })
})

describe('workHistoryCard entry relationship (#137)', () => {
  const entry = findField(WorkHistoryCard.fields, 'entry')

  it('names exactly one work-history row, optionally', () => {
    expect(entry).toMatchObject({
      name: 'entry',
      type: 'relationship',
      relationTo: 'work-history',
      hasMany: false,
    })
    // Optional is what keeps every page stored before #137 rendering the full
    // résumé card: they read `entry` back as null.
    expect((entry as { required?: boolean }).required).toBeFalsy()
  })

  it('keeps the blockType stored on every existing page', () => {
    // Renaming this would orphan the `workHistoryCard` blocks already in every
    // page's `layout`.
    expect(WorkHistoryCard.slug).toBe('workHistoryCard')
  })

  it('hides showDescription until a role is picked', () => {
    const showDescription = findField(WorkHistoryCard.fields, 'showDescription')
    const condition = (
      showDescription as {
        admin?: { condition?: (d: unknown, s: unknown) => boolean }
      }
    ).admin?.condition

    expect(condition?.({}, { entry: 3 })).toBe(true)
    expect(condition?.({}, {})).toBe(false)
  })
})

describe('revalidation surfaces (#207)', () => {
  it('captures the rendering surfaces in beforeDelete, not afterDelete', () => {
    // `entry_id` is `ON DELETE SET NULL` and the constraint fires inside the
    // deleting transaction, so by `afterDelete` the relationship the purge list
    // is derived from is already gone. A config that drops this hook purges `/`
    // and nothing else on delete — which is the #207 bug, on the other path.
    expect(WorkHistory.hooks?.beforeDelete).toEqual([
      captureWorkHistorySurfaces,
    ])
  })

  it('keeps the homepage purge and adds a derived resolver on both paths', () => {
    // The home Resume card reads the collection DIRECTLY rather than through a
    // `workHistoryCard` block, so no derivation can find it: `/` has to stay
    // hard-coded, and dropping it would trade one stale surface for another.
    // The counts pin that neither array lost a hook while gaining an argument:
    // the purge, the Corvus embeddings, and the bpOS deploy (#569).
    expect(WorkHistory.hooks?.afterChange).toHaveLength(3)
    expect(WorkHistory.hooks?.afterDelete).toHaveLength(3)

    // And the arguments, which is where the regression would actually live.
    expect(revalidateCalls).toContainEqual([
      'work-history',
      ['/'],
      workHistoryCardPaths,
    ])
    expect(revalidateDeleteCalls).toContainEqual([
      'work-history',
      ['/'],
      readCapturedWorkHistorySurfaces,
    ])
  })
})
