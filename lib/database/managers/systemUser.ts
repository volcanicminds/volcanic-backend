import { eq, ne, and, isNull, type SQL } from 'drizzle-orm'
import type { SystemUserManagement, ControlHandle, VQuery } from '../../../types/global.js'
import { executeFind, executeCount } from '../query/index.js'
import { decryptStored, encryptUntil, decryptUntil } from '../crypto.js'
import { control, table, column, inTransaction } from './runtime.js'
import { firstBy } from '../prepared.js'
import { hashPassword, ownerOf } from '../password.js'
import { hasEmail, normalizeEmail } from '../email.js'
import { forgetAttempts } from './flowAttempts.js'
import { renewIdentifier } from './identifier.js'
import { keepingLastHolder } from './lastHolder.js'
import { whereStepUnspent } from './mfaStep.js'
import { emailTaken, writeMfaSecret, writingUnique } from './user.js'
import { updateVersioned } from './versioned.js'

//
// Platform identities.
//
// The whole point of this file is the type of its first argument: every method takes a
// ControlHandle, so a system user cannot be read or written from inside a tenant container.
//
// What this table deliberately does NOT have (docs/SCHEMA_V5.md §3.2): `confirmed` and
// `confirmation_token`. System users are provisioned, never self-registered, so there is no
// public route to confirm and no state in which one is half created.
//

const NAME = 'systemUserManager'

