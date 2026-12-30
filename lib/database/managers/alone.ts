import { sql } from 'drizzle-orm'
import { executeOwn } from '../adapters/postgres/lend.js'
import type { RuntimeHandle, TransactionalHandle, UntypedDb } from './runtime.js'

//
// Changes that follow each other instead of racing.
//
// Under READ COMMITTED two transactions each see the other's change as not yet made, so a count
// or a slot that both check lets both pass. And two statements over many rows meet them in
// different orders, wait for each other, and the server ends one of the two (SQLSTATE 40P01). A
// queue of its own name closes both, for whatever goes through it.
//
// Whoever also locks a row other queued changes need takes that row first, before the queue.
//

/** Waits for its turn in the queue `key`, and holds it until the outermost transaction of `tx` ends. */
export async function takeTurn(tx: UntypedDb, key: string): Promise<void> {
  // Advisory locks are per database and containers share one: a key says which container it is about,
  // or carries an identifier no two containers share.
  await executeOwn(tx, sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
}

/** Runs `work` in a transaction, alone among the changes queued under `key`. */
export async function aloneOn<T>(handle: RuntimeHandle, key: string, work: (db: UntypedDb) => Promise<T>): Promise<T> {
  return await (handle as TransactionalHandle).transaction(async (tx) => {
    await takeTurn(tx, key)
    return await work(tx)
  })
}
