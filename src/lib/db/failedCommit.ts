import type { PostgresAdapter } from '@payloadcms/db-postgres'
import { APIError } from 'payload'

/** What a writer is told when a commit fails. */
export const FAILED_COMMIT_ERROR =
  'The database did not confirm this save. Reload to see whether it was stored before you try again.'

type Drizzle = PostgresAdapter['drizzle']
type Transaction = Drizzle['transaction']

const recording = new WeakSet<Drizzle>()
const reporting = new WeakSet<PostgresAdapter>()

/** Why each transaction ended badly, by the session Payload keeps for it. */
const failures = new WeakMap<object, unknown>()

/**
 * Makes `commitTransaction` fail when the commit did (#504).
 *
 * @remarks Payload puts a `catch` on the whole drizzle transaction that does
 * nothing once the transaction has begun, so a connection lost during `COMMIT`
 * came back as a successful save
 * `[source: @payloadcms/drizzle 3.94.2 transactions/beginTransaction.js]`. The
 * failure is recorded before that `catch` sees it and thrown by the commit that
 * waited for it. drizzle has released the connection by then.
 *
 * The message does not say the save was lost: the connection can drop after
 * PostgreSQL commits and before it answers. A rollback is not reported, since
 * its caller is already handling an error.
 *
 * Run on every connect, which gives the adapter a new drizzle and keeps its
 * `commitTransaction`. Delete it once the installed adapter rejects the commit
 * itself; `evals/failed-commit-integration.test.ts` has the control.
 *
 * @param adapter - The adapter that has connected.
 */
export function reportFailedCommits(adapter: PostgresAdapter): void {
  const { drizzle } = adapter
  if (!recording.has(drizzle)) {
    recording.add(drizzle)
    const transaction = drizzle.transaction.bind(drizzle)
    drizzle.transaction = (async (run, config) => {
      let session: object | undefined
      try {
        return await transaction(async (tx) => {
          session = tx
          return run(tx)
        }, config)
      } catch (error) {
        if (session) failures.set(session, error)
        throw error
      }
    }) as Transaction
  }

  if (reporting.has(adapter)) return
  reporting.add(adapter)
  const commit = adapter.commitTransaction.bind(adapter)
  adapter.commitTransaction = async (incoming) => {
    const id = await incoming
    const session = id == null ? undefined : adapter.sessions[id]?.db
    await commit(id as never)
    if (!session || !failures.has(session)) return
    adapter.payload.logger.error({
      err: failures.get(session),
      msg: '[db] a transaction failed to commit',
    })
    throw new APIError(FAILED_COMMIT_ERROR, 503, undefined, true)
  }
}
