import { Forbidden, type Payload, type PayloadRequest } from 'payload'

import { isOwner } from './roles'

const PREFERENCES = 'payload-preferences'

const guarded = new WeakSet<Payload['db']>()

/**
 * Keep Payload's own preference writes for owners (#489).
 *
 * @remarks `POST` and `DELETE /api/payload-preferences/:key` write the
 * caller's row through `payload.db` and consult neither the collection's
 * access functions nor a hook (`payload/dist/preferences/operations`), so
 * `enforceRoleAccess` cannot reach them. Preferences are the admin panel's,
 * which only owners enter.
 *
 * A request with nobody signed in is left alone: those routes refuse it
 * themselves, and server code has no account.
 *
 * @param payload - The initialised Payload instance.
 */
export const guardPreferences = (payload: Payload): void => {
  const { db } = payload
  if (guarded.has(db)) return
  guarded.add(db)

  const assertOwner = (args: {
    collection: string
    req?: Partial<PayloadRequest>
  }): void => {
    const user = args.req?.user
    if (args.collection === PREFERENCES && user && !isOwner(user)) {
      throw new Forbidden(args.req?.t)
    }
  }

  const upsert = db.upsert.bind(db)
  const deleteOne = db.deleteOne.bind(db)
  db.upsert = async (args) => {
    assertOwner(args)
    return upsert(args)
  }
  db.deleteOne = async (args) => {
    assertOwner(args)
    return deleteOne(args)
  }
}
