import type { Access, FieldAccess } from 'payload'

/** The roles a CMS account can hold (#489). */
export const USER_ROLES = ['owner', 'agent'] as const

/** One of {@link USER_ROLES}. */
export type UserRole = (typeof USER_ROLES)[number]

/**
 * Whatever Payload put on `req.user`.
 *
 * @remarks Deliberately loose: a Users row, possibly one an older release
 * inserted, which has no `role`. The checks below decide from the values, so
 * a row of any other auth collection cannot pass by type either.
 */
export type Principal =
  | {
      id?: number | string | null
      collection?: string | null
      role?: string | null
    }
  | null
  | undefined

const isAccountWithRole = (principal: unknown, role: UserRole): boolean => {
  const user = principal as Principal
  return user?.collection === 'users' && user.role === role
}

/**
 * Whether a principal is an owner account: full CMS access.
 *
 * @remarks Both halves are required. A missing or unknown role is never an
 * owner, and neither is a row of another auth collection. Payload 3.94 does
 * not authenticate an MCP key row as a user of its own; the collection half
 * keeps that true if an upgrade does.
 *
 * @param user - `req.user`.
 */
export const isOwner = (user: unknown): boolean =>
  isAccountWithRole(user, 'owner')

/**
 * Whether a principal is an agent account: drafts and own uploads only.
 *
 * @param user - `req.user`.
 */
export const isAgent = (user: unknown): boolean =>
  isAccountWithRole(user, 'agent')

/**
 * Access for an owner account only.
 *
 * @remarks The default for every write in this CMS. There is no "any
 * signed-in account" rule to reach for instead, on purpose: an account that
 * is not an owner gets exactly what is granted to it by name (#489).
 */
export const ownerOnly: Access = ({ req: { user } }) => isOwner(user)

/** Field access for an owner account only. */
export const ownerOnlyField: FieldAccess = ({ req: { user } }) => isOwner(user)
