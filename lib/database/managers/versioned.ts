import { and, eq, sql, type Table } from 'drizzle-orm'
import { column, type UntypedDb } from './runtime.js'

// Read by the controllers, which cannot import this file: the core never pulls a runtime value out
// of the data layer. Same literal as `VERSION_CONFLICT` in lib/config/constants.ts.
const VERSION_CONFLICT_CODE = 'VERSION_CONFLICT'

/**
 * The generic update of a row that carries a `version`, one for accounts, operators and tokens.
 *
 * A `version` among the `values` is a condition and never a value: the row changes only while it
 * still has it, and somebody else's change in between throws `VERSION_CONFLICT`. Without one the
 * update is unconditional. The count moves at every write. Null when no row has this `id`.
 */
export async function updateVersioned(db: UntypedDb, target: Table, id: string, values: Record<string, unknown>) {
  const { version: expected, ...set } = values
  // Compared as it came, a wrong type would be a driver error, or a condition nobody asked for.
  if (expected !== undefined && !Number.isSafeInteger(expected)) throw new Error('The version of a row is an integer')
  const mine = eq(column(target, 'id'), id as never)
  const rows = await db
    .update(target)
    .set({ ...set, version: sql`${column(target, 'version')} + 1` })
    .where(expected === undefined ? mine : and(mine, eq(column(target, 'version'), expected as never)))
    .returning()
  if (rows[0]) return rows[0]
  if (expected !== undefined) {
    const held = await db.select({ id: column(target, 'id') }).from(target).where(mine).limit(1)
    if (held.length > 0) throw Object.assign(new Error('The row changed since it was read'), { code: VERSION_CONFLICT_CODE })
  }
  return null
}
