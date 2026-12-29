/* eslint-disable @typescript-eslint/no-explicit-any */
import type pg from 'pg'
import type { PGlite } from '@electric-sql/pglite'
import { sql, type SQLWrapper } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { DatabaseUnavailableError } from './connectionLoss.js'
import { assertNoTransactionControl } from './guard.js'

//
// How the data layer borrows a connection. Everything that holds one longer than a single statement
// of the query builder goes through `lend`, for two reasons:
//
//   - a connection the server cuts while it is lent out emits `error` on the client, and an `error`
//     nobody listens to ends the process: the pool listens to the idle ones only;
//   - SQL written by hand may leave a setting on the session that no check of its text can see, set
//     inside a function for one: the `search_path` the control plane is read through, a role, a
//     time limit. The connection goes back with every setting as it started with it, and without
//     the locks, the temporary tables and the subscriptions of who held it. That is safe because
//     this layer sets a value for the life of a connection in one way only, the parameters it
//     starts with, which are what `reset all` goes back to.
//
// A statement of the query builder does not come through here and is followed by no reset. The
// statements it writes set nothing; one that calls a function of the application does what the
// function does. A function that moves the `search_path` therefore has to declare its own
// `SET search_path` clause and to move it with the local form, `set_config(..., true)`: the server
// then puts the setting back when the function ends. The plain form outlives the clause.
//

/** One connection lent to one piece of work. */
export interface Loan {
  readonly client: pg.PoolClient
  /** Set by whoever runs SQL the query builder did not write. */
  handWritten: boolean
  /** Set by whoever finds the connection unfit for another borrower. */
  broken?: Error
}

/** Every setting back to what the connection started with. `reset all` leaves the user and the role as they are. */
const SETTINGS = ['reset session authorization', 'reset role', 'reset all'] as const
export const RESET_SETTINGS = SETTINGS.join('; ')
/**
 * What a connection of a pool goes through before its next borrower, in one round trip: everything
 * `discard all` does that this layer does not count on. The prepared statements stay, because the
 * driver remembers which it prepared; the sequences too, which only tell the last value drawn.
 */
export const RESET = [...SETTINGS, 'close all', 'select pg_advisory_unlock_all()', 'unlisten *', 'discard temp'].join('; ')
/** Past it the connection is destroyed: one that does not answer this has nothing to give to the next borrower. */
const RESET_MS = 5000

async function resetInTime(client: pg.PoolClient): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The connection did not answer its reset in ${RESET_MS} ms`)), RESET_MS)
  })
  try {
    await Promise.race([client.query(RESET), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Lends a connection of `pool` to `work` and takes it back, whatever happens. A connection that is
 * cut fails the work at once and leaves the pool, and so does one that cannot be reset. After work
 * that succeeded the caller does not wait for the reset.
 */
export async function lend<T>(pool: pg.Pool, work: (loan: Loan) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  const loan: Loan = { client, handWritten: false }
  let cut!: (error: Error) => void
  const lost = new Promise<never>((_, reject) => (cut = reject))
  const onError = (error: Error) => {
    loan.broken ??= error
    cut(new DatabaseUnavailableError(error))
  }
  client.on('error', onError)

  const giveBack = () => {
    client.release(loan.broken)
    client.off('error', onError)
  }
  const reset = async () => {
    if (!loan.broken) {
      try {
        await resetInTime(client)
      } catch (error) {
        loan.broken ??= error as Error
      }
    }
    giveBack()
  }

  try {
    const result = await Promise.race([work(loan), lost])
    if (loan.handWritten) void reset()
    else giveBack()
    return result
  } catch (error) {
    // A transaction that could not be rolled back refuses the reset: the connection leaves the pool.
    await reset()
    throw error
  }
}

/** The `execute` of a transaction as Drizzle made it, for the statements this layer writes itself. */
const ownExecute = new WeakMap<object, (query: SQLWrapper) => Promise<unknown>>()

/** Runs a statement of this layer in a transaction, without counting it as SQL written by hand. */
export async function executeOwn(tx: { execute(query: SQLWrapper): unknown }, query: SQLWrapper): Promise<void> {
  const execute = ownExecute.get(tx)
  await (execute ? execute(query) : tx.execute(query))
}

const dialect = new PgDialect()

/** Refuses a statement given to `execute` that opens or ends a transaction: `transaction()` does both. */
export function assertNotControl(query: SQLWrapper | string): void {
  assertNoTransactionControl(typeof query === 'string' ? query : dialect.sqlToQuery(query.getSQL()).sql)
}

/**
 * The transaction as its callback sees it, which reports the SQL written by hand, savepoints
 * included. An object over the original, never a change to it: Drizzle sends its own `commit`
 * through the `execute` of the original.
 */
function noting(tx: any, onHandWritten: () => void): any {
  const noted = Object.create(tx)
  noted.execute = async (query: SQLWrapper | string) => {
    assertNotControl(query)
    onHandWritten()
    return await tx.execute(query)
  }
  noted.transaction = (run: (inner: any) => Promise<unknown>, ...rest: unknown[]) =>
    tx.transaction((inner: any) => run(noting(inner, onHandWritten)), ...rest)
  ownExecute.set(noted, (query) => tx.execute(query))
  return noted
}

/** Drizzle on a pool, with its two ways of holding a connection or running raw SQL going through `lend`. */
export function drizzleOnPool(pool: pg.Pool): NodePgDatabase {
  const db = drizzle(pool) as any
  db.execute = async (query: SQLWrapper | string) => {
    assertNotControl(query)
    return await lend(pool, async (loan) => {
      loan.handWritten = true
      return await (drizzle(loan.client) as any).execute(query)
    })
  }
  db.transaction = (run: (tx: any) => Promise<unknown>, ...rest: unknown[]) =>
    lend(pool, async (loan) => {
      const note = () => {
        loan.handWritten = true
      }
      return await (drizzle(loan.client) as any).transaction((tx: any) => run(noting(tx, note)), ...rest)
    })
  return db
}

/**
 * The same rule on the one session PGlite has, for the settings only: there is no next borrower, and
 * a temporary table or a subscription belongs to the process. A transaction resets the settings
 * before it commits, so nothing runs in between; a statement on its own is followed by the reset.
 */
export function drizzleOnPglite<D extends { $client: PGlite }>(database: D): D {
  const db = database as any
  const execute = db.execute.bind(db)
  const transaction = db.transaction.bind(db)
  db.execute = async (query: SQLWrapper | string) => {
    assertNotControl(query)
    const answer = await execute(query)
    await db.$client.exec(RESET_SETTINGS)
    return answer
  }
  db.transaction = (run: (tx: any) => Promise<unknown>, ...rest: unknown[]) =>
    transaction(async (tx: any) => {
      let handWritten = false
      const result = await run(noting(tx, () => (handWritten = true)))
      // Refused only by a transaction already failed, which ends in a rollback and undoes the settings.
      if (handWritten) for (const one of SETTINGS) await tx.execute(sql.raw(one)).catch(() => undefined)
      return result
    }, ...rest)
  return database
}
