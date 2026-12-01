import type { PostgresAdapter } from '@payloadcms/db-postgres'

/**
 * How long one caller may wait for a pooled connection, in milliseconds.
 *
 * @remarks node-postgres waits forever by default. The same limit covers a
 * caller queued behind a busy pool and the opening of a new connection
 * (TCP, TLS and login together), so it has to leave room for a cold start.
 * It does not limit how long a statement may run.
 */
export const DB_CONNECTION_TIMEOUT_MS = 10_000

type Pool = PostgresAdapter['pool']

const bounded = new WeakSet<Pool>()
const stopping = new WeakSet<Pool>()

/**
 * A statement on the dead connection gets the error and the next checkout gets
 * a new connection. A `commit` does not: the adapter reports it as done
 * `[source: @payloadcms/drizzle 3.94.2 transactions/beginTransaction.js]`, so
 * this line is the only sign of that write being lost.
 */
const logLostConnection = (error: Error) => {
  console.error('[db] lost a database connection:', error.message)
}

const rethrow = (error: Error) => {
  throw error
}

/**
 * Ends the process when a connection is lost, for a run that must not go on
 * without it.
 *
 * @remarks The adapter's first connection carries an `error` listener of its
 * own, and since 3.94.1 it is released to the pool, so a migration runs on it
 * `[source: @payloadcms/db-postgres 3.94.2 connect.js]`. A connection lost
 * while a migration commits was then handled by that listener, and the next
 * migration ran as if this one had been applied.
 */
export function stopOnLostConnection(pool: Pool): void {
  if (stopping.has(pool)) return
  stopping.add(pool)
  pool.on('acquire', (client) => {
    if (!client.listeners('error').includes(rethrow)) {
      client.on('error', rethrow)
    }
  })
}

/**
 * Gives a connection back to the pool when the statement that opens a
 * transaction on it fails.
 *
 * @remarks drizzle-orm checks a connection out, then sends `begin` before the
 * `try` whose `finally` releases it
 * `[source: drizzle-orm 0.45.2 node-postgres/session.js, transaction]`. A
 * failed `begin` therefore kept its pool slot for the life of the process,
 * and enough of them left a pool that could only time out. The connection is
 * released with the error, so node-postgres closes it instead of reusing it.
 * Delete this once the installed drizzle-orm sends `begin` inside its `try`;
 * `evals/pool-waits-integration.test.ts` fails if the guard is removed early.
 */
export function releaseOnFailedBegin(pool: Pool): void {
  if (bounded.has(pool)) return
  bounded.add(pool)
  // The pool has already dropped an idle connection it reports here, and with
  // no listener that report ends the process.
  pool.on('error', logLostConnection)

  const connect = pool.connect.bind(pool)
  const guarded = async () => {
    const client = await connect()
    // node-postgres listens for errors only while a connection is idle, so one
    // lost between two statements of a transaction was an uncaught exception.
    if (!client.listeners('error').includes(logLostConnection)) {
      client.on('error', logLostConnection)
    }
    const { query, release } = client
    // Back to one clean client before it is reused, whether or not it was
    // used: a wrapper left behind would release the next checkout twice.
    const disarm = () => {
      client.query = query
      client.release = release
    }
    client.release = (error) => {
      disarm()
      release(error)
    }
    // Only the first statement after a checkout can be drizzle's `begin`.
    client.query = ((...args: Parameters<typeof query>) => {
      client.query = query
      const result: unknown = query.apply(client, args)
      const [first] = args as unknown[]
      const text =
        typeof first === 'string' ? first : (first as { text?: string })?.text
      if (result instanceof Promise && /^begin\b/i.test(text ?? '')) {
        result.catch((error: Error) => {
          client.release(error)
          // That closed the connection. A caller with its own `finally` may
          // still release it, which must not hide the error of the `begin`.
          client.release = () => {}
        })
      }
      return result
    }) as typeof query
    return client
  }

  // The callback form is node-postgres's own (`pool.query`), which releases.
  pool.connect = ((callback?: Parameters<typeof connect>[0]) =>
    callback ? connect(callback) : guarded()) as Pool['connect']
}
