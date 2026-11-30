import { describe, expect, it } from 'vitest'

import { authenticated, isStaff } from './authenticated'
import { authenticatedOrPublished } from './authenticatedOrPublished'

const published = { _status: { equals: 'published' } }

describe('who counts as a signed-in CMS account', () => {
  it.each([
    ['a Users account', { id: 1, collection: 'users' }, true],
    [
      'a Users account an older build gave a role',
      { id: 1, collection: 'users', role: 'owner' },
      true,
    ],
    ['an MCP key row', { id: 1, collection: 'payload-mcp-api-keys' }, false],
    ['a row of no collection', { id: 1 }, false],
    ['nobody', null, false],
    ['nothing', undefined, false],
  ])('%s', (_, user, staff) => {
    const args = { req: { user } } as never
    expect(isStaff(user)).toBe(staff)
    expect(authenticated(args)).toBe(staff)
    expect(authenticatedOrPublished(args)).toEqual(staff ? true : published)
  })
})
