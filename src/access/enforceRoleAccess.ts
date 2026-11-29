import type { Access, PayloadRequest, SanitizedConfig } from 'payload'

import { guardsInstalled } from './guards'
import { isAgent, isOwner, ownerOnly } from './roles'

/** A collection operation that the gate covers. */
export type GatedOperation =
  'create' | 'delete' | 'read' | 'readVersions' | 'unlock' | 'update'

/**
 * Everything an agent account may do beyond what an anonymous visitor may
 * (#489). The collection's own access function still decides; being listed
 * here only lets an agent's request reach it.
 *
 * @remarks Adding a row is the one way to widen the agent role, so it is a
 * visible edit to a reviewed list. Globals have no row: agents never write
 * one.
 */
export const AGENT_GRANTS: Readonly<Record<string, readonly GatedOperation[]>> =
  {
    media: ['create', 'update'],
    posts: ['create', 'read', 'update'],
  }

const COLLECTION_OPERATIONS: readonly GatedOperation[] = [
  'create',
  'delete',
  'read',
  'readVersions',
  'unlock',
  'update',
]

const GLOBAL_OPERATIONS = ['read', 'readVersions', 'update'] as const

/**
 * The same request with nobody signed in.
 *
 * @remarks Inherits from the real request rather than copying it, so every
 * other property, including the ones Payload defines as accessors or fills in
 * later, reads through.
 */
const asAnonymous = (req: PayloadRequest): PayloadRequest =>
  Object.create(req, { user: { value: null } }) as PayloadRequest

/**
 * Put the role rule in front of one access function.
 *
 * @param access - The configured function; absent means Payload's "any
 *   signed-in user", which becomes owner only.
 * @param rule - Whether this is a read, and whether agents are granted it.
 * @returns An access function that answers as follows. An owner gets the
 *   configured answer. An agent gets it when granted, on an instance with the
 *   guards (`guardsInstalled`). Everyone else (an agent without the grant, an
 *   account with no role, a row of another auth collection, a visitor) is
 *   treated as anonymous for a read and refused for anything else.
 */
export const gateAccess = (
  access: Access | undefined,
  rule: { grantedToAgents: boolean; read: boolean },
): Access => {
  const configured = access ?? ownerOnly
  return (args) => {
    const { payload, user } = args.req
    if (
      isOwner(user) ||
      (rule.grantedToAgents && isAgent(user) && guardsInstalled(payload))
    ) {
      return configured(args)
    }
    return rule.read
      ? configured({ ...args, req: asAnonymous(args.req) })
      : false
  }
}

/**
 * Put the role rule in front of every access function in the built config.
 *
 * @remarks Runs on the SANITIZED config, after every plugin and after Payload
 * has added its own collections, because that is the only point where all of
 * them exist. Payload's default for a missing function is "any signed-in
 * user", which is how redirects, search, locked documents and version reads
 * were writable or readable by any account. With the gate, a collection or
 * global someone adds later, with no access at all, is owner only until it is
 * named in {@link AGENT_GRANTS}.
 *
 * `access.admin` is left alone: Payload reads its absence as "must be the
 * admin user collection", and adding one to another auth collection would let
 * that collection into `/admin`. Users sets its own.
 *
 * @param config - The result of `buildConfig`.
 * @returns The same config, with its access functions replaced in place.
 */
export const enforceRoleAccess = (config: SanitizedConfig): SanitizedConfig => {
  for (const collection of config.collections) {
    const access = collection.access as Record<string, Access | undefined>
    const granted = AGENT_GRANTS[collection.slug] ?? []
    for (const operation of COLLECTION_OPERATIONS) {
      access[operation] = gateAccess(access[operation], {
        grantedToAgents: granted.includes(operation),
        read: operation === 'read' || operation === 'readVersions',
      })
    }
  }
  for (const global of config.globals) {
    const access = global.access as Record<string, Access | undefined>
    for (const operation of GLOBAL_OPERATIONS) {
      access[operation] = gateAccess(access[operation], {
        grantedToAgents: false,
        read: operation !== 'update',
      })
    }
  }
  return config
}
