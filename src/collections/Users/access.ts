import type { Access, FieldAccess, Where } from 'payload'

import { isOwner } from '@/access/roles'
import type { User } from '@/payload-types'

/**
 * Update, delete and unlock access: an owner manages their OWN account and
 * accounts that are not owners. Nobody else manages any account, their own
 * included.
 *
 * @remarks **Between owners this is the #255 rule, unchanged.** One owner
 * cannot change another owner's email or password, or delete them: with a
 * plain "owner" test, any owner account would be an account-takeover path to
 * the others. The same rule on `unlock` closes CVE-2026-11779 /
 * GHSA-jg8r-5jh2-v2xj (#232), and it must stay stricter than Payload's
 * default, which is "any account of the admin collection"
 * (`payload/dist/auth/defaultUnlockAccess.js`): that is every account here,
 * and it would turn the login lockout into a speed bump. Payload ANDs this
 * `Where` with the email being unlocked, so a refused request finds no row.
 *
 * **The second half is new with #489.** An agent cannot manage itself, so
 * somebody has to be able to reset its password, unlock it or delete it.
 * `not_equals` includes a row with no role, such as one inserted by the
 * previous release while the migration was already live.
 *
 * The `Where` makes a by-id request for another owner a `Forbidden`, and a
 * bulk `where` request match only the manageable rows. Payload's own writes
 * to the row (login attempts, sessions, logout, refresh, forgot and reset
 * password) go through `payload.db.updateOne` or the Local API's default
 * `overrideAccess: true`, so this does not reach them:
 * `refuseNonOwnerPasswordReset` covers the one that matters, and
 * `guardAccounts` keeps the rest from undoing a change made meanwhile.
 */
export const manageAccounts: Access<User> = ({ req: { user } }) => {
  if (!user || !isOwner(user)) return false
  const self: Where = { id: { equals: user.id } }
  const notAnOwner: Where = { role: { not_equals: 'owner' } }
  return { or: [self, notAnOwner] }
}

/**
 * Update access to `role`: an owner, and never on their own account, so nobody
 * changes their own role and an owner cannot demote themselves by a slip.
 */
export const changeOthersRole: FieldAccess<User> = ({ doc, id, req }) => {
  const target = id ?? doc?.id
  return (
    isOwner(req.user) &&
    target !== undefined &&
    String(target) !== String(req.user?.id)
  )
}
