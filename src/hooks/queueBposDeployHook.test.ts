import { isolateObjectProperty } from 'payload'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ queue: vi.fn() }))

vi.mock('@/lib/jobs/bposDeploy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jobs/bposDeploy')>()),
  queueBposDeploy: mocks.queue,
}))

import {
  captureServedBeforeDelete,
  captureServedForBpos,
  queueBposDeployOnChange,
  queueBposDeployOnDelete,
  queueBposDeployOnDraftlessChange,
  queueBposDeployOnDraftlessDelete,
  queueBposDeployOnGlobalChange,
} from '@/hooks/queueBposDeployHook'
import { Tags } from '@/collections/Tags'
import { TechStack } from '@/collections/TechStack'
import { Uses } from '@/collections/Uses'
import { WorkHistory } from '@/collections/WorkHistory'
import { Identity } from '@/globals/Identity'
import { SiteSettings } from '@/globals/SiteSettings'

/**
 * When a save queues a bpOS deploy (#569). The served row is the main table's;
 * a draft save never writes it. Over a real database:
 * `evals/bpos-deploy-integration.test.ts`.
 */
type Row = { _status: 'draft' | 'published'; updatedAt: string }

const collection = { slug: 'projects' }

/** A request whose served row reads `before`, then `after` once written. */
const requestWith = (before: null | Row, after: null | Row) => {
  let written = false
  const error = vi.fn()
  const req = {
    payload: {
      db: { findOne: vi.fn(async () => (written ? after : before)) },
      logger: { error },
    },
  }
  return {
    error,
    req,
    write: () => {
      written = true
    },
  }
}

/** Run a save through both hooks, as Payload would. */
const save = async (
  before: null | Row,
  after: null | Row,
  operation: 'create' | 'update' = 'update',
) => {
  const { error, req, write } = requestWith(before, after)
  const args = {
    collection,
    data: {},
    operation,
    originalDoc: operation === 'update' ? { id: 7 } : undefined,
    req,
  }
  await (captureServedForBpos as (a: unknown) => Promise<unknown>)(args)
  write()
  await (queueBposDeployOnChange as (a: unknown) => Promise<unknown>)({
    ...args,
    doc: { id: 7 },
  })
  return { error, req }
}

const T0 = '2026-12-09T10:00:00.000Z'
const T1 = '2026-12-09T10:05:00.000Z'
const published = (updatedAt: string): Row => ({
  _status: 'published',
  updatedAt,
})
const draft = (updatedAt: string): Row => ({ _status: 'draft', updatedAt })

beforeEach(() => {
  vi.stubEnv('BPOS_DEPLOY_HOOK_URL', 'https://example.test/hook')
  mocks.queue.mockReset()
  mocks.queue.mockResolvedValue(true)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('queueBposDeployOnChange', () => {
  it.each([
    ['a publish', draft(T0), published(T1)],
    ['an edit to a published document', published(T0), published(T1)],
    ['an unpublish', published(T0), draft(T1)],
  ])('queues on %s', async (_, before, after) => {
    await save(before, after)
    expect(mocks.queue).toHaveBeenCalledTimes(1)
  })

  it('queues on a restore, whose beforeChange gets a proxy of the request', async () => {
    // restoreVersion's shape: beforeChange on an isolated proxy, afterChange
    // on the request itself.
    const { req, write } = requestWith(published(T0), published(T1))
    const args = { collection, data: {}, operation: 'update', req }
    await (captureServedForBpos as (a: unknown) => Promise<unknown>)({
      ...args,
      originalDoc: { id: 7 },
      req: isolateObjectProperty(req as never, ['fallbackLocale', 'locale']),
    })
    write()
    await (queueBposDeployOnChange as (a: unknown) => Promise<unknown>)({
      ...args,
      doc: { id: 7 },
    })
    expect(mocks.queue).toHaveBeenCalledTimes(1)
  })

  it('queues on a document created published', async () => {
    await save(null, published(T1), 'create')
    expect(mocks.queue).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a draft save of a published document', published(T0), published(T0)],
    ['a draft save of an unpublished document', draft(T0), draft(T0)],
    ['an unpublished document saved again as a draft', draft(T0), draft(T1)],
  ])('queues nothing on %s', async (_, before, after) => {
    await save(before, after)
    expect(mocks.queue).not.toHaveBeenCalled()
  })

  it('queues nothing on a document created as a draft', async () => {
    await save(null, draft(T1), 'create')
    expect(mocks.queue).not.toHaveBeenCalled()
  })

  it('reads and queues nothing while the hook is unset', async () => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', '')
    const { req } = await save(draft(T0), published(T1))
    expect(req.payload.db.findOne).not.toHaveBeenCalled()
    expect(mocks.queue).not.toHaveBeenCalled()
  })

  it('never fails the save when queueing fails, and logs no reason', async () => {
    mocks.queue.mockRejectedValue(
      new Error('connect ECONNREFUSED https://example.test/hook'),
    )
    const { error } = await save(draft(T0), published(T1))
    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(error.mock.calls)).not.toContain('example.test')
  })
})

