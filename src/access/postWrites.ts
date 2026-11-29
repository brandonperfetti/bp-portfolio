import { sql } from '@payloadcms/db-postgres'
import type {
  CollectionBeforeDeleteHook,
  Payload,
  PayloadRequest,
} from 'payload'

import { transactionDb } from '@/access/transactionDb'

/** The advisory lock class of post writes, one after the account writes' 489. */
const POST_WRITES = 490

type Db = Awaited<ReturnType<typeof transactionDb>>

/**
 * Queue for a post before taking its row lock (#489).
 *
 * @remarks A row lock is not fair: a waiter that wakes to a newer row starts
 * over, so an agent that keeps saving a draft could hold off the owner's
 * delete or schedule of it. Every write that locks a post's row takes this
 * transaction lock first, so they go one at a time and each meets at most one
 * competitor for the row. Run it on the write's own transaction: anywhere else
 * it is released at once.
 *
 * @param db - The write transaction's database, from `transactionDb`.
 * @param id - The post.
 */
export const queuePostWrite = async (db: Db, id: number): Promise<void> => {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(${POST_WRITES}::int, ${id}::int)`,
  )
}

/** The posts each request is deleting, from `markPostDelete` to the delete. */
const deleting = new WeakMap<object, Set<number>>()

/**
 * Say that this request deletes a post, so `guardPostDeletes` locks it.
 *
 * @remarks Not the lock itself: `beforeDelete` runs before Payload's edit-lock
 * check. When the caller does not override the lock, that check reads on the
 * delete's own connection at READ COMMITTED and on another one at a snapshot
 * isolation level (`@payloadcms/drizzle/dist/postgres/findDocumentLocks.js`),
 * and a delete should not hold the post while it waits for a connection. A
 * delete with no transaction to lock in is refused here, because Payload only
 * logs an error from the versions' deletion and would delete the post without
 * them.
 */
export const markPostDelete: CollectionBeforeDeleteHook = async ({
  id,
  req,
}) => {
  await transactionDb(req)
  const ids = deleting.get(req) ?? new Set<number>()
  ids.add(Number(id))
  deleting.set(req, ids)
}

const guarded = new WeakSet<Payload['db']>()

/**
 * Lock a post the moment its delete starts writing (#489).
 *
 * @remarks Payload deletes the versions first and the post last, the other way
 * round from `enforceNeverPublished`, which holds the post while its save
 * writes a version. Without this lock an owner's delete would deadlock with an
 * agent that keeps saving the draft, and fail each time. Deleting the versions
 * is the first write to the post's own rows, after the edit-lock check
 * (`payload/dist/collections/operations/deleteByID.js`). A save's old-version
 * cleanup calls the same method: only a delete marked by `markPostDelete` locks.
 *
 * @param payload - The initialised Payload instance.
 */
export const guardPostDeletes = (payload: Payload): void => {
  const { db } = payload
  if (guarded.has(db)) return
  guarded.add(db)

  const deleteVersions = db.deleteVersions.bind(db)
  db.deleteVersions = async (args) => {
    const id = Number(
      (args.where?.parent as { equals?: unknown } | undefined)?.equals,
    )
    if (
      args.collection === 'posts' &&
      args.req &&
      deleting.get(args.req)?.delete(id)
    ) {
      const write = await transactionDb(args.req as PayloadRequest)
      await queuePostWrite(write, id)
      await write.execute(
        sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
      )
    }
    return deleteVersions(args)
  }
}
