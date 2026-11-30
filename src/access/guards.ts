import { APIError, type Payload } from 'payload'

import { guardAgentWrites } from './checkedWrites'
import { guardAccounts } from './guardAccounts'
import { guardPreferences } from './guardPreferences'
import { guardScheduling } from './guardScheduling'
import { guardPostDeletes } from './postWrites'

/** The refusal text, exported so tests pin the exact wording. */
export const UNGUARDED_ERROR =
  'This account cannot be used right now. Try again later.'

/**
 * Marks an adapter that has all the guards.
 *
 * @remarks A registered symbol on the adapter, not a module-level set: a
 * development reload evaluates this module again and keeps the adapter.
 */
const GUARDED = Symbol.for('bp-portfolio.accessGuards')

/**
 * Install what the role rules need around the database adapter (#489).
 *
 * @remarks Run on every connect (`src/payload.config.ts`), so each guard is
 * idempotent. The mark comes last: an install that throws leaves none, and the
 * connection fails with it.
 *
 * @param payload - The Payload instance whose adapter has connected.
 */
export const installGuards = (payload: Payload): void => {
  guardAccounts(payload)
  guardAgentWrites(payload)
  guardPreferences(payload)
  guardPostDeletes(payload)
  guardScheduling(payload)
  Object.defineProperty(payload.db, GUARDED, { value: true })
}

/**
 * Whether the guards are installed on this instance's adapter.
 *
 * @remarks The rules for an account that is not an owner hold only with them,
 * so access functions and the Users hooks ask this before they let one in. It
 * does not depend on the code that installs them having run.
 *
 * @param payload - The instance a request belongs to. A missing one counts as
 *   not guarded.
 */
export const guardsInstalled = (payload: Payload | undefined): boolean =>
  (payload?.db as { [GUARDED]?: unknown } | undefined)?.[GUARDED] === true

/** The refusal of an account in a process without the guards. */
export const unguardedError = () =>
  new APIError(UNGUARDED_ERROR, 503, undefined, true)
