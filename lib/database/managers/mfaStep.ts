import { and, eq, isNull, lt, or, type SQL, type Table } from 'drizzle-orm'
import { column } from './runtime.js'

/**
 * The account `id`, only while it has not spent the TOTP step `counter`: its stored step is null or
 * lower. It is the condition of the UPDATE that spends the step, on both planes, so of two calls
 * with one code the database lets one write; a read before the write would let both through.
 */
export const whereStepUnspent = (user: Table, id: string, counter: number): SQL | undefined => {
  const spent = column(user, 'mfaLastUsedCounter')
  return and(eq(column(user, 'id'), id as never), or(isNull(spent), lt(spent, counter as never)))
}
