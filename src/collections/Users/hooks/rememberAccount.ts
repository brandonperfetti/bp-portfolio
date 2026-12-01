import type {
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
} from 'payload'

import { rememberAccount } from '@/access/guardAccounts'
import type { User } from '@/payload-types'

/**
 * Tell `guardAccounts` what an update read, so one that changes the email or
 * the password is compared with that and not with its own result.
 */
export const rememberUpdatedAccount: CollectionBeforeChangeHook = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation === 'update' && originalDoc) {
    rememberAccount(req, originalDoc.id, originalDoc)
  }
  return data
}

/**
 * Tell `guardAccounts` what a token password reset is about to read.
 *
 * @remarks `reset-password` writes the new password through `payload.db`, so no
 * `beforeChange` runs. This looks the account up exactly as the operation is
 * about to (`payload/dist/auth/operations/resetPassword.js`); a token that
 * matches nothing is left for Payload to refuse in its own words.
 */
export const rememberResetAccount: CollectionBeforeOperationHook = async ({
  args,
  collection,
  operation,
  req,
}) => {
  if (operation !== 'resetPassword') return args
  const token = (args as { data?: { token?: unknown } }).data?.token
  const account = await req.payload.db.findOne<User & { id: number }>({
    collection: collection.slug,
    req,
    where: {
      resetPasswordExpiration: { greater_than: new Date().toISOString() },
      resetPasswordToken: { equals: token },
    },
  })
  if (account) rememberAccount(req, account.id, account)
  return args
}
