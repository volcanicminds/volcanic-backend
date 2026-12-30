import { randomBytes } from 'crypto'
import { eq, ne, and, isNull, sql, type SQL, type Table } from 'drizzle-orm'
import type { UserManagement, DataHandle, NewUser, UserRecord, VQuery } from '../../../types/global.js'
import { executeFind, executeCount } from '../query/index.js'
import { encrypt, decryptStored, encryptUntil, decryptUntil } from '../crypto.js'
import { runtime, table, column, inTransaction, type TransactionalHandle, type UntypedDb } from './runtime.js'
import { firstBy } from '../prepared.js'
import { hashPassword, ownerOf } from '../password.js'
import { hasEmail, normalizeEmail } from '../email.js'
import { uuidv7 } from '../uuid.js'
import { forgetAttempts } from './flowAttempts.js'
import { renewIdentifier } from './identifier.js'
import { keepingLastHolder } from './lastHolder.js'
import { whereStepUnspent } from './mfaStep.js'
import { hashSecret } from './session.js'
import { updateVersioned } from './versioned.js'

//
// The user manager, over Drizzle.
//
// Three properties are security and not detail: bcrypt at the configured cost, a comparison that
// costs the same whether or not the email exists (`../password.ts`, for both planes), and a reset
// token that carries its own expiry.
//

/** Seconds a confirmation token lasts when the caller names no other lifetime. */
const CONFIRMATION_TOKEN_TTL = 24 * 60 * 60

/**
 * A token to mail, `<epochSeconds>.<random>`: it carries its own deadline, so a stolen one is
 * useless after it. The row recognises it by `hashSecret` of the whole string, and the mint is the
 * only place that has it in clear.
 */
const mailedToken = (ttlSeconds: number): string =>
  `${Math.floor(Date.now() / 1000) + ttlSeconds}.${crypto.randomUUID().replace(/-/g, '')}`

/** The columns that keep what was mailed, a list each. */
type MailedField = 'resetPasswordTokens' | 'confirmationTokens'

/**
 * What the row keeps of a mailed token, `<epochSeconds>.<hashSecret(token)>`. The hash is what
 * recognises it; the deadline beside it, less the lifetime, tells when it was minted.
 */
const kept = (token: string): string => `${String(token).split('.')[0]}.${hashSecret(token)}`

const deadlineOf = (entry: string): number => Number(entry.split('.')[0])

/** Between two tokens anybody can ask for by knowing the address. */
const MAILED_TOKEN_SPACING_SECONDS = 60

/**
 * How many tokens of one kind an account has good at once. Every link lasts its whole life, so a
 * stranger who keeps asking cannot take away the one the owner is about to open; the ceiling is what
 * keeps their requests from filling the owner's mailbox.
 */
const MAILED_TOKENS_AT_ONCE = 5

/**
 * Whether the token behind `entry` is less than a minute old. The distance counts in both directions,
 * for two processes whose clocks differ, and so that a lifetime changed in the configuration does
 * not hold an account back.
 */
const justMinted = (entry: string, ttlSeconds: number): boolean =>
  Math.abs(Date.now() / 1000 - (deadlineOf(entry) - ttlSeconds)) < MAILED_TOKEN_SPACING_SECONDS

// Same literal as `EMAIL_ALREADY_REGISTERED` in lib/config/constants.ts, which is where it is
// documented. It cannot be imported from there: the boundary checked in CI forbids the data
// layer from pulling a runtime value out of the core.
const EMAIL_TAKEN_CODE = 'EMAIL_ALREADY_REGISTERED'
const USERNAME_TAKEN_CODE = 'USERNAME_ALREADY_REGISTERED'

/** The error of a write that would give one address to two accounts, on either plane. */
export const emailTaken = () => Object.assign(new Error('Email already registered'), { code: EMAIL_TAKEN_CODE })

