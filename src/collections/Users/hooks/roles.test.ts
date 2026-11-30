import { describe, expect, it, vi } from 'vitest'

import { defaultRole } from './roles'

const run = (data: Record<string, unknown>, accounts: number, op = 'create') =>
  defaultRole({
    data,
    operation: op,
    req: {
      payload: { count: vi.fn(async () => ({ totalDocs: accounts })) },
    },
  } as never)

describe('defaultRole (#489)', () => {
  it('makes the first account of an empty site an owner', async () => {
    expect(await run({}, 0)).toEqual({ role: 'owner' })
    expect(await run({ role: 'agent' }, 0)).toEqual({ role: 'owner' })
  })

  it('makes every later account an agent when no role is given', async () => {
    expect(await run({}, 1)).toEqual({ role: 'agent' })
    expect(await run({ role: null }, 3)).toEqual({ role: 'agent' })
  })

  it('keeps the role the caller was allowed to give, and updates alone', async () => {
    expect(await run({ role: 'owner' }, 3)).toEqual({ role: 'owner' })
    expect(await run({ name: 'x' }, 0, 'update')).toEqual({ name: 'x' })
  })
})
