import type { PostgresAdapter } from '@payloadcms/db-postgres'
import type { DatabaseAdapterObj, Payload } from 'payload'

/**
 * Runs `install` each time the adapter has connected.
 *
 * @remarks Not the config's `onInit`: after a first connection that failed,
 * Payload retries without calling it, for the life of the process
 * `[source: payload 3.93.0 index.js, getPayload's disableOnInit]`, and
 * `payload migrate` never calls it. A reconnect runs `install` again, so it
 * has to be idempotent.
 */
export const afterConnect = (
  adapter: DatabaseAdapterObj<PostgresAdapter>,
  install: (payload: Payload) => void,
): DatabaseAdapterObj<PostgresAdapter> => ({
  ...adapter,
  init: ({ payload }) => {
    const db = adapter.init({ payload })
    const connect = db.connect?.bind(db)
    if (!connect) return db
    db.connect = async (options) => {
      await connect(options)
      install(payload)
    }
    return db
  },
})
