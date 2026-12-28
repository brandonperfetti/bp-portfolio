import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import type { Payload, PayloadRequest, TaskConfig } from 'payload'

/**
 * The Payload task that asks bpOS to rebuild its static snapshot (#569).
 *
 * @remarks bpOS (the macOS-style portfolio) reads this site's published
 * Projects, Posts (with their tag titles) and Certifications, its Work
 * History, Tech Stack and Uses, and the Identity and Site Settings globals at
 * build time, so an edit reaches it only on its next deploy. A change readers
 * are served to any of those queues this task
 * (`src/hooks/queueBposDeployHook.ts`); the scheduled-publishes clock runs it
 * (`/api/scheduled-publishes`).
 */
export const BPOS_DEPLOY_TASK = 'deployBpos'

/**
 * How many times a failed deploy call is tried again before the job is left
 * failed: three, so four calls at most, one per run of the clock.
 *
 * @remarks Payload counts a failure with tries left as pending again
 * (`hasError: false`), so the next run of the clock tries it. A job left
 * failed for good no longer debounces, and the next publish queues a new one.
 */
export const BPOS_DEPLOY_RETRIES = 3

/**
 * When a claimed job counts as interrupted: thirty minutes, as for schedules
 * (`INTERRUPTED_MS` in `scheduledPublishes.ts`).
 *
 * @remarks Far past one call's {@link BPOS_DEPLOY_TIMEOUT_MS}, so a job being
 * run now is never released. Payload never releases the claim of a process
 * that died, and a job left claimed would never run.
 */
export const BPOS_INTERRUPTED_MS = 30 * 60 * 1000

/**
 * The one-minute settle window starts with the transaction that queues
 * or extends the job.
 *
 * @remarks The job becomes visible at commit (see {@link queueBposDeploy}).
 * A slow save can use up the settle minute before then. The window lets
 * nearby edits share a build when the scheduler runs between them.
 */
export const BPOS_DEPLOY_SETTLE_MS = 60_000

/** How long one deploy call may take before it counts as failed. */
export const BPOS_DEPLOY_TIMEOUT_MS = 15_000

/**
 * The advisory lock that makes "is one pending? if not, queue one" a single
 * step, so two publishes at once cannot both queue.
 */
const QUEUE_LOCK = sql`pg_advisory_xact_lock(569, 0)`

/**
 * bpOS's deploy hook, or `null` while it is not configured.
 *
 * @remarks The URL is a secret: anyone holding it can start bpOS builds. It is
 * read here and passed to `fetch` only, and nothing in this module puts it in
 * a log line, an error or a response. An empty or blank value counts as unset.
 */
export const bposDeployHookUrl = (): null | string => {
  const value = process.env.BPOS_DEPLOY_HOOK_URL?.trim()
  return value ? value : null
}

/** Why a deploy call failed, stored on the job. Never carries the URL. */
export class BposDeployError extends Error {
  /** @param message - What failed, in words that never name the URL. */
  constructor(message: string) {
    super(message)
    this.name = 'BposDeployError'
  }
}

/**
 * Call bpOS's deploy hook once.
 *
 * @param url - The hook, from {@link bposDeployHookUrl}.
 * @param fetchImpl - `fetch`, for tests.
 * @throws {@link BposDeployError} when the call is not answered with a 2xx.
 *   Its message says only the status or the kind of failure: a network error
 *   from `fetch` can name the host or the address, so it is never passed on.
 *
 * @remarks Redirects are not followed, so the call goes to no other origin.
 */
export const callBposDeployHook = async (
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> => {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(BPOS_DEPLOY_TIMEOUT_MS),
    })
  } catch (error) {
    // A DOMException is not an Error in every runtime, so read the name.
    const name = (error as { name?: unknown } | null)?.name
    const timedOut = name === 'TimeoutError' || name === 'AbortError'
    throw new BposDeployError(
      timedOut
        ? `The bpOS deploy hook did not answer within ${BPOS_DEPLOY_TIMEOUT_MS} ms.`
        : 'The bpOS deploy hook could not be reached.',
    )
  }
  // The body is not needed; reading it frees the connection.
  await response.body?.cancel().catch(() => undefined)
  if (!response.ok) {
    throw new BposDeployError(
      `The bpOS deploy hook answered ${response.status}.`,
    )
  }
}