export function createSystemUserManager(): SystemUserManagement {
  const users = (ctx: unknown, what: string) => {
    const handle = control(ctx, `${NAME}.${what}`)
    return { handle, user: table(handle, 'systemUser') }
  }

  const one = async (ctx: unknown, what: string, where: SQL | undefined) => {
    const { handle, user } = users(ctx, what)
    const rows = await handle.db.select().from(user).where(where).limit(1)
    return rows[0] ?? null
  }

  const byColumn = async (ctx: unknown, what: string, field: string, value: unknown) => {
    const { user } = users(ctx, what)
    return await one(ctx, what, eq(column(user, field), value as never))
  }

  /** The operator an address belongs to, other than `id`. */
  const holder = async (ctx: unknown, what: string, email: string, id?: string) => {
    const { user } = users(ctx, what)
    return await one(ctx, what, and(hasEmail(column(user, 'email'), email), id ? ne(column(user, 'id'), id as never) : undefined))
  }

  return {
    isImplemented: () => true,

    async createSystemUser(ctx: ControlHandle, data: Record<string, unknown>) {
      const { user } = users(ctx, 'createSystemUser')
      const email = normalizeEmail(data.email)
      if (!email || !data.password) throw new Error('A system user needs an email and a password')
      const password = await hashPassword(String(data.password))

      return await writingUnique(
        ctx,
        `${NAME}.createSystemUser`,
        async (tx) => {
          const rows = await tx.db
            .insert(user)
            .values({ email, password, roles: data.roles ?? [], mfaEnabled: data.mfaEnabled ?? false })
            .returning()
          return rows[0]
        },
        async () => (await holder(ctx, 'createSystemUser', email)) && emailTaken()
      )
    },

    async updateSystemUserById(ctx: ControlHandle, id: string, data: Record<string, unknown>) {
      const { handle, user } = users(ctx, 'updateSystemUserById')
      const values: Record<string, unknown> = { ...data, updatedAt: new Date() }
      // A password never travels through a generic update: it would land unhashed.
      delete values.password
      delete values.id
      delete values.externalId

      if (!('email' in values)) return await updateVersioned(handle.db, user, id, values)

      const email = normalizeEmail(values.email)
      if (!email) throw new Error('A system user needs an email')
      values.email = email
      return await writingUnique(
        ctx,
        `${NAME}.updateSystemUserById`,
        async (tx) => await updateVersioned(tx.db, user, id, values),
        async () => (await holder(ctx, 'updateSystemUserById', email, id)) && emailTaken()
      )
    },

    async deleteSystemUser(ctx: ControlHandle, id: string) {
      const { handle, user } = users(ctx, 'deleteSystemUser')
      const rows = await handle.db
        .update(user)
        .set({ deletedAt: new Date() })
        .where(eq(column(user, 'id'), id as never))
        .returning()
      return rows.length > 0
    },

    retrieveSystemUserById: (ctx, id) => byColumn(ctx, 'retrieveSystemUserById', 'id', id),
    // Every authenticated request on the control plane reads this row: prepared.
    retrieveSystemUserByExternalId: async (ctx, externalId) => {
      const { handle, user } = users(ctx, 'retrieveSystemUserByExternalId')
      return await firstBy(handle.db, user, 'externalId', externalId)
    },
    retrieveSystemUserByEmail: async (ctx, email) => {
      const { user } = users(ctx, 'retrieveSystemUserByEmail')
      return await one(ctx, 'retrieveSystemUserByEmail', hasEmail(column(user, 'email'), email))
    },

    async retrieveSystemUserByPassword(ctx: ControlHandle, email: string, password: string) {
      const { handle, user } = users(ctx, 'retrieveSystemUserByPassword')
      const found = await one(
        ctx,
        'retrieveSystemUserByPassword',
        and(hasEmail(column(user, 'email'), email), isNull(column(user, 'deletedAt')))
      )
      return await ownerOf(handle.db, user, found, password)
    },

    async resetExternalId(ctx: ControlHandle, id: string, options) {
      const { handle } = users(ctx, 'resetExternalId')
      return await renewIdentifier(handle, `${NAME}.resetExternalId`, 'control', id, options)
    },

    async blockSystemUserById(ctx: ControlHandle, id: string, reason: string) {
      const { handle, user } = users(ctx, 'blockSystemUserById')
      await handle.db
        .update(user)
        .set({ blocked: true, blockedReason: reason, blockedAt: new Date(), updatedAt: new Date() })
        .where(eq(column(user, 'id'), id as never))
      return true
    },

    async unblockSystemUserById(ctx: ControlHandle, id: string) {
      const { handle, user } = users(ctx, 'unblockSystemUserById')
      await handle.db
        .update(user)
        .set({ blocked: false, blockedReason: null, blockedAt: null, updatedAt: new Date() })
        .where(eq(column(user, 'id'), id as never))
      return true
    },

    // Who can sign in is what `systemUserMayLogIn` (lib/auth/subjects.ts) lets through.
    keepingLastHolder: async (ctx, id, role, change) =>
      await keepingLastHolder(
        ctx,
        `${NAME}.keepingLastHolder`,
        { table: 'systemUser', canSignIn: { blocked: false } },
        id,
        role,
        // The bound handle is the one it was given, so the plane is the control plane still.
        async (tx) => await change(tx as ControlHandle)
      ),

    async within(ctx, change) {
      const what = `${NAME}.within`
      return await inTransaction(control(ctx, what), what, async (tx) => await change(tx as unknown as ControlHandle))
    },

    // --- MFA ---------------------------------------------------------------------------
    //
    // Destroying a customer's data asks for a second factor, and a factor that does not exist
    // cannot be asked for. Same shape as the tenant users': the secret is encrypted at rest with
    // a key derived per record, and only the id addresses a user, never an email.
    async saveMfaEnrolment(ctx: ControlHandle, userId: string, secret: string, expiresAt: Date) {
      const { handle, user } = users(ctx, 'saveMfaEnrolment')
      await handle.db
        .update(user)
        .set({ mfaEnrolment: await encryptUntil(secret, expiresAt), updatedAt: new Date() })
        .where(eq(column(user, 'id'), userId as never))
      return true
    },

    async retrieveMfaEnrolment(ctx: ControlHandle, userId: string) {
      const found = await byColumn(ctx, 'retrieveMfaEnrolment', 'id', userId)
      return await decryptUntil(found?.mfaEnrolment)
    },

    async saveMfaSecret(ctx: ControlHandle, userId: string, secret: string, { from }: { from?: string | null } = {}) {
      const { handle, user } = users(ctx, 'saveMfaSecret')
      return await writeMfaSecret(handle.db, user, userId, secret, from)
    },

    async retrieveMfaSecret(ctx: ControlHandle, userId: string) {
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

    async enableMfa(ctx: ControlHandle, userId: string) {
      const { handle, user } = users(ctx, 'enableMfa')
      await handle.db.update(user).set({ mfaEnabled: true, updatedAt: new Date() }).where(eq(column(user, 'id'), userId as never))
      return true
    },

    async disableMfa(ctx: ControlHandle, userId: string) {
      const { handle, user } = users(ctx, 'disableMfa')
      const [row] = await handle.db
        .update(user)
        .set({ mfaEnabled: false, mfaSecret: null, mfaEnrolment: null, mfaLastUsedCounter: null, updatedAt: new Date() })
        .where(eq(column(user, 'id'), userId as never))
        .returning({ externalId: column(user, 'externalId') })
      if (row) await forgetAttempts(handle, row.externalId, 'control')
      return true
    },

    /** The replay guard: a TOTP step is accepted once, and never again. */
    async recordMfaCounter(ctx: ControlHandle, userId: string, counter: number) {
      const { handle, user } = users(ctx, 'recordMfaCounter')
      const rows = await handle.db
        .update(user)
        .set({ mfaLastUsedCounter: counter, updatedAt: new Date() })
        .where(whereStepUnspent(user, userId, counter))
        .returning({ id: column(user, 'id') })
      return rows.length > 0
    },

    async countQuery(ctx: ControlHandle, data: VQuery) {
      const { handle, user } = users(ctx, 'countQuery')
      return await executeCount(handle, user, data as never)
    },

    async findQuery(ctx: ControlHandle, data: VQuery) {
      const { handle, user } = users(ctx, 'findQuery')
      return (await executeFind(handle, user, data as never)) as never
    }
  }
}
