import type { AccessArgs } from 'payload'

import type { User } from '@/payload-types'

type IsAuthenticated = (args: AccessArgs<User>) => boolean

/**
 * Whether a principal is a CMS account: a row of the Users collection.
 *
 * @remarks Not `Boolean(user)`. The MCP key collection is an auth collection
 * too, and Payload 3.94 does not authenticate a key as a user of its own; this
 * keeps that true if an upgrade does.
 *
 * @param user - `req.user`.
 */
export const isStaff = (user: unknown): boolean =>
  (user as { collection?: unknown } | null | undefined)?.collection === 'users'

/**
 * Access control that allows any logged-in Payload admin user.
 *
 * @remarks Payload auth guards the `/admin` UI and Local/REST APIs. End-user
 * (Clerk) identity is handled separately and never grants CMS access.
 */
export const authenticated: IsAuthenticated = ({ req: { user } }) =>
  isStaff(user)
