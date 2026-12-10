import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({
  revalidatePath: mocks.revalidatePath,
}))

import {
  revalidateProjectPath,
  revalidateProjectPathDelete,
} from '@/hooks/revalidateProjectPath'

const logger = { error: vi.fn(), info: vi.fn() }

const change = (
  doc: Record<string, unknown>,
  context: Record<string, unknown> = {},
) =>
  revalidateProjectPath({
    collection: { slug: 'projects' },
    context,
    doc,
    req: { context, payload: { logger } },
  } as never)

describe('revalidateProjectPath (#582)', () => {
  beforeEach(() => {
    mocks.revalidatePath.mockReset()
    logger.error.mockReset()
  })

  it('purges the project’s own page', () => {
    change({ id: 9, slug: 'corvus' })
    expect(mocks.revalidatePath).toHaveBeenCalledExactlyOnceWith(
      '/projects/corvus',
    )
  })

  it('purges the old path as well after a rename', () => {
    change(
      { id: 9, slug: 'corvus-ai' },
      { previousPublishedPaths: { 'projects:9': '/projects/corvus' } },
    )
    expect(mocks.revalidatePath).toHaveBeenCalledTimes(2)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/projects/corvus-ai')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/projects/corvus')
  })

  it('purges nothing when revalidation is disabled', () => {
    change({ id: 9, slug: 'corvus' }, { disableRevalidate: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('keeps the write when a purge throws', () => {
    mocks.revalidatePath.mockImplementation(() => {
      throw new Error('no static generation store')
    })
    const doc = { id: 9, slug: 'corvus' }
    expect(change(doc)).toBe(doc)
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('purges a deleted project’s page', () => {
    revalidateProjectPathDelete({
      doc: { id: 9, slug: 'corvus' },
      req: { context: {}, payload: { logger } },
    } as never)
    expect(mocks.revalidatePath).toHaveBeenCalledExactlyOnceWith(
      '/projects/corvus',
    )
  })
})
