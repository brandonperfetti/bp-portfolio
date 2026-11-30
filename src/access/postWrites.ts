import { sql } from '@payloadcms/db-postgres'
import type {
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  Payload,
  PayloadRequest,
} from 'payload'

import { transactionDb } from '@/access/transactionDb'

const lockPost = async (req: PayloadRequest, id: number): Promise<void> => {
  const db = await transactionDb(req)
  await db.execute(sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`)
}

/**
 * Hold a post's row before anything of an update is written (#489).
 *
 * @remarks A draft save or an autosave writes versions only, so two of them
 * could each leave a version marked as the latest, and the post would be listed
 * twice. A save and a delete could also lock the post and its versions in
 * opposite orders. With the row held first, they go one at a time. Which version
 * is the latest stays Payload's to decide, by its time.
 *
 * `FOR NO KEY UPDATE` is the lock a write of the row takes; `FOR UPDATE` would
 * deadlock two posts that list each other as related. Runs first in
 * `beforeChange`.
 */
export const lockPostUpdate: CollectionBeforeChangeHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation === 'update') await lockPost(req, Number(originalDoc?.id))
  return data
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
 * @remarks Payload deletes the versions first, then the post's scheduled jobs
 * and the post last (`payload/dist/collections/operations/deleteByID.js`). A
 * schedule queued in between would be left behind for a post that is gone. With
 * the row held from the first of those writes, `guardScheduling` either queued
 * before it, and its job is deleted too, or waits and is refused. It also puts a
 * delete in the order of a save (`lockPostUpdate`): the post, then its versions.
 *
 * Deleting the versions is the first write to the post's own rows, after the
 * edit-lock check. A save's old-version cleanup calls the same method: only a
 * delete marked by `markPostDelete` locks.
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
      await lockPost(args.req as PayloadRequest, id)
    }
    return deleteVersions(args)
  }
}