/**
 * The task as Payload registers it.
 *
 * @remarks With the hook unset by the time the job runs, it completes without
 * a call, saying so in its output: bpOS was turned off, and there is nothing to
 * retry. Payload stores a thrown {@link BposDeployError} on the job and retries
 * it {@link BPOS_DEPLOY_RETRIES} times.
 */
export const bposDeployTask: TaskConfig<{
  input: Record<string, never>
  output: { sent: boolean }
}> = {
  slug: BPOS_DEPLOY_TASK,
  label: 'Deploy bpOS',
  retries: BPOS_DEPLOY_RETRIES,
  outputSchema: [{ name: 'sent', type: 'checkbox', required: true }],
  handler: async () => {
    const url = bposDeployHookUrl()
    if (!url) return { output: { sent: false } }
    await callBposDeployHook(url)
    return { output: { sent: true } }
  },
}

/**
 * Queue one bpOS deploy, unless one is already waiting (#569).
 *
 * @param payload - The Payload instance.
 * @param req - The save's request, whose transaction the job joins.
 * @returns `true` when this call queued the job; `false` when the hook is
 *   unset or a job was already waiting.
 *
 * @remarks **The debounce.** Waiting means not done, not failed for good and
 * not running. Every publish until the clock next runs finds the one job and
 * adds nothing, so a batch of edits makes one build. A job that is running
 * does not count: it may already have called bpOS, so a change made now needs
 * a call of its own. A job between retries does count, since its next try
 * deploys the change too.
 *
 * **In the save's transaction.** The job, or the later start of a waiting
 * one, is written in the transaction of the save that asked for it, so no run
 * can see it until that save commits, however long the save takes, and a save
 * that is rolled back takes it with it. A run that finds a waiting job held by
 * an open save waits for that save's row lock. The write sits in a savepoint,
 * so a failure here is caught by the hook and leaves the save's transaction
 * usable. The lock is the transaction's, so concurrent saves queue one after
 * another here until each commits: the owner's saves are few. A save with no
 * transaction has already committed by the time its hook runs, and the job
 * gets a transaction of its own.
 *
 * **Within one transaction.** A bulk edit or delete runs every row's hooks at
 * once on one connection, where the lock holds no call back: it is that
 * transaction's already. So the check and the insert are one statement, which
 * no sibling call can run inside, and the rows of a bulk operation share a
 * job. The calls also take turns ({@link queueTurns}): each opens its
 * savepoint only after the one before it has closed. Opened together, every
 * savepoint has the same name, and one failed statement left the transaction
 * aborted under all of them: measured on Postgres, a bulk edit of five rows
 * whose first queue statement failed saved the five rows and queued nothing.
 * Taking turns, the next row's call queues the job (#650).
 *
 * The row is written as the schedule runner writes its own
 * (`scheduledPublishes.ts`): Payload's `jobs.queue` cannot take part in this
 * transaction.
 */
/**
 * The last queue write asked for on each open save transaction, so the next
 * one on it waits its turn. Keyed by the adapter's session object, which goes
 * when the transaction ends.
 */
const queueTurns = new WeakMap<object, Promise<unknown>>()

