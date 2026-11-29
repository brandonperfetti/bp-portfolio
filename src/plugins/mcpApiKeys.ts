import { APIError } from 'payload'
import type {
  Access,
  CollectionBeforeChangeHook,
  CollectionConfig,
  Where,
} from 'payload'

import { isOwner, ownerOnly, ownerOnlyField } from '@/access/roles'

/** The refusal text, exported so tests pin the exact wording. */
export const MCP_KEY_USER_ERROR =
  'An MCP key can be linked to your own account or to an agent account only.'

/**
 * Key access: an owner sees and manages their own keys and the keys of
 * accounts that are not owners. Nobody else sees or manages any key.
 *
 * @remarks `not_equals` includes an account with no role.
 */
export const manageKeys: Access = ({ req: { user } }) => {
  if (!user || !isOwner(user)) return false
  const own: Where = { user: { equals: user.id } }
  const notAnOwners: Where = { 'user.role': { not_equals: 'owner' } }
  return { or: [own, notAnOwners] }
}

/**
 * Refuse a key that would act as somebody else's owner account.
 *
 * @remarks A key acts as its linked account, so linking one to an account is
 * the same as signing in as it. Server code without a signed-in account
 * (scripts, tests) is trusted, as everywhere in the Local API.
 */
export const refuseForeignOwnerKey: CollectionBeforeChangeHook = async ({
  data,
  operation,
  req,
}) => {
  if (operation !== 'create' || !req.user) return data
  const linked: unknown = data.user
  if (String(linked) === String(req.user.id)) return data
  const account = await req.payload.findByID({
    collection: 'users',
    depth: 0,
    disableErrors: true,
    id: linked as number,
    overrideAccess: true,
    req,
  })
  if (account?.role !== 'agent') {
    throw new APIError(MCP_KEY_USER_ERROR, 403, undefined, true)
  }
  return data
}

/**
 * Let an owner issue and revoke keys for agent accounts, and nobody else
 * manage any key (#489).
 *
 * @remarks The plugin binds a new key to whoever creates it and shows each
 * account its own keys. An agent account cannot enter `/admin` and must not
 * create keys, so its key has to come from an owner: `user` becomes settable
 * on create, by an owner, to the owner or an agent. It stays fixed afterwards,
 * as in the plugin, so a key is never moved from one account to another.
 *
 * @param collection - The key collection the plugin generated.
 * @returns The collection with the owner's rules.
 */
export const ownerManagedApiKeys = (
  collection: CollectionConfig,
): CollectionConfig => ({
  ...collection,
  access: {
    ...collection.access,
    create: ownerOnly,
    delete: manageKeys,
    read: manageKeys,
    unlock: manageKeys,
    update: manageKeys,
  },
  fields: collection.fields.map((field) =>
    'name' in field && field.name === 'user' && field.type === 'relationship'
      ? { ...field, access: { create: ownerOnlyField, update: () => false } }
      : field,
  ),
  hooks: {
    ...collection.hooks,
    beforeChange: [
      ...(collection.hooks?.beforeChange ?? []),
      refuseForeignOwnerKey,
    ],
  },
})
