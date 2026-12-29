import { and, arrayContains, eq, sql, type SQL } from 'drizzle-orm'
import type { DataHandle } from '../../../types/global.js'
import { executeOwn } from '../adapters/postgres/lend.js'
import { column, inTransaction, table } from './runtime.js'

// Read by the controllers, which cannot import this file: the core never pulls a runtime value out
// of the data layer. Same literal as `LAST_ROLE_HOLDER` in lib/config/constants.ts.
const LAST_HOLDER_CODE = 'LAST_ROLE_HOLDER'

/**
 * Runs `change` on the account `id`, and refuses it when it leaves its container with nobody who
 * holds `role` and can sign in.
 *
 * Counting before the change is not enough: two requests that each remove one of the last two
 * holders would both count two. So the changes of a container queue on one advisory lock, held
 * until the transaction ends, and the count comes after the change, inside it. A refusal throws,
 * and the throw undoes the change.
 *
 * An account that did not count before the change is not counted after it either: it takes nothing
 * away, and refusing it would stop an unrelated edit on a container that already has nobody.
 *
 * `canSignIn` names the columns, with their values, a row must have to be let in.
 */
export async function keepingLastHolder<T>(
  ctx: unknown,
  what: string,
  account: { table: string; canSignIn: Record<string, boolean> },
  id: string,
  role: string,
  change: (tx: DataHandle) => Promise<T>
): Promise<T> {
  return await inTransaction(ctx, what, async (tx) => {
    const accounts = table(tx, account.table)
    const holders = and(
      arrayContains(column(accounts, 'roles'), [role]),
      sql`${column(accounts, 'deletedAt')} is null`,
      ...Object.entries(account.canSignIn).map(([name, value]) => eq(column(accounts, name), value))
    )
    const any = async (where: SQL | undefined): Promise<boolean> =>
      (await tx.db.select({ id: column(accounts, 'id') }).from(accounts).where(where).limit(1)).length > 0

    // Advisory locks are per database and containers share one: the key carries the container.
    const key = `volcanic:last-holder:${tx.tenantId ?? tx.kind}:${role}`
    await executeOwn(tx.db, sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)

    const counted = await any(and(eq(column(accounts, 'id'), id), holders))
    const result = await change(tx as unknown as DataHandle)
    if (counted && !(await any(holders))) {
      throw Object.assign(new Error(`Nobody else holds ${role} and can sign in`), { code: LAST_HOLDER_CODE })
    }
    return result
  })
}
