import {
  isolateObjectProperty,
  type CollectionBeforeChangeHook,
  type CollectionSlug,
  type PayloadRequest,
  type SendEmailOptions,
} from 'payload'

import { boundedErrorMessage } from '@/lib/observability/boundedErrorMessage'

/** Where a forgot-password request keeps the link its new token replaced. */
const SLOT = 'keepEarlierResetLink'

/** The earlier, unexpired link, and the token written over it. */
type Replaced = {
  earlierExpiration: string
  earlierToken: string
  id: number | string
  newToken: string
}

type Slot = { replaced?: Replaced }

const slotOf = (req: PayloadRequest): Slot | undefined =>
  req.context[SLOT] as Slot | undefined

/**
 * Note the unexpired link a forgot-password request is about to replace, so
 * {@link keepEarlierResetLink} can put it back if the new one is never sent.
 * The two share this module because they share the request-context slot.
 *
 * @remarks Acts only inside a request that {@link keepEarlierResetLink}
 * prepared, where the update is Payload's write of the new token. An earlier
 * link that has expired, or none, is not noted: there is nothing to keep.
 */
export const rememberReplacedReset: CollectionBeforeChangeHook = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  const slot = slotOf(req)
  if (!slot || operation !== 'update' || !originalDoc) return data
  const newToken: unknown = data.resetPasswordToken
  const earlierToken: unknown = originalDoc.resetPasswordToken
  const earlierExpiration: unknown = originalDoc.resetPasswordExpiration
  if (
    typeof newToken === 'string' &&
    typeof earlierToken === 'string' &&
    earlierToken !== newToken &&
    typeof earlierExpiration === 'string' &&
    Date.parse(earlierExpiration) > Date.now()
  ) {
    slot.replaced = {
      earlierExpiration,
      earlierToken,
      id: originalDoc.id,
      newToken,
    }
  }
  return data
}

/**
 * Keep the earlier reset link working when the email for a new one fails
 * (#505).
 *
 * @param args - The forgot-password operation's arguments, after
 * `releaseRequestTransaction` has ended its transaction.
 * @returns The same arguments with a request whose email adapter, if the send
 * throws, first puts the earlier token and expiry back.
 *
 * @remarks With no transaction open, Payload's write of the new token commits
 * on its own before the email is sent, and its rollback on a failed send has
 * nothing to undo. So the send is wrapped instead, on this request only: the
 * operation reads `req.payload.email` once its `beforeOperation` hooks have
 * run (Payload 3.94.2, `auth/operations/forgotPassword.js`). The restore is
 * one conditional write, made with no transaction and only while the row
 * still holds the token that failed, so a newer link is never overwritten.
 * No transaction is held through the send. Payload's minimum email interval
 * is untouched: its own catch still frees it after a failed send.
 *
 * Only the send is wrapped. A custom `generateEmailHTML` or
 * `generateEmailSubject` that threw would still leave the new token; this
 * collection configures neither.
 */
export function keepEarlierResetLink<A extends { req: PayloadRequest }>(
  args: A,
  collection: CollectionSlug,
): A {
  const { req } = args
  const { payload } = req
  const { email } = payload
  const slot: Slot = {}
  req.context[SLOT] = slot

  const restore = async () => {
    const { replaced } = slot
    if (!replaced) return
    const untransacted = isolateObjectProperty(req, 'transactionID')
    untransacted.transactionID = undefined
    try {
      await payload.db.updateOne({
        collection,
        data: {
          resetPasswordExpiration: replaced.earlierExpiration,
          resetPasswordToken: replaced.earlierToken,
        },
        options: { atomic: true },
        req: untransacted,
        where: {
          and: [
            { id: { equals: replaced.id } },
            { resetPasswordToken: { equals: replaced.newToken } },
          ],
        },
      })
    } catch (error) {
      // A query error can quote its parameters, and both tokens are live
      // credentials, so only a bounded message with them withheld is logged.
      payload.logger.error({
        message: boundedErrorMessage(error, [
          replaced.earlierToken,
          replaced.newToken,
        ]),
        msg: 'Failed to restore the earlier password-reset link',
      })
    }
  }

  const wrapped = isolateObjectProperty(email, 'sendEmail')
  wrapped.sendEmail = async (message: SendEmailOptions) => {
    try {
      return await email.sendEmail(message)
    } catch (error) {
      await restore()
      throw error
    }
  }
  const scopedPayload = isolateObjectProperty(payload, 'email')
  scopedPayload.email = wrapped
  const scopedReq = isolateObjectProperty(req, 'payload')
  scopedReq.payload = scopedPayload
  return { ...args, req: scopedReq }
}