export const queueBposDeploy = async (
  payload: Payload,
  req?: Pick<PayloadRequest, 'transactionID'>,
): Promise<boolean> => {
  if (!bposDeployHookUrl()) return false
  const adapter = payload.db as unknown as PostgresAdapter
  const id = req?.transactionID ? await req.transactionID : undefined
  // The save's open session, as `reportFailedCommits` reads it; nested, its
  // `transaction` is a savepoint.
  const open = id == null ? undefined : adapter.sessions[id]
  const db = (open?.db ?? adapter.drizzle) as Pick<
    PostgresAdapter['drizzle'],
    'transaction'
  >
  const settled = sql`now() + make_interval(secs => ${BPOS_DEPLOY_SETTLE_MS / 1000})`
  const write = () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT ${QUEUE_LOCK}`)
      // A waiting job covers this change too: the later start, like a new job,
      // is seen only once this save commits. One statement, so no other call
      // on this connection can run between the check and the insert.
      const { rows: queued } = await tx.execute(sql`
      WITH waiting AS (
        UPDATE payload_jobs
           SET wait_until = greatest(coalesce(wait_until, now()), ${settled}),
               updated_at = now()
         WHERE task_slug = ${BPOS_DEPLOY_TASK}
           AND completed_at IS NULL
           AND has_error IS NOT TRUE
           AND processing IS NOT TRUE
        RETURNING id
      )
      INSERT INTO payload_jobs (input, task_slug, queue, wait_until)
      SELECT '{}'::jsonb, ${BPOS_DEPLOY_TASK}, 'default', ${settled}
       WHERE NOT EXISTS (SELECT 1 FROM waiting)
      RETURNING id`)
      return queued.length > 0
    })
  if (!open) return write()
  // After the write before it on this transaction, whether or not it failed.
  const turn = (queueTurns.get(open) ?? Promise.resolve()).then(write, write)
  queueTurns.set(open, turn)
  return turn
}

/** What one run of the deploy did, in counts: the caller's log is public. */
export type DeploySummary = {
  /** The call failed; the reason is on the job. */
  failed: number
  /** bpOS was asked to rebuild, or the job ended with the hook unset. */
  succeeded: number
}

/**
 * Run the bpOS deploy job, if one is due.
 *
 * @param payload - The Payload instance.
 * @param now - The time, for tests.
 * @returns Counts only. Throws when the queue itself cannot be worked.
 *
 * @remarks At most one job, through Payload's own runner, which claims it
 * atomically, so two runs at once never call bpOS twice for one job.
 *
 * First it releases a job claimed longer than {@link BPOS_INTERRUPTED_MS} ago:
 * its run died, maybe after bpOS was called and maybe before. Calling again
 * costs at most one more build, where not calling could leave a change out.
 * The released job runs like any other, and if another is waiting by then,
 * both run, one per call.
 */
export const runBposDeploy = async (
  payload: Payload,
  now: Date = new Date(),
): Promise<DeploySummary> => {
  const db = (payload.db as unknown as PostgresAdapter).drizzle
  const claimedBefore = new Date(now.getTime() - BPOS_INTERRUPTED_MS)
  const recoverable = sql`
    SELECT job.id
      FROM payload_jobs AS job
     WHERE job.task_slug = ${BPOS_DEPLOY_TASK}
       AND job.completed_at IS NULL
       AND job.has_error IS NOT TRUE
       AND (
         (job.processing IS TRUE
            AND job.updated_at < ${claimedBefore.toISOString()}::timestamptz)
         OR (job.processing IS NOT TRUE AND EXISTS (
           SELECT 1 FROM payload_jobs_log AS log
            WHERE log._parent_id = job.id
              AND log.task_slug = ${BPOS_DEPLOY_TASK}
              AND log.task_i_d = '1'
              AND log.state = 'succeeded'
         ))
       )`
  // Normal runs can leave immediately while a save has no committed job.
  // Take the producer's lock only when there is recovery work, then recheck
  // the candidates under row locks because another runner may have won.
  const { rows: recoveryNeeded } = await db.execute(sql`${recoverable} LIMIT 1`)
  if (recoveryNeeded.length > 0) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT ${QUEUE_LOCK}`)
      // Payload treats a saved success for standalone task '1' as complete,
      // even after a later failure. Preserve the historical entry under a
      // separate task id so the next run calls bpOS and counts failures.
      await tx.execute(sql`
        WITH recovering AS (
          ${recoverable} ORDER BY job.id FOR NO KEY UPDATE
        ), archived AS (
          UPDATE payload_jobs_log AS log
             SET task_i_d = 'interrupted:1'
            FROM recovering
           WHERE log._parent_id = recovering.id
             AND log.task_slug = ${BPOS_DEPLOY_TASK}
             AND log.task_i_d = '1'
             AND log.state = 'succeeded'
        )
        UPDATE payload_jobs AS job SET processing = false, updated_at = now()
          FROM recovering
         WHERE job.id = recovering.id AND job.processing IS TRUE`)
    })
  }
  const { jobStatus } = await payload.jobs.run({
    allQueues: true,
    limit: 1,
    where: { taskSlug: { equals: BPOS_DEPLOY_TASK } },
  })
  const statuses = Object.values(jobStatus ?? {}).map(({ status }) => status)
  return {
    failed: statuses.filter((status) => status !== 'success').length,
    succeeded: statuses.filter((status) => status === 'success').length,
  }
}
