import { describe, expect, it } from 'vitest'

import { isAgent, isOwner } from './roles'

describe('account roles (#489)', () => {
  it.each([
    ['an owner account', { collection: 'users', role: 'owner' }, true, false],
    ['an agent account', { collection: 'users', role: 'agent' }, false, true],
    ['an account with no role', { collection: 'users' }, false, false],
    ['a null role', { collection: 'users', role: null }, false, false],
    ['an unknown role', { collection: 'users', role: 'admin' }, false, false],
    ['a role list', { collection: 'users', role: ['owner'] }, false, false],
    [
      'an MCP key row, whatever it carries',
      { collection: 'payload-mcp-api-keys', role: 'owner' },
      false,
      false,
    ],
    ['a user of no collection', { role: 'owner' }, false, false],
    ['nobody', null, false, false],
    ['undefined', undefined, false, false],
  ])('%s', (_name, user, owner, agent) => {
    expect(isOwner(user)).toBe(owner)
    expect(isAgent(user)).toBe(agent)
  })
})
