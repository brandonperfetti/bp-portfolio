import type { PostgresAdapter } from '@payloadcms/db-postgres'
import type { PayloadRequest } from 'payload'

/**
 * The database to run SQL on inside a request's own transaction.
 *
 * @remarks A lock taken on another connection is released at once and holds
 * nothing, so no transaction, or one that is gone, is an error, not a fallback.
 * Payload deletes `req.transactionID` when any operation that shares the
 * request fails, and carries on (`payload/dist/utilities/killTransaction.js`).
 *
 * @param req - The request whose transaction the SQL belongs to.
 */
export const transactionDb = async (req: PayloadRequest) => {
  const key = await req.transactionID
  const adapter = req.payload.db as unknown as PostgresAdapter
  const db =
    key === undefined || key === null ? undefined : adapter.sessions[key]?.db
  if (!db) throw new Error('the write transaction is no longer active')
  return db
}