const usernameTaken = () => Object.assign(new Error('Username already registered'), { code: USERNAME_TAKEN_CODE })
const isUsernameTaken = (err: unknown) => (err as { code?: unknown } | null)?.code === USERNAME_TAKEN_CODE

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
 * A write that gives an account a value only one may hold, with the collision reported as the error
 * `taken` returns.
 *
 * Which value collided is answered by asking the table and not by parsing the error, and a violation
 * `taken` knows nothing of is rethrown as it is: a caller that reads a taken address into a broken
 * migration is worse off than one that sees the real error.
 *
 * It has a transaction of its own because it may run inside another: nested, that is a savepoint,
 * so the violation undoes the write alone and `taken`, which runs after it, still gets an answer.
 */
export async function writingUnique<T>(
  ctx: unknown,
  what: string,
  write: (tx: TransactionalHandle) => Promise<T>,
  taken: () => Promise<Error | null>
): Promise<T> {
  try {
    return await inTransaction(ctx, what, write)
  } catch (err) {
    throw (isUniqueViolation(err) && (await taken())) || err
  }
}

/**
 * The secret of a factor whose first code was right, on either plane. It never replaces a factor
 * that is on, and with `from` it lands only while the account still has that identifier: whatever
 * ended the sessions of the account while the secret was being sealed wins.
 */
