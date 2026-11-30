import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import type { Payload } from 'payload'

/** The Payload task behind "Schedule publish" in `/admin`. */
const TASK = 'schedulePublish'

/**
 * How late a schedule may still run: six hours.
 *
 * @remarks Something scheduled for this morning should not appear days later,
 * when an owner has long stopped expecting it. That is also what makes the
 * first run safe: every schedule stored before anything ran them is older than
 * this, and is refused instead of fired (#510). Long enough to outlast a late
 * or dropped run of the caller.
 */
export const GRACE_MS = 6 * 60 * 60 * 1000

/**
 * When a job still marked as running counts as interrupted: thirty minutes.
 *
 * @remarks Well past the longest a run can take, so a job that is running now
 * is never mistaken for one whose process died.
 */
export const INTERRUPTED_MS = 30 * 60 * 1000

/** When a run stops taking further jobs, well inside the route's `maxDuration`. */
const BUDGET_MS = 3 * 60 * 1000

/** Why a job was refused, stored on it. Exported so tests pin the wording. */
export const REFUSALS = {
  interrupted:
    'The run of this schedule was interrupted. Check the document, then schedule it again.',
  missed:
    'This schedule was missed and is too old to run now. Schedule it again.',
  noAccount:
    'This schedule names no account to run as, so it was not run. Schedule it again.',
} as const

/** What one run did, in counts only: the caller's log is public. */
export type RunSummary = {
  /** Another run is under way; this one did nothing. */
  busy: boolean
  /** Ran and did not succeed. The reason is on the job and in the server log. */
  failed: number
  /** Was cut off by an earlier run that died, and is not retried. */
  interrupted: number
  /** Was due longer ago than {@link GRACE_MS}. */
  missed: number
  /** Had no account to run as. */
  noAccount: number
  /** Published or unpublished. */
  succeeded: number
  /** False when time ran out with jobs still due: the next run takes them. */
  finished: boolean
}

type Db = PostgresAdapter['drizzle']

/** Mark the jobs a condition matches as failed, and count them. */
const refuse = async (
  db: Db,
  reason: keyof typeof REFUSALS,
  condition: ReturnType<typeof sql>,
): Promise<number> => {
  const error = JSON.stringify({ message: REFUSALS[reason], name: reason })
  const { rows } = await db.execute(sql`
    UPDATE payload_jobs
       SET has_error = true, processing = false, error = ${error}::jsonb, updated_at = now()
     WHERE task_slug = ${TASK}
       AND completed_at IS NULL
       AND has_error IS NOT TRUE
       AND ${condition}
    RETURNING id`)
  return rows.length
}

/**
 * Run the scheduled publishes and unpublishes that are due (#510).
 *
 * @remarks Only those: a job of any other task is left alone. Each runs through
 * Payload's own queue, so it runs as the account that scheduled it, with that
 * account's access now (`payload/dist/versions/schedule/job.js`). A job that
 * stored no account would run with access overridden, so it is refused instead.
 *
 * One job is claimed at a time, the earliest first: claimed together, a run
 * that dies would take the jobs it never reached with it, and an unpublish
 * could overtake the publish before it. For the same reason two runs never
 * overlap. The lock is a transaction's, not a session's, so it needs no
 * connection of its own on the transaction-mode pooler and is gone with the
 * process that held it. Payload's claim is atomic as well, so even without the
 * lock no job runs twice.
 *
 * A job that fails keeps its error and is not retried; nor is one that was cut
 * off, because the publish may have been stored before the run died.
 *
 * @param payload - The Payload instance.
 * @param now - The clock, for tests.
 * @returns What happened. Throws when the queue itself cannot be worked.
 */
export const runScheduledPublishes = async (
  payload: Payload,
  now: () => Date = () => new Date(),
): Promise<RunSummary> => {
  const db = (payload.db as unknown as PostgresAdapter).drizzle
  const started = now().getTime()
  const oldest = new Date(started - GRACE_MS).toISOString()
  const due = new Date(started).toISOString()
  const stale = new Date(started - INTERRUPTED_MS).toISOString()
  const summary: RunSummary = {
    busy: false,
    failed: 0,
    finished: false,
    interrupted: 0,
    missed: 0,
    noAccount: 0,
    succeeded: 0,
  }

  return db.transaction(async (lock) => {
    const { rows } = await lock.execute(
      sql`SELECT pg_try_advisory_xact_lock(510, 0) AS held`,
    )
    if (rows[0]?.held !== true) return { ...summary, busy: true }

    // On their own connection, so they are stored even if the run dies.
    summary.interrupted = await refuse(
      db,
      'interrupted',
      sql`processing IS TRUE AND updated_at < ${stale}::timestamptz`,
    )
    summary.missed = await refuse(
      db,
      'missed',
      sql`processing IS NOT TRUE AND wait_until < ${oldest}::timestamptz`,
    )
    summary.noAccount = await refuse(
      db,
      'noAccount',
      sql`processing IS NOT TRUE
          AND wait_until <= ${due}::timestamptz
          AND jsonb_typeof(input->'user') IS DISTINCT FROM 'object'`,
    )

    while (now().getTime() - started < BUDGET_MS) {
      const { jobStatus, noJobsRemaining } = await payload.jobs.run({
        allQueues: true,
        limit: 1,
        processingOrder: 'waitUntil',
        where: {
          and: [
            { taskSlug: { equals: TASK } },
            { waitUntil: { greater_than_equal: oldest } },
            // What became due since was not looked at above.
            { waitUntil: { less_than_equal: due } },
          ],
        },
      })
      if (noJobsRemaining) return { ...summary, finished: true }
      for (const { status } of Object.values(jobStatus ?? {})) {
        summary[status === 'success' ? 'succeeded' : 'failed'] += 1
      }
    }
    return summary
  })
}
