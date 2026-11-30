import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { APIError, type Payload, type PayloadRequest } from 'payload'

const USERS = 'users'

/** The refusal text, exported so tests pin the exact wording. */
export const ACCOUNT_CHANGED_ERROR =
  'This account was changed or removed while the request was running. Try again.'

/** What decides who can sign in to an account, and what it may do. */
const DECIDING = ['email', 'hash', 'role', 'salt'] as const

type Account = Partial<Record<(typeof DECIDING)[number], unknown>>

const same = (a: Account, b: Account): boolean =>
  DECIDING.every((field) => (a[field] ?? null) === (b[field] ?? null))

/** The advisory lock class of account writes: the issue that introduced it. */
const ACCOUNT_WRITES = 489

const CONTEXT_KEY = 'accountsAsRead'

/**
 * Remember an account as a request read it, for the write that follows.
 *
 * @remarks For the writes that mean to change what `guardAccounts` compares.
 * Every other whole-row write is what it read, so it needs no reminder.
 *
 * @param req - The request that will write the account.
 * @param id - The account.
 * @param account - The stored row as the request read it.
 */
export const rememberAccount = (
  req: PayloadRequest,
  id: number | string,
  account: Account,
): void => {
  const known = (req.context[CONTEXT_KEY] ??= new Map()) as Map<string, Account>
  known.set(String(id), account)
}

const guarded = new WeakSet<Payload['db']>()

/** What each transaction found when it first locked an account. */
const locked = new WeakMap<object, Map<number, Account>>()

/**
 * Refuse to write an account from a copy that is no longer the account (#489).
 *
 * @remarks Login, refresh, logout, a password reset and an update all read the
 * whole row and write the whole row back, and the adapter writes it with
 * `INSERT … ON CONFLICT DO UPDATE` (`payload/dist/auth/sessions.js`,
 * `@payloadcms/drizzle/dist/upsertRow/index.js`). So a request already running
 * when an owner deleted an account, emptied its role or changed its password
 * would undo it, and an account can keep such requests running by itself. Here
 * the row is locked and compared first with what the request had read.
 *
 * The writers queue for an advisory lock before they take the row's. A row lock
 * alone is not fair: a waiter that wakes to a newer row starts over, so an
 * account that keeps refreshing could hold off its own deletion. Queued, one
 * writer at a time competes with the delete.
 *
 * A later write of the same transaction may also carry the row as it was when
 * the transaction locked it: after a hash upgrade, Payload undoes a login that
 * failed with the copy it read first, and only its own change is in between.
 *
 * Those writes go through `payload.db`, which no access function or hook sees.
 *
 * @param payload - The initialised Payload instance.
 */
export const guardAccounts = (payload: Payload): void => {
  const { db } = payload
  if (guarded.has(db)) return
  guarded.add(db)

  const adapter = db as unknown as PostgresAdapter
  const updateOne = db.updateOne.bind(db)

  db.updateOne = async (args) => {
    const { data, id } = args
    // A write of a few columns, such as the login counter, cannot insert a row
    // and carries nothing to compare.
    if (args.collection !== USERS || !id || data.email === undefined) {
      return updateOne(args)
    }
    const known = args.req?.context?.[CONTEXT_KEY] as
      Map<string, Account> | undefined
    const asRead: Account = known?.get(String(id)) ?? data
    known?.delete(String(id))

    const callers = await args.req?.transactionID
    const transactionID = callers ?? (await db.beginTransaction())
    try {
      const session = transactionID
        ? adapter.sessions[transactionID]
        : undefined
      if (!transactionID || !session) {
        throw new Error('[users] writing an account needs a transaction')
      }
      const key = Number(id)
      await session.db.execute(
        sql`SELECT pg_advisory_xact_lock(${ACCOUNT_WRITES}::int, ${key}::int)`,
      )
      const { rows } = await session.db.execute(
        sql`SELECT email, hash, role, salt FROM users WHERE id = ${key} FOR UPDATE`,
      )
      const stored = rows[0] as Account | undefined
      const found = locked.get(session) ?? new Map<number, Account>()
      locked.set(session, found)
      const first = found.get(key)
      if (
        !stored ||
        !(same(asRead, stored) || (first && same(asRead, first)))
      ) {
        throw new APIError(ACCOUNT_CHANGED_ERROR, 409, undefined, true)
      }
      if (!first) found.set(key, stored)
      const account = await updateOne({
        ...args,
        req: { ...args.req, transactionID },
      })
      if (!callers) await db.commitTransaction(transactionID)
      return account
    } catch (error) {
      if (!callers && transactionID) await db.rollbackTransaction(transactionID)
      throw error
    }
  }
}
