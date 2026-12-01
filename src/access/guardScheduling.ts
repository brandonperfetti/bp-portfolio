import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import type { Payload } from 'payload'

/** What scheduling a deleted post throws, exported so tests pin the wording. */
export const POST_GONE_ERROR = '[jobs] the post to schedule no longer exists'

const guarded = new WeakSet<Payload['db']>()

/** The post a `payload-jobs` insert schedules, or null for anything else. */
const scheduledPost = (args: {
  collection: string
  data: Record<string, unknown>
}): number | null => {
  if (args.collection !== 'payload-jobs') return null
  const { input, taskSlug } = args.data as {
    input?: { doc?: { relationTo?: unknown; value?: unknown } | null } | null
    taskSlug?: unknown
  }
  if (taskSlug !== 'schedulePublish' || input?.doc?.relationTo !== 'posts') {
    return null
  }
  const id = Number(input.doc.value)
  return Number.isInteger(id) ? id : null
}

/**
 * Put scheduling a post and deleting it in a strict order, and report a
 * schedule that was not stored (#489).
 *
 * @remarks A job queued after its post was deleted would never publish
 * anything, and whoever scheduled it would believe it will. So queueing locks the
 * post's row, as a delete does (`guardPostDeletes`), and refuses when it is gone.
 *
 * The job is queued through `payload.db.create` (`payload/dist/queues/localAPI.js`),
 * which no access function or hook sees.
 *
 * @param payload - The initialised Payload instance.
 */
export const guardScheduling = (payload: Payload): void => {
  const { db } = payload
  if (guarded.has(db)) return
  guarded.add(db)

  const adapter = db as unknown as PostgresAdapter
  const create = db.create.bind(db)

  db.create = async (args) => {
    const id = scheduledPost(args)
    if (id === null) return create(args)

    // A caller's own transaction may already hold the row: a second one would
    // wait for it for ever.
    const callers = await args.req?.transactionID
    const transactionID = callers ?? (await db.beginTransaction())
    try {
      const session = transactionID
        ? adapter.sessions[transactionID]
        : undefined
      if (!transactionID || !session) {
        throw new Error('[jobs] scheduling a post needs a transaction')
      }
      const { rows } = await session.db.execute(
        sql`SELECT id FROM posts WHERE id = ${id} FOR NO KEY UPDATE`,
      )
      if (rows.length === 0) throw new Error(POST_GONE_ERROR)
      const job = await create({
        ...args,
        req: { ...args.req, transactionID },
      })
      if (!callers) {
        await db.commitTransaction(transactionID)
        // A commit of a transaction that had already failed rolls back and
        // reports no error, and whoever scheduled the post would believe it is.
        const stored = await adapter.drizzle.execute(
          sql`SELECT 1 FROM payload_jobs WHERE id = ${job.id}`,
        )
        if (stored.rows.length === 0) {
          throw new Error('[jobs] the scheduled job was not stored')
        }
      }
      return job
    } catch (error) {
      if (!callers && transactionID) await db.rollbackTransaction(transactionID)
      throw error
    }
  }
}
