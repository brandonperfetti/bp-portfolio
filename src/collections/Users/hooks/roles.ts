import { APIError } from 'payload'
import type {
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
} from 'payload'

import { isOwner } from '@/access/roles'

/** The reset refusal text, exported so tests pin the exact wording. */
export const PASSWORD_RESET_NOT_OWNER_ERROR =
  'Only an owner account can reset its own password. An owner sets an agent account’s password.'

/**
 * Give a new account its role.
 *
 * @remarks Without one from the caller, the least privilege that works:
 * `agent`. The first account of an empty site is always an owner, whatever was
 * asked: Payload's create-first-user screen makes it, and an agent there would
 * lock everyone out. The column has no default and allows NULL, so the
 * previous release can keep inserting while the migration is already live; a
 * NULL role grants nothing.
 */
export const defaultRole: CollectionBeforeChangeHook = async ({
  data,
  operation,
  req,
}) => {
  if (operation !== 'create') return data
  const { totalDocs } = await req.payload.count({
    collection: 'users',
    overrideAccess: true,
    req,
  })
  return { ...data, role: totalDocs === 0 ? 'owner' : data.role || 'agent' }
}

/**
 * Keep an update that does not change the role from writing it at all.
 *
 * @remarks Payload fills an omitted field from the row as it read it, so an
 * owner's password change would otherwise put back the role another owner had
 * changed in between.
 */
export const keepStoredRole: CollectionBeforeChangeHook = ({
  data,
  operation,
  originalDoc,
}) => {
  if (operation !== 'update' || data.role !== originalDoc?.role) return data
  const { role: _role, ...rest } = data
  return rest
}

/**
 * Refuse a token password reset for an account that is not an owner.
 *
 * @remarks `forgot-password` and `reset-password` are public endpoints that
 * write through `payload.db`, so neither update access nor `beforeChange`
 * sees them: with access to its mailbox, an agent could set its own password.
 * This looks the account up exactly as the operation is about to
 * (`payload/dist/auth/operations/resetPassword.js`); a token that matches
 * nothing is left for Payload to refuse in its own words.
 */
export const refuseNonOwnerPasswordReset: CollectionBeforeOperationHook =
  async ({ args, collection, operation, req }) => {
    if (operation !== 'resetPassword') return args
    const token = (args as { data?: { token?: unknown } }).data?.token
    const account = await req.payload.db.findOne<{
      id: number
      role?: string | null
    }>({
      collection: collection.slug,
      req,
      where: {
        resetPasswordExpiration: { greater_than: new Date().toISOString() },
        resetPasswordToken: { equals: token },
      },
    })
    if (account && !isOwner({ ...account, collection: collection.slug })) {
      throw new APIError(PASSWORD_RESET_NOT_OWNER_ERROR, 403, undefined, true)
    }
    return args
  }
