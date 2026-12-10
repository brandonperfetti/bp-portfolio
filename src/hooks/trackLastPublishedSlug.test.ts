import { describe, expect, it } from 'vitest'

import { trackLastPublishedSlug } from '@/hooks/trackLastPublishedSlug'

const run = (
  data: Record<string, unknown>,
  originalDoc?: Record<string, unknown>,
) =>
  trackLastPublishedSlug({
    collection: { slug: 'projects' },
    context: {},
    data,
    operation: originalDoc ? 'update' : 'create',
    originalDoc,
    req: {},
  } as never) as Record<string, unknown>

describe('trackLastPublishedSlug (#582)', () => {
  it('records the slug a publish is saved under', () => {
    expect(
      run(
        { _status: 'published', slug: 'corvus-ai' },
        { _status: 'published', lastPublishedSlug: 'corvus', slug: 'corvus' },
      ).lastPublishedSlug,
    ).toBe('corvus-ai')
  })

  it('records the slug on a published create', () => {
    expect(
      run({ _status: 'published', slug: 'corvus' }).lastPublishedSlug,
    ).toBe('corvus')
  })

  it('reads the stored slug when the publish does not send one', () => {
    expect(
      run({ _status: 'published' }, { _status: 'draft', slug: 'corvus' })
        .lastPublishedSlug,
    ).toBe('corvus')
  })

  it('treats an update with no _status to a published project as a publish', () => {
    // Payload leaves `_status` unset here and keeps the stored status.
    expect(
      run(
        { slug: 'renamed' },
        { _status: 'published', lastPublishedSlug: 'old', slug: 'old' },
      ).lastPublishedSlug,
    ).toBe('renamed')
  })

  it.each([
    ['a draft save', { _status: 'draft', slug: 'new' }],
    ['an unpublish', { _status: 'draft' }],
  ])('carries the stored value through %s', (_label, data) => {
    expect(
      run(data, { _status: 'published', lastPublishedSlug: 'old', slug: 'old' })
        .lastPublishedSlug,
    ).toBe('old')
  })

  it('carries it through an update to an unpublished project', () => {
    expect(
      run(
        { slug: 'new' },
        { _status: 'draft', lastPublishedSlug: 'old', slug: 'old' },
      ).lastPublishedSlug,
    ).toBe('old')
  })

  it('ignores a value the request sends', () => {
    expect(
      run(
        { _status: 'draft', lastPublishedSlug: 'forged' },
        { _status: 'draft', lastPublishedSlug: 'old' },
      ).lastPublishedSlug,
    ).toBe('old')
    expect(
      run(
        { _status: 'published', lastPublishedSlug: 'forged', slug: 'real' },
        { _status: 'draft' },
      ).lastPublishedSlug,
    ).toBe('real')
  })

  it('stores null for a draft that was never published', () => {
    expect(run({ _status: 'draft', slug: 'x' }).lastPublishedSlug).toBeNull()
  })
})
