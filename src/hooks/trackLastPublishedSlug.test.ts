import { describe, expect, it, vi } from 'vitest'

import { trackLastPublishedSlug } from '@/hooks/trackLastPublishedSlug'

/**
 * Run the hook and return the stored `lastPublishedSlug`. The main-table
 * row's value defaults to the one on `originalDoc`, which is what it is
 * whenever the latest version is the main-table row; pass `mainTable` to make
 * them differ.
 */
const lastPublished = async (
  data: Record<string, unknown>,
  originalDoc?: Record<string, unknown>,
  mainTable: unknown = originalDoc?.lastPublishedSlug,
): Promise<unknown> => {
  const find = vi.fn().mockResolvedValue({
    docs: [{ id: 1, lastPublishedSlug: mainTable ?? null }],
  })
  const result = (await trackLastPublishedSlug({
    collection: { slug: 'projects' },
    context: {},
    data,
    operation: originalDoc ? 'update' : 'create',
    originalDoc: originalDoc ? { id: 1, ...originalDoc } : undefined,
    req: { payload: { find } },
  } as never)) as Record<string, unknown>
  return result.lastPublishedSlug
}

describe('trackLastPublishedSlug (#582)', () => {
  it('records the slug a publish is saved under', async () => {
    expect(
      await lastPublished(
        { _status: 'published', slug: 'corvus-ai' },
        { _status: 'published', lastPublishedSlug: 'corvus', slug: 'corvus' },
      ),
    ).toBe('corvus-ai')
  })

  it('records the slug on a published create', async () => {
    expect(await lastPublished({ _status: 'published', slug: 'corvus' })).toBe(
      'corvus',
    )
  })

  it('reads the stored slug when the publish does not send one', async () => {
    expect(
      await lastPublished(
        { _status: 'published' },
        { _status: 'draft', slug: 'corvus' },
      ),
    ).toBe('corvus')
  })

  it('treats an update with no _status to a published project as a publish', async () => {
    // Payload leaves `_status` unset here and keeps the stored status.
    expect(
      await lastPublished(
        { slug: 'renamed' },
        { _status: 'published', lastPublishedSlug: 'old', slug: 'old' },
      ),
    ).toBe('renamed')
  })

  it.each([
    ['a draft save', { _status: 'draft', slug: 'new' }],
    ['an unpublish', { _status: 'draft' }],
  ])('carries the stored value through %s', async (_label, data) => {
    expect(
      await lastPublished(data, {
        _status: 'published',
        lastPublishedSlug: 'old',
        slug: 'old',
      }),
    ).toBe('old')
  })

  it('carries it through an update to an unpublished project', async () => {
    expect(
      await lastPublished(
        { slug: 'new' },
        { _status: 'draft', lastPublishedSlug: 'old', slug: 'old' },
      ),
    ).toBe('old')
  })

  it('carries the main-table value, not a draft version’s', async () => {
    // A restore-as-draft of an old version records that version's slug in
    // the draft only; the main table still holds the last served one.
    expect(
      await lastPublished(
        { _status: 'draft', slug: 'c' },
        { _status: 'draft', lastPublishedSlug: 'a', slug: 'a' },
        'b',
      ),
    ).toBe('b')
  })

  it('ignores a value the request sends', async () => {
    expect(
      await lastPublished(
        { _status: 'draft', lastPublishedSlug: 'forged' },
        { _status: 'draft', lastPublishedSlug: 'old' },
      ),
    ).toBe('old')
    expect(
      await lastPublished(
        { _status: 'published', lastPublishedSlug: 'forged', slug: 'real' },
        { _status: 'draft' },
      ),
    ).toBe('real')
  })

  it('stores null for a draft that was never published', async () => {
    expect(await lastPublished({ _status: 'draft', slug: 'x' })).toBeNull()
  })
})
