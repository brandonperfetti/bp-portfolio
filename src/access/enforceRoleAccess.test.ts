import type { Access, PayloadRequest, SanitizedConfig } from 'payload'
import { describe, expect, it, vi } from 'vitest'

import {
  AGENT_GRANTS,
  enforceRoleAccess,
  gateAccess,
} from './enforceRoleAccess'
import { guardsInstalled } from './guards'

vi.mock('./guards', () => ({ guardsInstalled: vi.fn(() => true) }))

const owner = { id: 1, collection: 'users', role: 'owner' }
const agent = { id: 2, collection: 'users', role: 'agent' }
const others = [
  agent,
  { id: 3, collection: 'users', role: null },
  { id: 1, collection: 'payload-mcp-api-keys' },
]

const run = (access: Access | undefined, user: unknown) =>
  access?.({ req: { user, query: { a: 1 } } as unknown as PayloadRequest })

/** Payload's own default, the rule the gate exists to replace. */
const anySignedInUser: Access = ({ req: { user } }) => Boolean(user)

const OPERATIONS = [
  'create',
  'delete',
  'read',
  'readVersions',
  'unlock',
  'update',
]

describe('enforceRoleAccess (#489)', () => {
  it('makes a collection or global nobody wrote access for owner only', () => {
    const config = enforceRoleAccess({
      collections: [
        { slug: 'brand-new', access: {} },
        {
          slug: 'with-defaults',
          access: Object.fromEntries(
            OPERATIONS.map((operation) => [operation, anySignedInUser]),
          ),
        },
      ],
      globals: [{ slug: 'brand-new-global', access: {} }],
    } as unknown as SanitizedConfig)

    for (const entity of [...config.collections, ...config.globals]) {
      const access = entity.access as Record<string, Access | undefined>
      for (const operation of Object.keys(access)) {
        const where = `${operation} ${entity.slug}`
        expect(run(access[operation], owner), where).toBe(true)
        expect(run(access[operation], null), where).toBe(false)
        for (const user of others) {
          expect(run(access[operation], user), where).toBe(false)
        }
      }
    }
    expect(Object.keys(config.collections[0].access).sort()).toEqual(OPERATIONS)
    expect(Object.keys(config.globals[0].access).sort()).toEqual([
      'read',
      'readVersions',
      'update',
    ])
  })

  it('no row of the agent list counts on an instance without the guards', () => {
    const { collections } = enforceRoleAccess({
      collections: Object.keys(AGENT_GRANTS).map((slug) => ({
        slug,
        access: Object.fromEntries(
          OPERATIONS.map((operation) => [operation, anySignedInUser]),
        ),
      })),
      globals: [],
    } as unknown as SanitizedConfig)
    for (const { access, slug } of collections) {
      for (const operation of AGENT_GRANTS[slug]) {
        const ask = () =>
          run((access as Record<string, Access>)[operation], agent)
        expect(ask(), `${operation} ${slug}`).toBe(true)
        vi.mocked(guardsInstalled).mockReturnValue(false)
        try {
          expect(ask(), `${operation} ${slug}`).toBe(false)
        } finally {
          vi.mocked(guardsInstalled).mockReturnValue(true)
        }
      }
    }
  })

  it('adds no admin access, whose absence Payload reads as "not this collection"', () => {
    const config = enforceRoleAccess({
      collections: [{ slug: 'x', access: {} }],
      globals: [],
    } as unknown as SanitizedConfig)
    expect(config.collections[0].access).not.toHaveProperty('admin')
  })
})

describe('gateAccess', () => {
  it('reads as a visitor for everyone without the grant, keeping the rest of the request', () => {
    const seen: unknown[] = []
    const access = gateAccess(
      ({ req }) => {
        seen.push([req.user, req.query])
        return !req.user
      },
      { grantedToAgents: false, read: true },
    )
    for (const user of others) expect(run(access, user)).toBe(true)
    expect(seen).toEqual(others.map(() => [null, { a: 1 }]))
  })

  it('leaves the request itself signed in', () => {
    const access = gateAccess(() => true, {
      grantedToAgents: false,
      read: true,
    })
    const req = { user: agent } as unknown as PayloadRequest
    access({ req })
    expect(req.user).toBe(agent)
  })

  it('never asks the configured function about a write it was not granted', () => {
    const configured = vi.fn(() => true)
    const access = gateAccess(configured, {
      grantedToAgents: false,
      read: false,
    })
    for (const user of [...others, null]) expect(run(access, user)).toBe(false)
    expect(configured).not.toHaveBeenCalled()
  })

  it('a grant counts for nothing on an instance without the guards', () => {
    const configured = vi.fn(({ req }) => Boolean(req.user))
    const payload = { db: {} }
    const ask = (user: unknown, read: boolean) =>
      gateAccess(configured, { grantedToAgents: true, read })({
        req: { payload, user } as unknown as PayloadRequest,
      })
    vi.mocked(guardsInstalled).mockReturnValue(false)
    try {
      expect(ask(agent, false)).toBe(false)
      expect(configured).not.toHaveBeenCalled()
      expect(ask(agent, true)).toBe(false)
      expect(ask(owner, false)).toBe(true)
      expect(guardsInstalled).toHaveBeenCalledWith(payload)
    } finally {
      vi.mocked(guardsInstalled).mockReturnValue(true)
    }
  })

  it('a grant reaches the configured function for an agent, and nobody else new', () => {
    const access = gateAccess(() => ({ id: { equals: 1 } }), {
      grantedToAgents: true,
      read: false,
    })
    expect(run(access, agent)).toEqual({ id: { equals: 1 } })
    expect(run(access, others[1])).toBe(false)
    expect(run(access, others[2])).toBe(false)
    expect(run(access, null)).toBe(false)
  })
})