export async function writeMfaSecret(db: UntypedDb, accounts: Table, id: string, secret: string, from?: string | null): Promise<boolean> {
  const rows = await db
    .update(accounts)
    .set({ mfaSecret: await encrypt(secret), mfaType: 'totp', mfaEnrolment: null, updatedAt: new Date() })
    .where(
      and(
        eq(column(accounts, 'id'), id as never),
        eq(column(accounts, 'mfaEnabled'), false as never),
        from ? eq(column(accounts, 'externalId'), from as never) : undefined
      )
    )
    .returning({ id: column(accounts, 'id') })
  return rows.length > 0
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

  const holds = (user: Table, field: MailedField, token: string): SQL => sql`${column(user, field)} @> array[${kept(token)}]::text[]`

  const byMailed = async (ctx: unknown, what: string, field: MailedField, token: string) =>
    await one(ctx, what, holds(users(ctx, what).user, field, token))

  /**
   * The row a mailed token is spent on: the account, and with a token only while `field` still holds
   * what is kept of it. The UPDATE empties that column, so one use ends every link mailed for it, and
   * of two requests with one token one finds the row.
   */
  const spending = (user: Table, id: unknown, field: MailedField, token?: string) =>
    and(eq(column(user, 'id'), id as never), token === undefined ? undefined : holds(user, field, token))

  /**
   * One more token for the account `id`, beside those still good, while `waiting` holds for it. The row
   * is locked, so of two requests together the second sees the token of the first. With `spaced` null,
   * and nothing written, while the last one is less than a minute old or the ceiling is reached;
   * without it a token is always made, in place of the oldest past the ceiling. `waiting` compares the
   * address too: the one the caller mails may have left the account since it was looked up.
   */
  const mintMailed = async (
    ctx: unknown,
    what: string,
    id: unknown,
    field: MailedField,
    ttlSeconds: number,
    { spaced, waiting }: { spaced: boolean; waiting: (user: Table) => SQL | undefined }
  ): Promise<string | null> =>
    await inTransaction(ctx, `${NAME}.${what}`, async (handle) => {
      const user = table(handle, 'user')
      const mine = eq(column(user, 'id'), id as never)
      const [held] = await handle.db
        .select({ tokens: column(user, field) })
        .from(user)
        .where(and(mine, waiting(user)))
        .for('update')
      if (!held) return null

      const good = (held.tokens as string[]).filter((entry) => deadlineOf(entry) > Date.now() / 1000)
      if (spaced && (good.length >= MAILED_TOKENS_AT_ONCE || good.some((entry) => justMinted(entry, ttlSeconds)))) return null

      const token = mailedToken(ttlSeconds)
      await handle.db
        .update(user)
        .set({ [field]: [...good, kept(token)].slice(-MAILED_TOKENS_AT_ONCE), updatedAt: new Date() })
        .where(mine)
      return token
    })

  /** What of `values` an account other than `id` holds already. The address is told before the username. */
  const takenOf = async (ctx: unknown, what: string, values: Record<string, unknown>, id: string): Promise<Error | null> => {
    const { user } = users(ctx, what)
    const another = ne(column(user, 'id'), id as never)
    const { email, username } = values
    if (email && (await one(ctx, what, and(hasEmail(column(user, 'email'), email), another)))) return emailTaken()
    if (username && (await one(ctx, what, and(eq(column(user, 'username'), username as never), another)))) return usernameTaken()
    return null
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
     * A username that is taken comes back as `USERNAME_ALREADY_REGISTERED`, or with
     * `usernameOptional` the account is created without one: whoever registers alone must not
     * learn who is here from the username either.
     *
     * The insert and `created` share one transaction, and the lookup after a collision runs once it
     * is over: on Postgres an aborted transaction answers nothing more, and on PGlite a call on the
     * outer handle would wait for the transaction.
     */
    async createUser(ctx: DataHandle, data: NewUser, created?: (tx: DataHandle, user: UserRecord) => Promise<void>) {
      const { user } = users(ctx, 'createUser')
      const email = normalizeEmail(data.email)
      if (!email) throw new Error('A user needs an email')
      // Without a password the account gets one nobody knows: its holder sets the first through
      // the reset, and no value a caller could guess is ever stored.
      const secret = data.password ? String(data.password) : randomBytes(32).toString('base64url')
      const password = await hashPassword(secret)
      // An account that starts unconfirmed gets the secret that confirms it, or
      // `/auth/confirm-email` has nothing to match and only an administrator could confirm it.
      const confirmationToken = data.confirmed ? null : mailedToken(Number(data.confirmationTokenTtl ?? CONFIRMATION_TOKEN_TTL))
      // Minted here and not by the columns: a taken address is refused with the two its account would
      // have had, and a registration answers with them as it does with real ones.
      const identifiers = { id: uuidv7(), externalId: uuidv7() }

      const insert = async (tx: TransactionalHandle, username: unknown) => {
        const rows = await tx.db
          .insert(user)
          .values({
            ...identifiers,
            email,
            username,
            password,
            confirmed: data.confirmed ?? false,
            confirmedAt: data.confirmed ? new Date() : null,
            confirmationTokens: confirmationToken ? [kept(confirmationToken)] : [],
            // Only a self-created account under `approval` waits; every other path passes nothing.
            approved: data.approved ?? true,
            roles: data.roles ?? [],
            attributes: attributesOf(data.attributes),
            isFounder: data.isFounder ?? false,
            passwordChangedAt: new Date()
          })
          .returning()
        const row = { ...rows[0], confirmationToken }
        await created?.(tx as unknown as DataHandle, row)
        return row
      }
      // An empty username is no username, or the second account without one would find it taken.
      const username = data.username || null
      const creating = async (name: unknown) =>
        await writingUnique(
          ctx,
          `${NAME}.createUser`,
          async (tx) => await insert(tx, name),
          async () => {
            const taken = await takenOf(ctx, 'createUser', { email, username: name }, identifiers.id)
            return taken && Object.assign(taken, identifiers)
          }
        )

      try {
        return await creating(username)
      } catch (err) {
        if (!data.usernameOptional || !isUsernameTaken(err)) throw err
        return await creating(null)
      }
    },

    async updateUserById(ctx: DataHandle, id: string, data: Record<string, unknown>) {
      const { handle, user } = users(ctx, 'updateUserById')
      const values: Record<string, unknown> = { ...data, updatedAt: new Date() }
      // A password never travels through a generic update: it would land unhashed.
      delete values.password
      delete values.id
      // The date follows the state it dates.
      delete values.confirmedAt
      if ('attributes' in values) values.attributes = attributesOf(values.attributes)
      if ('username' in values) values.username ||= null

      if ('email' in values) {
        const email = normalizeEmail(values.email)
        if (!email) throw new Error('A user needs an email')
        values.email = email
        // What was mailed to the address the account leaves ends with it. The statement compares, so the
        // same address saved again ends nothing, and no address read before decides.
        for (const field of ['resetPasswordTokens', 'confirmationTokens']) {
          values[field] = sql`case when ${hasEmail(column(user, 'email'), email)} then ${column(user, field)} else '{}'::text[] end`
        }
      }
      if (values.confirmed === true) {
        const now = new Date()
        values.confirmedAt = sql`case when ${column(user, 'confirmed')} then ${column(user, 'confirmedAt')} else ${now.toISOString()}::timestamptz end`
        // Spent with the wait it ends: kept, it would confirm again an account unconfirmed later.
        values.confirmationTokens = []
      } else if (values.confirmed === false) values.confirmedAt = null

      if (!values.email && !values.username) return await updateVersioned(handle.db, user, id, values)
      return await writingUnique(
        ctx,
        `${NAME}.updateUserById`,
        async (tx) => await updateVersioned(tx.db, user, id, values),
        async () => await takenOf(ctx, 'updateUserById', values, id)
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

    resetExternalId: async (ctx, id, options) => await renewIdentifier(ctx, `${NAME}.resetExternalId`, 'tenant', id, options),

    retrieveUserById: (ctx, id) => byColumn(ctx, 'retrieveUserById', 'id', id),
    // Every authenticated request on a tenant reads this row: prepared.
    retrieveUserByExternalId: async (ctx, externalId) => {
      const { handle, user } = users(ctx, 'retrieveUserByExternalId')
      return await firstBy(handle.db, user, 'externalId', externalId)
    },
    retrieveUserByUsername: (ctx, username) => byColumn(ctx, 'retrieveUserByUsername', 'username', username),
    retrieveUserByResetPasswordToken: (ctx, token) => byMailed(ctx, 'retrieveUserByResetPasswordToken', 'resetPasswordTokens', token),
    retrieveUserByConfirmationToken: (ctx, token) => byMailed(ctx, 'retrieveUserByConfirmationToken', 'confirmationTokens', token),

    retrieveUserByEmail: async (ctx, email) => {
      const { user } = users(ctx, 'retrieveUserByEmail')
      return await one(ctx, 'retrieveUserByEmail', hasEmail(column(user, 'email'), email))
    },

    async retrieveUserByPassword(ctx: DataHandle, email: string, password: string) {
      const { handle, user } = users(ctx, 'retrieveUserByPassword')
      const found = await one(
        ctx,
        'retrieveUserByPassword',
        and(hasEmail(column(user, 'email'), email), isNull(column(user, 'deletedAt')))
      )
      return await ownerOf(handle.db, user, found, password)
    },

    async changePassword(ctx: DataHandle, email: string, password: string, oldPassword: string) {
      const { handle, user } = users(ctx, 'changePassword')
      const found = await this.retrieveUserByPassword(ctx, email, oldPassword)
      if (!found) return false

      // Hashing takes a while: a reset or a block committed in it wins, because the password that
      // was checked is not the account's any more, or the account may not act.
      const rows = await handle.db
        .update(user)
        .set({ password: await hashPassword(String(password)), passwordChangedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(column(user, 'id'), found.id as never),
            eq(column(user, 'password'), found.password as never),
            eq(column(user, 'blocked'), false as never),
            isNull(column(user, 'deletedAt'))
          )
        )
        .returning({ id: column(user, 'id') })
      return rows.length > 0
    },

    async forgotPassword(ctx: DataHandle, email: string, ttlSeconds = 3600, { spaced = false }: { spaced?: boolean } = {}) {
      const found = await this.retrieveUserByEmail(ctx, email)
      if (!found) return null
      return await mintMailed(ctx, 'forgotPassword', found.id, 'resetPasswordTokens', ttlSeconds, {
        spaced,
        waiting: (user) => and(hasEmail(column(user, 'email'), email), eq(column(user, 'blocked'), false as never))
      })
    },

    async renewConfirmationToken(ctx: DataHandle, email: string, ttlSeconds = CONFIRMATION_TOKEN_TTL) {
      const found = await this.retrieveUserByEmail(ctx, email)
      if (!found) return null
      return await mintMailed(ctx, 'renewConfirmationToken', found.id, 'confirmationTokens', ttlSeconds, {
        spaced: true,
        waiting: (user) =>
          and(
            hasEmail(column(user, 'email'), email),
            eq(column(user, 'confirmed'), false as never),
            eq(column(user, 'blocked'), false as never),
            isNull(column(user, 'deletedAt'))
          )
      })
    },

    async resetPassword(ctx: DataHandle, user: { id: unknown }, password: string, token?: string) {
      const { handle, user: t } = users(ctx, 'resetPassword')
      const rows = await handle.db
        .update(t)
        .set({
          password: await hashPassword(String(password)),
          passwordChangedAt: new Date(),
          resetPasswordTokens: [],
          updatedAt: new Date()
        })
        .where(spending(t, user.id, 'resetPasswordTokens', token))
        .returning({ id: column(t, 'id') })
      return rows.length > 0
    },

    async userConfirmation(ctx: DataHandle, user: { id: unknown }, token?: string) {
      const { handle, user: t } = users(ctx, 'userConfirmation')
      const rows = await handle.db
        .update(t)
        .set({ confirmed: true, confirmedAt: new Date(), confirmationTokens: [], updatedAt: new Date() })
        .where(spending(t, user.id, 'confirmationTokens', token))
        .returning({ id: column(t, 'id') })
      return rows.length > 0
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

    async within(ctx, change) {
      return await inTransaction(ctx, `${NAME}.within`, (bound) => change(bound as unknown as typeof ctx))
    },

    async countQuery(ctx: DataHandle, data: VQuery) {
      const { handle, user } = users(ctx, 'countQuery')
      return await executeCount(handle, user, data as never)
    },

    async findQuery(ctx: DataHandle, data: VQuery) {
      const { handle, user } = users(ctx, 'findQuery')
      return (await executeFind(handle, user, data as never)) as never
    },

    // --- MFA ---------------------------------------------------------------------
    async saveMfaEnrolment(ctx: DataHandle, userId: string, secret: string, expiresAt: Date) {
      const { handle, user } = users(ctx, 'saveMfaEnrolment')
      await handle.db
        .update(user)
        .set({ mfaEnrolment: await encryptUntil(secret, expiresAt), updatedAt: new Date() })
        .where(eq(column(user, 'id'), userId as never))
      return true
    },

    async retrieveMfaEnrolment(ctx: DataHandle, userId: string) {
      const found = await byColumn(ctx, 'retrieveMfaEnrolment', 'id', userId)
      return await decryptUntil(found?.mfaEnrolment)
    },

    async saveMfaSecret(ctx: DataHandle, userId: string, secret: string, { from }: { from?: string | null } = {}) {
      const { handle, user } = users(ctx, 'saveMfaSecret')
      return await writeMfaSecret(handle.db, user, userId, secret, from)
    },

    async retrieveMfaSecret(ctx: DataHandle, userId: string) {
      const { handle, user } = users(ctx, 'retrieveMfaSecret')
      const sealed = (await byColumn(ctx, 'retrieveMfaSecret', 'id', userId))?.mfaSecret as string | null | undefined
      if (!sealed) return null
      // Only over the value that was read: a factor enrolled or reset meanwhile is not put back.
      return await decryptStored(sealed, (renewed) =>
        handle.db
          .update(user)
          .set({ mfaSecret: renewed })
          .where(and(eq(column(user, 'id'), userId as never), eq(column(user, 'mfaSecret'), sealed as never)))
      )
    },

    async enableMfa(ctx: DataHandle, userId: string) {
      const { handle, user } = users(ctx, 'enableMfa')
      await handle.db.update(user).set({ mfaEnabled: true, updatedAt: new Date() }).where(eq(column(user, 'id'), userId as never))
      return true
    },

    async disableMfa(ctx: DataHandle, userId: string) {
      const { handle, user } = users(ctx, 'disableMfa')
      const [row] = await handle.db
        .update(user)
        .set({ mfaEnabled: false, mfaSecret: null, mfaEnrolment: null, mfaLastUsedCounter: null, updatedAt: new Date() })
        .where(eq(column(user, 'id'), userId as never))
        .returning({ externalId: column(user, 'externalId') })
      if (row) await forgetAttempts(handle, row.externalId, 'tenant')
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
