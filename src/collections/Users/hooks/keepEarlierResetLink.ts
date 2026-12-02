import {
  isolateObjectProperty,
  type CollectionBeforeChangeHook,
  type CollectionSlug,
  type PayloadRequest,
  type SendEmailOptions,
} from 'payload'

/** Where a forgot-password request keeps the link its new token replaced. */
const SLOT = 'keepEarlierResetLink'

/** The earlier, unexpired link, and the token written over it. */
type Replaced = {
  expiration: string
  id: number | string
  next: string
  token: string
}

type Slot = { replaced?: Replaced }

const slotOf = (req: PayloadRequest): Slot | undefined =>
  req.context[SLOT] as Slot | undefined

/**
 * Note the unexpired link a forgot-password request is about to replace, so
 * {@link keepEarlierResetLink} can put it back if the new one is never sent.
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
  const next: unknown = data.resetPasswordToken
  const token: unknown = originalDoc.resetPasswordToken
  const expiration: unknown = originalDoc.resetPasswordExpiration
  if (
    typeof next === 'string' &&
    typeof token === 'string' &&
    token !== next &&
    typeof expiration === 'string' &&
    Date.parse(expiration) > Date.now()
  ) {
    slot.replaced = { expiration, id: originalDoc.id, next, token }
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
    const alone = isolateObjectProperty(req, 'transactionID')
    alone.transactionID = undefined
    try {
      await payload.db.updateOne({
        collection,
        data: {
          resetPasswordExpiration: replaced.expiration,
          resetPasswordToken: replaced.token,
        },
        options: { atomic: true },
        req: alone,
        where: {
          and: [
            { id: { equals: replaced.id } },
            { resetPasswordToken: { equals: replaced.next } },
          ],
        },
      })
    } catch (err) {
      payload.logger.error({
        err,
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
