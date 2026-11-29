import {
  commitTransaction,
  type CollectionBeforeOperationHook,
  type PayloadRequest,
} from 'payload'

/**
 * Ends the operation's still-empty transaction before its first write, so the
 * request uses one pooled connection at a time.
 *
 * @remarks `req` is the operation's own, so Payload's later commit or rollback
 * finds no transaction and does nothing, and each write commits on its own.
 * The trade: if the email then fails, the stored token stays, unsent, and the
 * next request replaces it. A Local API caller may have opened the transaction
 * for work of its own, so its transaction is left alone.
 */
export const releaseRequestTransaction: CollectionBeforeOperationHook = async ({
  args,
  operation,
  req,
}) => {
  if (operation === 'forgotPassword' && req.payloadAPI !== 'local') {
    await commitTransaction(req as PayloadRequest)
  }
  return args
}
