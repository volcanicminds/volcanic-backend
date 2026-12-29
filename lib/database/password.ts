import { randomBytes } from 'crypto'
import bcrypt from 'bcrypt'
import { and, eq, type Table } from 'drizzle-orm'
import { envInt } from './env.js'
import { column, type UntypedDb } from './managers/runtime.js'

//
// The passwords of both planes: one work factor, one comparison.
//
// The work factor comes from the environment with a FLOOR.
//
// A hard-coded factor fits the one machine it was measured on: a deployment on slower
// hardware pays whatever that costs and a deployment on faster hardware under-spends, and
// neither can say so. The cost is measured on the machine that will run it, which is only
// worth doing if the answer can be applied.
//
// The floor is the point: a tunable work factor is also a way to weaken every password in the
// database with one environment variable, and nothing downstream would report it. Twelve is
// the minimum whatever anyone writes; the ceiling keeps a typo from making every login a
// thirty-second wait, which is a denial of service typed by an operator.
//
export const BCRYPT_COST = envInt('BCRYPT_COST', 12, { min: 12, max: 20 })

export const hashPassword = (password: string): Promise<string> => bcrypt.hash(password, BCRYPT_COST)

let nobody: Promise<string> | undefined

/** The hash of a password nobody knows, at the configured cost, computed once per process. */
const hashOfNobody = (): Promise<string> => (nobody ??= hashPassword(randomBytes(32).toString('base64url')))

/**
 * `found`, if `password` is its own; null otherwise, and for an address that is nobody.
 *
 * There is always one comparison, at the same cost, so the time of the answer does not say whether
 * the address is registered. The hash compared for nobody is awaited for every address, or the
 * first login of the process would say it.
 *
 * A login that succeeds is the only moment the password is known, so a hash made at another cost
 * is made again there. The write is conditional on the hash just read: a password changed in the
 * meantime stays the one that was chosen. The row comes back with the hash that is stored, which is
 * what a write that must find the same password names.
 */
export async function ownerOf<T extends { id?: unknown; password?: string | null }>(
  db: UntypedDb,
  accounts: Table,
  found: T | null,
  password: unknown
): Promise<T | null> {
  const clear = String(password ?? '')
  const fallback = await hashOfNobody()
  const matches = await bcrypt.compare(clear, found?.password || fallback)
  if (!found?.password || !matches) return null

  if (bcrypt.getRounds(found.password) === BCRYPT_COST) return found
  const [renewed] = await db
    .update(accounts)
    .set({ password: await hashPassword(clear) })
    .where(and(eq(column(accounts, 'id'), found.id as never), eq(column(accounts, 'password'), found.password as never)))
    .returning({ password: column(accounts, 'password') })
  return renewed ? { ...found, password: renewed.password } : found
}
