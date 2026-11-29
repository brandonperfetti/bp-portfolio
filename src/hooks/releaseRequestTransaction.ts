import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import {
  commitTransaction,
  type CollectionBeforeOperationHook,
  type PayloadRequest,
} from 'payload'

/**
 * Ends the operation's still-empty transaction before its first write, so the
 * request uses one pooled connection at a time.
 *
 * @remarks Payload's later commit or rollback finds no transaction and does
 * nothing, and each write commits on its own. The trade: if the email then
 * fails, the stored token stays, unsent, and the next request replaces it.
 *
 * Only a transaction this operation opened may end here. A Local API caller
 * can pass a request with its own, whatever `payloadAPI` that request carries,
 * so the entry point decides: the Local API always passes `overrideAccess`,
 * and the REST and GraphQL handlers never do
 * (Payload 3.93.0: `auth/operations/local/forgotPassword.js` beside
 * `auth/endpoints/forgotPassword.js` and the GraphQL resolver).
 * A transaction that has already written is left alone as well. Code that
 * calls `forgotPasswordOperation` itself, inside a transaction of its own, is
 * not recognised; nothing does.
 */
export const releaseRequestTransaction: CollectionBeforeOperationHook = async ({
  args,
  operation,
  req,
}) => {
  if (operation !== 'forgotPassword' || 'overrideAccess' in args) return args

  const id = await req.transactionID
  const { sessions } = req.payload.db as unknown as PostgresAdapter
  const session = id == null ? undefined : sessions[id]
  if (!session) return args

  const { rows } = await session.db.execute(
    sql`SELECT pg_current_xact_id_if_assigned() IS NULL AS unwritten`,
  )
  if (rows[0]?.unwritten) await commitTransaction(req as PayloadRequest)
  return args
}
