import type { PostgresAdapter } from '@payloadcms/db-postgres'
import type { DatabaseAdapterObj, Payload } from 'payload'

/**
 * Runs `install` each time the adapter has connected.
 *
 * @remarks Not the config's `onInit`: `payload migrate` never calls it
 * `[source: payload 3.94.2 bin/migrate.js, disableOnInit]`. A retry of a first
 * connection that failed builds a new adapter and a new pool, so `install`
 * runs once per pool.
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
