import type { Payload } from 'payload'

import { guardAccounts } from './guardAccounts'
import { guardScheduling } from './guardScheduling'
import { guardPostDeletes } from './postWrites'

/**
 * Install the guards around the database adapter (#489).
 *
 * @remarks They hold what no access function or hook sees, because Payload
 * makes those writes through `payload.db`. Run on every connect
 * (`src/payload.config.ts`), so each guard is idempotent. An install that throws
 * fails the connection.
 *
 * @param payload - The Payload instance whose adapter has connected.
 */
export const installGuards = (payload: Payload): void => {
  guardAccounts(payload)
  guardPostDeletes(payload)
  guardScheduling(payload)
}
