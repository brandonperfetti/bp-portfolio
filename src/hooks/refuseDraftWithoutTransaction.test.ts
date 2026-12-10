import { describe, expect, it } from 'vitest'

import { refuseDraftWithoutTransaction } from '@/hooks/refuseDraftWithoutTransaction'

/**
 * A withdrawal must carry its Corvus delete in the same transaction (#581).
 */
const run = (
  data: Record<string, unknown>,
  operation: 'create' | 'update',
  transactionID?: number | Promise<number | undefined>,
) =>
  refuseDraftWithoutTransaction({
    data,
    operation,
    req: { transactionID },
  } as never)

describe('refuseDraftWithoutTransaction', () => {
  it('refuses an unpublish or draft save with no transaction', async () => {
    await expect(run({ _status: 'draft' }, 'update')).rejects.toThrow(
      'needs a transaction',
    )
    await expect(
      run({ _status: 'draft' }, 'update', Promise.resolve(undefined)),
    ).rejects.toThrow('needs a transaction')
  })

  it('refuses an explicit null status, which withdraws the row as surely', async () => {
    await expect(run({ _status: null }, 'update')).rejects.toThrow(
      'needs a transaction',
    )
  })

  it('lets the same write through inside a transaction', async () => {
    const data = { _status: 'draft' }
    await expect(run(data, 'update', 3)).resolves.toBe(data)
    await expect(run(data, 'update', Promise.resolve(3))).resolves.toBe(data)
  })

  it('lets a publish, an edit without a status, and a create through', async () => {
    for (const [data, operation] of [
      [{ _status: 'published' }, 'update'],
      [{ title: 'x' }, 'update'],
      [{ _status: 'draft' }, 'create'],
    ] as const) {
      await expect(run(data, operation)).resolves.toBe(data)
    }
  })
})
