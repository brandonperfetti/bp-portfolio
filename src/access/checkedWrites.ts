import type { PostgresAdapter } from '@payloadcms/db-postgres'
import { APIError, type Payload, type PayloadRequest } from 'payload'

import { isAgent } from '@/access/roles'

/** The refusal text, exported so tests pin the exact wording. */
export const UNCHECKED_WRITE_ERROR =
  'This change could not be checked and saved together. Try again.'

/** The documents each transaction has checked and locked for an agent's write. */
const checked = new WeakMap<object, Set<string>>()

const keyOf = (collection: string, id: unknown) => `${collection}:${String(id)}`

/**
 * Record that a transaction checked a document and holds its row lock.
 *
 * @param db - The write transaction's database, from `transactionDb`.
 * @param collection - The document's collection.
 * @param id - The document.
 */
export const markChecked = (
  db: object,
  collection: 'media' | 'posts',
  id: number | string,
): void => {
  const known = checked.get(db) ?? new Set<string>()
  known.add(keyOf(collection, id))
  checked.set(db, known)
}

const guarded = new WeakSet<Payload['db']>()

/**
 * Store an agent's edit only on the transaction that checked it (#489).
 *
 * @remarks The checks hold because their row lock lasts until the write. When a
 * request's transaction ends in between, Payload does not stop: it deletes
 * `req.transactionID` (`payload/dist/utilities/killTransaction.js`) and the
 * adapter stores the write on a pooled connection instead
 * (`@payloadcms/drizzle/dist/utilities/getTransaction.js`), where nothing is
 * locked. Any failed nested read does that, and so does another operation that
 * shares the request. So the write itself is refused here, whatever ended it.
 *
 * @param payload - The initialised Payload instance.
 */
export const guardAgentWrites = (payload: Payload): void => {
  const { db } = payload
  if (guarded.has(db)) return
  guarded.add(db)

  const adapter = db as unknown as PostgresAdapter
  type Request = Partial<PayloadRequest> | undefined
  const held = (req: Request, collection: string): boolean =>
    isAgent(req?.user) && (collection === 'posts' || collection === 'media')
  const liveTransaction = async (req: Request): Promise<object | undefined> => {
    const key = await req?.transactionID
    return key === undefined || key === null
      ? undefined
      : adapter.sessions[key]?.db
  }
  const refuse = (): never => {
    throw new APIError(UNCHECKED_WRITE_ERROR, 409, undefined, true)
  }
  const refuseUnchecked = async (
    req: Request,
    collection: string,
    id: unknown,
  ): Promise<void> => {
    if (!held(req, collection)) return
    const write = await liveTransaction(req)
    if (!write || !checked.get(write)?.has(keyOf(collection, id))) refuse()
  }

  const updateOne = db.updateOne.bind(db)
  db.updateOne = async (args) => {
    await refuseUnchecked(args.req, args.collection, args.id)
    return updateOne(args)
  }

  const createVersion = db.createVersion.bind(db)
  db.createVersion = async (args) => {
    await refuseUnchecked(args.req, args.collectionSlug, args.parent)
    return createVersion(args)
  }

  // A new document has no row to lock. Marking it lets its first version follow
  // on the same transaction, and on no other.
  const create = db.create.bind(db)
  db.create = async (args) => {
    if (!held(args.req, args.collection)) return create(args)
    const write = (await liveTransaction(args.req)) ?? refuse()
    const doc = await create(args)
    markChecked(write, args.collection as 'media' | 'posts', doc.id)
    return doc
  }
}
