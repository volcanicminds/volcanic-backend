import { randomBytes } from 'crypto'
import bcrypt from 'bcrypt'
import { eq, ne, and, isNull, sql, type SQL } from 'drizzle-orm'
import type { UserManagement, DataHandle, VQuery } from '../../../types/global.js'
import { executeFind, executeCount } from '../query/index.js'
import { encrypt, decrypt } from '../crypto.js'
import { runtime, table, column, inTransaction, type UntypedDb } from './runtime.js'
import { firstBy } from '../prepared.js'
import { envInt } from '../env.js'
import { hasEmail, normalizeEmail } from '../email.js'
import { keepingLastHolder } from './lastHolder.js'
import { whereStepUnspent } from './mfaStep.js'

//
// The user manager, over Drizzle.
//
// Three properties are security and not detail: bcrypt at cost 12, a comparison that costs the
// same whether or not the email exists, and a reset token that carries its own expiry.
//
//
// The work factor, from the environment with a FLOOR.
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
const BCRYPT_COST = envInt('BCRYPT_COST', 12, { min: 12, max: 20 })

// A real bcrypt hash at the same cost, compared against when the user does not exist, so the
// response takes the same time either way. Without it, timing answers the question "is this
// address registered?" that the uniform messages of docs/API_V5.md §2.1 refuse to answer.
const DUMMY_PASSWORD_HASH = '$2b$12$4sLKI6Ag4n6KjUBPqA4oJuAthEdYgbwUj7oIR8yj7IekjUCzUFRD2'

// Same literal as `EMAIL_ALREADY_REGISTERED` in lib/config/constants.ts, which is where it is
// documented. It cannot be imported from there: the boundary checked in CI forbids the data
// layer from pulling a runtime value out of the core.
const EMAIL_TAKEN_CODE = 'EMAIL_ALREADY_REGISTERED'

/** The error of a write that would give one address to two accounts, on either plane. */
export const emailTaken = () => Object.assign(new Error('Email already registered'), { code: EMAIL_TAKEN_CODE })

// Postgres names a unique violation with the code 23505, and in the message. Drizzle wraps what
// the driver throws in its own "Failed query" error, so the answer is searched down the cause
// chain, a few links deep. The test is deliberately loose because it is not what decides: the
// lookup that follows it is.
export function isUniqueViolation(err: unknown): boolean {
  let link = err as { code?: unknown; message?: unknown; cause?: unknown } | undefined
  for (let depth = 0; link && depth < 5; depth++, link = link.cause as typeof link) {
    const code = String(link.code ?? '')
    const message = String(link.message ?? '').toLowerCase()
    if (code === '23505' || message.includes('unique')) return true
  }
  return false
}

/**
 * A write that changes an address, with the collision reported as the code the callers know.
 *
 * It has a transaction of its own because it may run inside another: nested, that is a savepoint,
 * so the violation undoes the write alone and `holder` can still ask the table who has the address.
 */
export async function writingEmail<T>(
  ctx: unknown,
  what: string,
  write: (db: UntypedDb) => Promise<T>,
  holder: () => Promise<unknown>
): Promise<T> {
  try {
    return await inTransaction(ctx, what, async (tx) => await write(tx.db))
  } catch (err) {
    if (isUniqueViolation(err) && (await holder())) throw emailTaken()
    throw err
  }
}

