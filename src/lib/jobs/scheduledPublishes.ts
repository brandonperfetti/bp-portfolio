import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import type { Payload } from 'payload'

/** The Payload task behind "Schedule publish" in `/admin`. */
const TASK = 'schedulePublish'

/**
 * How late a schedule may still run: six hours.
 *
 * @remarks Something scheduled for this morning should not appear days later,
 * when an owner has long stopped expecting it. It also keeps the first run from
 * firing what was stored long before anything ran schedules (#510). One that is
 * less late than this does run then, so the owner reads the list of stored
 * schedules first (`docs/MAINTENANCE.md` § Scheduled publishes). Long enough to
 * outlast a late or dropped run of the caller.
 */
export const GRACE_MS = 6 * 60 * 60 * 1000

/**
 * When a job still marked as running counts as interrupted: thirty minutes.
 *
 * @remarks Well past the longest a run can take, so a job that is running now
 * is never mistaken for one whose process died.
 */
export const INTERRUPTED_MS = 30 * 60 * 1000

/**
 * How long the lock may sit idle before Postgres ends its transaction: two
 * minutes, past the route's `maxDuration`.
 *
 * @remarks A function that is frozen keeps its connection, and Postgres cannot
 * tell it from one that is at work. Without this its lock could hold every later
 * run off.
 */
export const LOCK_IDLE_MS = 2 * 60 * 1000

/** Why a job was refused, stored on it. Exported so tests pin the wording. */
export const REFUSALS = {
  interrupted:
    'The run of this schedule was interrupted. Check the document, then schedule it again.',
  invalid:
    'This schedule does not name one post or page and the account to run as, so it was not run. Schedule it again.',
  missed:
    'This schedule was missed and is too old to run now. Schedule it again.',
  unconfirmed:
    'This schedule ran, but the document does not show it. Check the document, then schedule it again.',
} as const

/** What one run did, in counts only: the caller's log is public. */
export type RunSummary = {
  /** Another run is under way; this one did nothing. */
  busy: boolean
  /** Ran and did not succeed. The reason is on the job and in the server log. */
  failed: number
  /** Was cut off by an earlier run that died, and is not retried. */
  interrupted: number
  /** Did not say what to publish, or as whom. */
  invalid: number
  /** Was due longer ago than {@link GRACE_MS}. */
  missed: number
  /** More is due: call again. */
  more: boolean
  /** Published or unpublished. */
  succeeded: number
}

type Db = PostgresAdapter['drizzle']

/** The input `/admin` stores. Nothing here trusts that a job has it. */
type Input = {
  doc?: { relationTo?: unknown; value?: unknown } | null
  global?: unknown
  type?: unknown
  user?: unknown
} | null

const errorOf = (reason: keyof typeof REFUSALS): string =>
  JSON.stringify({ message: REFUSALS[reason], name: reason })

/** Mark the jobs a condition matches as failed, and count them. */
const refuse = async (
  db: Db,
  reason: keyof typeof REFUSALS,
  condition: ReturnType<typeof sql>,
): Promise<number> => {
  const { rows } = await db.execute(sql`
    UPDATE payload_jobs
       SET has_error = true, processing = false, error = ${errorOf(reason)}::jsonb, updated_at = now()
     WHERE task_slug = ${TASK}
       AND completed_at IS NULL
       AND has_error IS NOT TRUE
       AND ${condition}
    RETURNING id`)
  return rows.length
}

/**
 * The document a job is for and the status it asks for, or null when it does
 * not name one document, what to do with it and an account to run as.
 *
 * @remarks Payload runs a job without an account with access overridden. The id
 * must be written the one way the agent rules look it up
 * (`readPublicationState`): `Number` would also read `0x10` as a document.
 */
const targetOf = (input: Input) => {
  const { relationTo, value } = input?.doc ?? {}
  const { global, type = 'publish', user } = input ?? {}
  if (
    (relationTo !== 'posts' && relationTo !== 'pages') ||
    // A list of one id reads as that id.
    (typeof value !== 'string' && typeof value !== 'number') ||
    !/^[1-9]\d*$/.test(String(value)) ||
    (type !== 'publish' && type !== 'unpublish') ||
    (global !== undefined && global !== null) ||
    typeof user !== 'object' ||
    user === null ||
    Array.isArray(user)
  ) {
    return null
  }
  return {
    id: Number(value),
    relationTo,
    status: type === 'unpublish' ? 'draft' : 'published',
    table: sql.identifier(relationTo),
    versions: sql.identifier(`_${relationTo}_v`),
  }
}