describe('queueBposDeployOnDelete', () => {
  const remove = (status: Row['_status']) =>
    (queueBposDeployOnDelete as (a: unknown) => Promise<unknown>)({
      collection,
      doc: { id: 7, _status: status },
      id: 7,
      req: requestWith(null, null).req,
    })

  it('queues when a published document is deleted', async () => {
    await remove('published')
    expect(mocks.queue).toHaveBeenCalledTimes(1)
  })

  it('queues nothing when an unpublished document is deleted', async () => {
    await remove('draft')
    expect(mocks.queue).not.toHaveBeenCalled()
  })

  it('reads the stored status, not the caller’s selection', async () => {
    const { req } = requestWith(published(T0), null)
    const args = { collection, id: 7, req }
    await (captureServedBeforeDelete as (a: unknown) => Promise<unknown>)(args)
    await (queueBposDeployOnDelete as (a: unknown) => Promise<unknown>)({
      ...args,
      doc: { id: 7, title: 'Selected' },
    })
    expect(mocks.queue).toHaveBeenCalledTimes(1)
  })
})

describe('the draftless collection hooks', () => {
  const tech = { slug: 'tech-stack' }
  const saveDraftless = (
    doc: Record<string, unknown>,
    operation: 'create' | 'update' = 'update',
  ) => {
    const { error, req } = requestWith(null, null)
    return (
      queueBposDeployOnDraftlessChange as (a: unknown) => Promise<unknown>
    )({ collection: tech, doc, operation, req }).then((result) => ({
      error,
      req,
      result,
    }))
  }
  const removeDraftless = (doc: Record<string, unknown>) => {
    const { error, req } = requestWith(null, null)
    return (
      queueBposDeployOnDraftlessDelete as (a: unknown) => Promise<unknown>
    )({ collection: tech, doc, id: 7, req }).then((result) => ({
      error,
      req,
      result,
    }))
  }

  it.each(['create', 'update'] as const)(
    'queues on a %s, with no status to read',
    async (operation) => {
      const doc = { id: 7, name: 'Payload' }
      const { req, result } = await saveDraftless(doc, operation)
      expect(mocks.queue).toHaveBeenCalledTimes(1)
      expect(mocks.queue).toHaveBeenCalledWith(req.payload, req)
      // No served row is compared: every save of these rows is served.
      expect(req.payload.db.findOne).not.toHaveBeenCalled()
      expect(result).toBe(doc)
    },
  )

  it('queues on a delete, whatever the caller selected', async () => {
    const doc = { id: 7 }
    const { result } = await removeDraftless(doc)
    expect(mocks.queue).toHaveBeenCalledTimes(1)
    expect(result).toBe(doc)
  })

  it('queues nothing on a save or a delete while the hook is unset', async () => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', '')
    await saveDraftless({ id: 7 })
    await removeDraftless({ id: 7 })
    expect(mocks.queue).not.toHaveBeenCalled()
  })

  it('queues nothing for a draft, should one of these collections get drafts', async () => {
    await saveDraftless({ id: 7, _status: 'draft' })
    await removeDraftless({ id: 7, _status: 'draft' })
    expect(mocks.queue).not.toHaveBeenCalled()
  })

  it('never fails the save or the delete when queueing fails, and logs no reason', async () => {
    mocks.queue.mockRejectedValue(
      new Error('connect ECONNREFUSED https://example.test/hook'),
    )
    const saved = await saveDraftless({ id: 7 })
    const removed = await removeDraftless({ id: 7 })
    for (const { error } of [saved, removed]) {
      expect(error).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(error.mock.calls)).not.toContain('example.test')
    }
  })

  it.each([WorkHistory, TechStack, Uses, Tags])(
    'is wired to $slug, which has no drafts',
    (collection) => {
      // With drafts, a collection needs the draft-aware pair instead: these
      // two know no unpublish.
      expect(collection.versions).toBeUndefined()
      // `toContain(fn)` passes on a missing array (docs/TESTING.md).
      expect(collection.hooks?.afterChange).toEqual(
        expect.arrayContaining([queueBposDeployOnDraftlessChange]),
      )
      expect(collection.hooks?.afterDelete).toEqual(
        expect.arrayContaining([queueBposDeployOnDraftlessDelete]),
      )
    },
  )
})

describe('queueBposDeployOnGlobalChange', () => {
  const saveGlobal = (doc: Record<string, unknown>) =>
    (queueBposDeployOnGlobalChange as (a: unknown) => Promise<unknown>)({
      doc,
      global: { slug: 'identity' },
      req: requestWith(null, null).req,
    })

  it('queues on every save of a global without drafts', async () => {
    await saveGlobal({ name: 'Brandon' })
    expect(mocks.queue).toHaveBeenCalledTimes(1)
  })

  it('is wired to every global the bpOS snapshot reads', () => {
    for (const global of [Identity, SiteSettings]) {
      expect(global.hooks?.afterChange).toEqual(
        expect.arrayContaining([queueBposDeployOnGlobalChange]),
      )
    }
  })

  it('queues nothing for a draft', async () => {
    await saveGlobal({ _status: 'draft' })
    expect(mocks.queue).not.toHaveBeenCalled()
  })
})