// The shape every reader of `attributes` relies on: names to lists of non-empty strings, a
// single value being a list of one. The route schema checks it with its limits; this is for the
// callers that write without passing through a route.
function attributesOf(value: unknown): Record<string, string[]> {
  if (value == null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('User attributes must be an object of lists')
  for (const [name, values] of Object.entries(value)) {
    if (!Array.isArray(values) || !values.every((v) => typeof v === 'string' && v.length > 0)) {
      throw new Error(`User attribute ${name} must be a list of non-empty strings`)
    }
  }
  return value as Record<string, string[]>
}

const NAME = 'userManager'

export function createUserManager(): UserManagement {
  const users = (ctx: unknown, what: string) => {
    const handle = runtime(ctx, `${NAME}.${what}`)
    return { handle, user: table(handle, 'user') }
  }

  const one = async (ctx: unknown, what: string, where: SQL | undefined) => {
    const { handle, user } = users(ctx, what)
    const rows = await handle.db.select().from(user).where(where).limit(1)
    return rows[0] ?? null
  }

  // async, deliberately: a method that returns a promise must REJECT rather than throw
  // synchronously, or a caller using .catch() never sees the failure.
  const byColumn = async (ctx: unknown, what: string, field: string, value: unknown) => {
    const { user } = users(ctx, what)
    return await one(ctx, what, eq(column(user, field), value as never))
  }

  return {
    isImplemented: () => true,

    // Asked at every request and at every renewal (through `mayLogIn`), so a removed user stops at
    // once: `deleteUser` only stamps `deletedAt`, and nothing else ends the sessions already open.
    isValidUser(data: { email?: unknown; password?: unknown; deletedAt?: unknown } | null | undefined) {
      return !!data?.email && !!data?.password && !data.deletedAt
    },

    /**
     * Whether the password has aged past `PASSWORD_EXPIRATION_DAYS`. The login route calls it.
     *
     * Synchronous, unlike everything else here, because it reads a field it was handed: it
     * asks no database anything, and making it async would suggest otherwise.
     */
    isPasswordToBeChanged(user: { passwordChangedAt?: Date | string | number | null } | null | undefined): boolean {
      const declared = process.env.PASSWORD_EXPIRATION_DAYS
      if (declared == null) return false

      const days = Number(declared)
      // A misconfigured expiry must not read as "never expires": that is the answer that
      // silently turns the policy off.
      if (!Number.isFinite(days) || days <= 0) {
        throw new Error('PASSWORD_EXPIRATION_DAYS must be a positive number of days')
      }

      const changedAt = user?.passwordChangedAt
      // No timestamp means the password predates the column: treat it as due rather than as
      // fresh, so an upgrade does not grant an indefinite extension to every old password.
      if (!changedAt) return true

      const elapsedDays = (Date.now() - new Date(changedAt).getTime()) / (1000 * 3600 * 24)
      return elapsedDays >= days
    },

    /**
     * Insert, and let the unique index on the address decide.
     *
     * There is no lookup first, and that is the point: registration must not answer faster
     * for an address that is taken than for one that is free, and a pre-check
     * returns before the hash below has cost anything. Here both paths hash and both paths
     * reach the database, so the two are the same length. A collision comes back as an error
     * carrying `EMAIL_ALREADY_REGISTERED`, which the caller turns into the same 200 a real
     * registration gets.
     *
     * With `created`, the insert and `created` share one transaction. The lookup after a
     * collision runs once the transaction is over: on Postgres an aborted transaction answers
     * nothing more, and on PGlite a call on the outer handle would wait for the transaction.
     */
    async createUser(ctx: DataHandle, data: Record<string, unknown>, created?: (tx: DataHandle, user: unknown) => Promise<void>) {
      const { user } = users(ctx, 'createUser')
      const email = normalizeEmail(data.email)
      if (!email) throw new Error('A user needs an email')
      // Without a password the account gets one nobody knows: its holder sets the first through
      // the reset, and no value a caller could guess is ever stored.
      const secret = data.password ? String(data.password) : randomBytes(32).toString('base64url')
      const password = await bcrypt.hash(secret, BCRYPT_COST)

      const insert = async (on: unknown) => {
        const rows = await runtime(on, 'userManager.createUser')
          .db.insert(user)
          .values({
            email,
            username: data.username ?? null,
            password,
            confirmed: data.confirmed ?? false,
            confirmedAt: data.confirmed ? new Date() : null,
            // An account that starts unconfirmed gets the secret that confirms it, or
            // `/auth/confirm-email` has nothing to match and only an administrator could confirm it.
            confirmationToken: data.confirmed ? null : crypto.randomUUID().replace(/-/g, ''),
            // Only a self-created account under `approval` waits; every other path passes nothing.
            approved: data.approved ?? true,
            roles: data.roles ?? [],
            attributes: attributesOf(data.attributes),
            isFounder: data.isFounder ?? false,
            passwordChangedAt: new Date()
          })
          .returning()
        return rows[0]
      }

      try {
        if (!created) return await insert(ctx)
        return await inTransaction(ctx, `${NAME}.createUser`, async (tx) => {
          const row = await insert(tx)
          await created(tx as unknown as DataHandle, row)
          return row
        })
      } catch (err) {
        // Which constraint fired is answered by asking the table rather than by parsing the
        // error: if a row now holds that address, the address is why the insert failed.
        // Anything else is rethrown as it is, because a caller that reads a taken address into
        // a broken migration is worse off than one that sees the real error.
        if (isUniqueViolation(err) && (await one(ctx, 'createUser', hasEmail(column(user, 'email'), email)))) {
          throw emailTaken()
        }
        throw err
      }
    },

    async updateUserById(ctx: DataHandle, id: string, data: Record<string, unknown>) {
      const { handle, user } = users(ctx, 'updateUserById')
      const values: Record<string, unknown> = { ...data, updatedAt: new Date() }
      // A password never travels through a generic update: it would land unhashed.
      delete values.password
      delete values.id
      if ('attributes' in values) values.attributes = attributesOf(values.attributes)

      const write = async (db: UntypedDb) => {
        const rows = await db
          .update(user)
          .set({ ...values, version: sql`${column(user, 'version')} + 1` })
          .where(eq(column(user, 'id'), id as never))
          .returning()
        return rows[0] ?? null
      }
      if (!('email' in values)) return await write(handle.db)

      const email = normalizeEmail(values.email)
      if (!email) throw new Error('A user needs an email')
      values.email = email
      return await writingEmail(
        ctx,
        `${NAME}.updateUserById`,
        write,
        async () => await one(ctx, 'updateUserById', and(hasEmail(column(user, 'email'), email), ne(column(user, 'id'), id as never)))
      )
    },

    async deleteUser(ctx: DataHandle, id: string) {
      const { handle, user } = users(ctx, 'deleteUser')
      const rows = await handle.db
        .update(user)
        .set({ deletedAt: new Date() })
        .where(eq(column(user, 'id'), id as never))
        .returning()
      return rows.length > 0
    },

    async resetExternalId(ctx: DataHandle, id: string) {
      const { handle, user } = users(ctx, 'resetExternalId')
      const externalId = crypto.randomUUID()
      await handle.db.update(user).set({ externalId }).where(eq(column(user, 'id'), id as never))
      return externalId
    },

    retrieveUserById: (ctx, id) => byColumn(ctx, 'retrieveUserById', 'id', id),
    // Every authenticated request on a tenant reads this row: prepared.
    retrieveUserByExternalId: async (ctx, externalId) => {
      const { handle, user } = users(ctx, 'retrieveUserByExternalId')
      return await firstBy(handle.db, user, 'externalId', externalId)
    },
    retrieveUserByUsername: (ctx, username) => byColumn(ctx, 'retrieveUserByUsername', 'username', username),
    retrieveUserByResetPasswordToken: (ctx, token) =>
      byColumn(ctx, 'retrieveUserByResetPasswordToken', 'resetPasswordToken', token),
    retrieveUserByConfirmationToken: (ctx, token) =>
      byColumn(ctx, 'retrieveUserByConfirmationToken', 'confirmationToken', token),

    retrieveUserByEmail: async (ctx, email) => {
      const { user } = users(ctx, 'retrieveUserByEmail')
      return await one(ctx, 'retrieveUserByEmail', hasEmail(column(user, 'email'), email))
    },

    async retrieveUserByPassword(ctx: DataHandle, email: string, password: string) {
      const { user } = users(ctx, 'retrieveUserByPassword')
      const found = await one(
        ctx,
        'retrieveUserByPassword',
        and(hasEmail(column(user, 'email'), email), isNull(column(user, 'deletedAt')))
      )
      // Always compare, even with no user: the cost of the answer must not reveal the answer.
      const matches = await bcrypt.compare(String(password ?? ''), found?.password || DUMMY_PASSWORD_HASH)
      return found && matches ? found : null
    },

    async changePassword(ctx: DataHandle, email: string, password: string, oldPassword: string) {
      const { handle, user } = users(ctx, 'changePassword')
      const found = await this.retrieveUserByPassword(ctx, email, oldPassword)
      if (!found) return false

      await handle.db
        .update(user)
        .set({ password: await bcrypt.hash(String(password), BCRYPT_COST), passwordChangedAt: new Date(), updatedAt: new Date() })
        .where(eq(column(user, 'id'), found.id as never))
      return true
    },

    async forgotPassword(ctx: DataHandle, email: string, ttlSeconds = 3600) {
      const { handle, user } = users(ctx, 'forgotPassword')
      const found = await this.retrieveUserByEmail(ctx, email)
      if (!found || found.blocked) return null

      // The token carries its own expiry, so a stolen one is useless after it: `<epoch>.<secret>`.
      const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds
      const token = `${expiresAt}.${crypto.randomUUID().replace(/-/g, '')}`

      await handle.db
        .update(user)
        .set({ resetPasswordToken: token, resetPasswordTokenAt: new Date(), updatedAt: new Date() })
        .where(eq(column(user, 'id'), found.id as never))
      return token
    },

    async resetPassword(ctx: DataHandle, user: { id: unknown }, password: string) {
      const { handle, user: t } = users(ctx, 'resetPassword')
      await handle.db
        .update(t)
        .set({
          password: await bcrypt.hash(String(password), BCRYPT_COST),
          passwordChangedAt: new Date(),
          resetPasswordToken: null,
          resetPasswordTokenAt: null,
          updatedAt: new Date()
        })
        .where(eq(column(t, 'id'), user.id as never))
      return true
    },

    async userConfirmation(ctx: DataHandle, user: { id: unknown }) {
      const { handle, user: t } = users(ctx, 'userConfirmation')
      await handle.db
        .update(t)
        .set({ confirmed: true, confirmedAt: new Date(), confirmationToken: null, updatedAt: new Date() })
        .where(eq(column(t, 'id'), user.id as never))
      return true
    },

    async blockUserById(ctx: DataHandle, id: string, reason: string) {
      const { handle, user } = users(ctx, 'blockUserById')
      await handle.db
        .update(user)
        .set({ blocked: true, blockedReason: reason, blockedAt: new Date(), updatedAt: new Date() })
        .where(eq(column(user, 'id'), id as never))
      return true
    },

    async unblockUserById(ctx: DataHandle, id: string) {
      const { handle, user } = users(ctx, 'unblockUserById')
      await handle.db
        .update(user)
        .set({ blocked: false, blockedReason: null, blockedAt: null, updatedAt: new Date() })
        .where(eq(column(user, 'id'), id as never))
      return true
    },

    /** Ends an account's wait for approval. False when no row waited: approving twice is not an approval. */
    async approveUserById(ctx: DataHandle, id: string) {
      const { handle, user } = users(ctx, 'approveUserById')
      const rows = await handle.db
        .update(user)
        .set({ approved: true, approvedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(column(user, 'id'), id as never), eq(column(user, 'approved'), false as never)))
        .returning({ id: column(user, 'id') })
      return rows.length > 0
    },

    // Who can sign in is what `tenantRefusal` (lib/auth/subjects.ts) lets through.
    keepingLastHolder: async (ctx, id, role, change) =>
      await keepingLastHolder(
        ctx,
        `${NAME}.keepingLastHolder`,
        { table: 'user', canSignIn: { blocked: false, confirmed: true, approved: true } },
        id,
        role,
        change
      ),

    async countQuery(ctx: DataHandle, data: VQuery) {
      const { handle, user } = users(ctx, 'countQuery')
      return await executeCount(handle, user, data as never)
    },

    async findQuery(ctx: DataHandle, data: VQuery) {
      const { handle, user } = users(ctx, 'findQuery')
      return (await executeFind(handle, user, data as never)) as never
    },

    // --- MFA ---------------------------------------------------------------------
    async saveMfaSecret(ctx: DataHandle, userId: string, secret: string) {
      const { handle, user } = users(ctx, 'saveMfaSecret')
      await handle.db
        .update(user)
        .set({ mfaSecret: await encrypt(secret), mfaType: 'totp', updatedAt: new Date() })
        .where(eq(column(user, 'id'), userId as never))
      return true
    },

    async retrieveMfaSecret(ctx: DataHandle, userId: string) {
      const found = await byColumn(ctx, 'retrieveMfaSecret', 'id', userId)
      return found?.mfaSecret ? await decrypt(found.mfaSecret) : null
    },

    async enableMfa(ctx: DataHandle, userId: string) {
      const { handle, user } = users(ctx, 'enableMfa')
      await handle.db.update(user).set({ mfaEnabled: true, updatedAt: new Date() }).where(eq(column(user, 'id'), userId as never))
      return true
    },

    async disableMfa(ctx: DataHandle, userId: string) {
      const { handle, user } = users(ctx, 'disableMfa')
      await handle.db
        .update(user)
        .set({ mfaEnabled: false, mfaSecret: null, mfaLastUsedCounter: null, updatedAt: new Date() })
        .where(eq(column(user, 'id'), userId as never))
      return true
    },

    /** The replay guard: a TOTP step is accepted once, and never again. */
    async recordMfaCounter(ctx: DataHandle, userId: string, counter: number) {
      const { handle, user } = users(ctx, 'recordMfaCounter')
      const rows = await handle.db
        .update(user)
        .set({ mfaLastUsedCounter: counter, updatedAt: new Date() })
        .where(whereStepUnspent(user, userId, counter))
        .returning({ id: column(user, 'id') })
      return rows.length > 0
    },

    /** By id, never by email: taking an address here was an invitation to enumerate. */
    async forceDisableMfa(ctx: DataHandle, userId: string) {
      return await this.disableMfa(ctx, userId)
    }
  }
}