/**
 * Run the next scheduled publish or unpublish that is due (#510).
 *
 * @remarks Only those: a job of any other task is left alone. It runs through
 * Payload's own queue, so it runs as the account that scheduled it, with that
 * account's access now (`payload/dist/versions/schedule/job.js`).
 *
 * **One job per call**, the earliest first, and `more` says whether to call
 * again. Next purges a route's caches once its handler has returned, so with
 * several jobs a run that died in one would lose the purges of those before it.
 * Taken one by one, an unpublish cannot overtake the publish before it either,
 * and two runs never overlap. The lock is a transaction's because on the
 * transaction-mode pooler only a transaction stays on one connection. It keeps
 * that connection for the run. Payload's claim is atomic as well, so even
 * without the lock no job runs twice.
 *
 * A job that fails keeps its error and is not retried; nor is one that was cut
 * off, because the publish may have been stored before the run died. Payload
 * reports a lost commit as done and deletes the job, so the run looks for the
 * version the publish makes as well as the document's status, and a job that
 * did not leave both is stored again as failed. The status alone would not tell: a
 * live post with a newer draft is published before the job as well as after it.
 *
 * @param payload - The Payload instance.
 * @param now - The time, for tests.
 * @returns What happened. Throws when the queue itself cannot be worked.
 */
export const runScheduledPublishes = async (
  payload: Payload,
  now: Date = new Date(),
): Promise<RunSummary> => {
  const db = (payload.db as unknown as PostgresAdapter).drizzle
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
  const due = sql`
    task_slug = ${TASK}
      AND completed_at IS NULL
      AND has_error IS NOT TRUE
      AND processing IS FALSE
      AND wait_until >= ${ago(GRACE_MS)}::timestamptz
      AND wait_until <= ${ago(0)}::timestamptz`
  const summary: RunSummary = {
    busy: false,
    failed: 0,
    interrupted: 0,
    invalid: 0,
    missed: 0,
    more: false,
    succeeded: 0,
  }

  return db.transaction(async (lock) => {
    const { rows: locked } = await lock.execute(
      sql`SELECT pg_try_advisory_xact_lock(510, 0) AS held`,
    )
    if (locked[0]?.held !== true) return { ...summary, busy: true }
    await lock.execute(
      sql`SELECT set_config('idle_in_transaction_session_timeout', ${String(LOCK_IDLE_MS)}, true)`,
    )

    // Everything below is on other connections, so it is stored even if the
    // run dies.
    summary.interrupted = await refuse(
      db,
      'interrupted',
      sql`processing IS TRUE AND updated_at < ${ago(INTERRUPTED_MS)}::timestamptz`,
    )
    summary.missed = await refuse(
      db,
      'missed',
      sql`processing IS NOT TRUE AND wait_until < ${ago(GRACE_MS)}::timestamptz`,
    )

    const { rows: next } = await db.execute(sql`
      SELECT id, input, queue, wait_until FROM payload_jobs
       WHERE ${due} ORDER BY wait_until, id LIMIT 1`)
    if (next.length === 0) return summary

    const job = next[0]
    const target = targetOf(job.input as Input)
    if (!target) {
      summary.invalid = await refuse(
        db,
        'invalid',
        sql`processing IS NOT TRUE AND id = ${job.id}`,
      )
    } else {
      // Only here: Payload deletes a job that is done, and a run that dies after
      // that leaves nothing else to find the document by.
      const { relationTo, id, status: wanted } = target
      const log = { doc: `${relationTo}/${id}`, jobID: job.id, wanted }
      payload.logger.info({ ...log, msg: '[schedules] running a schedule' })
      const { rows: before } = await db.execute(
        sql`SELECT coalesce(max(id), 0) AS version FROM ${target.versions}`,
      )
      const { jobStatus } = await payload.jobs.run({
        allQueues: true,
        limit: 1,
        where: { id: { equals: job.id } },
      })
      const status = jobStatus?.[String(job.id)]?.status
      if (status === 'success') {
        const { rows: shown } = await db.execute(sql`
          SELECT 1 FROM ${target.versions} v
            JOIN ${target.table} d ON d.id = v.parent_id
           WHERE d.id = ${id} AND d._status = ${wanted}
             AND v.version__status = ${wanted}
             AND v.id > ${before[0].version} LIMIT 1`)
        if (shown.length > 0) {
          summary.succeeded = 1
        } else {
          summary.failed = 1
          payload.logger.error({
            ...log,
            msg: `[schedules] ${REFUSALS.unconfirmed}`,
          })
          await db.execute(sql`
            INSERT INTO payload_jobs (input, queue, task_slug, wait_until, has_error, error)
            VALUES (${JSON.stringify(job.input)}::jsonb, ${job.queue}, ${TASK},
                    ${job.wait_until}, true, ${errorOf('unconfirmed')}::jsonb)`)
        }
      } else if (status) {
        summary.failed = 1
      } else {
        // Somebody else took or cancelled it. If not, the next call would pick it
        // again, and so would every other.
        const { rows: stuck } = await db.execute(
          sql`SELECT 1 FROM payload_jobs WHERE id = ${job.id} AND ${due}`,
        )
        if (stuck.length > 0) {
          throw new Error('A schedule that is due could not be claimed.')
        }
      }
    }

    const { rows: left } = await db.execute(
      sql`SELECT 1 FROM payload_jobs WHERE ${due} LIMIT 1`,
    )
    return { ...summary, more: left.length > 0 }
  })
}
