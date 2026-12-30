import { and, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm'
import crypto from 'crypto'
import type { DataHandle, Session, SessionLookup, SessionManagement } from '../../../types/global.js'
import { firstBy } from '../prepared.js'
import { aloneOn } from './alone.js'
import { runtime, table, column } from './runtime.js'

//
// The registry of live sessions.
//
// A row is a session and not a token: `sid` is fixed for its whole life, the secret rotates at
// every renewal, and `generation` counts the rotations. Closing a device, closing a family
// because a stolen secret came back, and listing what is open are all the same row.
//
// The secret is never stored. What the container keeps is its SHA-256, the same choice the
// destruction token makes (./destruction.ts): a database that leaks its tables leaks nothing
// that can renew a session.
//
// Every method takes a `DataHandle` rather than a `ControlHandle`, because the session lives
// where its subject lives. Which handle to pass is the caller's decision, as it is for
// users, and passing the wrong one is a session written in the wrong container, not a type the
// compiler can catch. The `scope` column exists for exactly that reason: a control session and
// a tenant session can sit in the same container of a single-tenant deployment, and a renewal
// checks the scope it expects.
//
const NAME = 'sessionManager'

/** SHA-256, hex. The secret is compared by hash and never written down. */
export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(String(secret)).digest('hex')
}

const asDate = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function createSessionManager(): SessionManagement {
  const sessions = (ctx: unknown, what: string) => {
    const handle = runtime(ctx, `${NAME}.${what}`)
    return { handle, session: table(handle, 'session') }
  }

  /**
   * The state of a row, decided in TypeScript and not in SQL.
   *
   * A condition in the WHERE clause would answer found or not found, and `findBySecret` owes
   * the caller which of revoked, expired or live the credential is: the row is read whole and
   * judged here.
   */
  const stateOf = (row: Session, now: Date): 'live' | 'revoked' | 'expired' => {
    if (asDate(row.revokedAt)) return 'revoked'
    const idle = asDate(row.idleExpiresAt)
    const absolute = asDate(row.absoluteExpiresAt)
    if ((idle && idle <= now) || (absolute && absolute <= now)) return 'expired'
    return 'live'
  }

  const oneBy = async (ctx: unknown, what: string, field: string, value: string): Promise<Session | null> => {
    const { handle, session } = sessions(ctx, what)
    const rows = await handle.db.select().from(session).where(eq(column(session, field), value as never)).limit(1)
    return (rows[0] as Session) ?? null
  }

  return {
    isImplemented: () => true,

    async openSession(ctx: DataHandle, data) {
      const { handle, session } = sessions(ctx, 'openSession')
      const rows = await handle.db
        .insert(session)
        .values({
          sid: String(data.sid),
          subjectId: String(data.subjectId),
          scope: data.scope,
          secretHash: hashSecret(String(data.secret)),
          idleExpiresAt: new Date(data.idleExpiresAt as never),
          absoluteExpiresAt: new Date(data.absoluteExpiresAt as never),
          ip: data.ip ?? null,
          userAgent: data.userAgent ?? null,
          impersonationId: data.impersonationId ?? null,
          authMethods: data.authMethods ?? null,
          authenticatedAt: data.authenticatedAt ? new Date(data.authenticatedAt as never) : null
        })
        .returning()
      return rows[0] as Session
    },

    /**
     * What a presented secret turned out to be.
     *
     * The current generation answers first. If it does not match, the previous one is tried,
     * and the difference between `grace` and `reused` is only how long ago the rotation was:
     * inside the window it is two tabs renewing together, outside it is a secret that should no
     * longer exist anywhere. An older generation left no hash here: `sid` is the session the
     * credential says it belongs to, and while that one lives the answer is `named`, which proves
     * nothing. Whether the secret was ever minted for that row is the caller's to tell. Unknown,
     * revoked and expired are answers too, never exceptions: this runs on a credential a stranger
     * chose, so every shape of it must have an outcome.
     */
    async findBySecret(ctx: DataHandle, secret: string, graceSeconds: number, sid?: string): Promise<SessionLookup> {
      const hash = hashSecret(String(secret ?? ''))
      const now = new Date()

      const current = await oneBy(ctx, 'findBySecret', 'secretHash', hash)
      if (current) {
        const state = stateOf(current, now)
        if (state === 'revoked') return { outcome: 'revoked', session: current }
        if (state === 'expired') return { outcome: 'expired', session: current }
        return { outcome: 'current', session: current }
      }

      const previous = await oneBy(ctx, 'findBySecret', 'previousSecretHash', hash)
      if (!previous) {
        const session = sid ? await oneBy(ctx, 'findBySecret', 'sid', sid) : null
        if (!session) return { outcome: 'unknown' }
        const state = stateOf(session, now)
        return { outcome: state === 'live' ? 'named' : state, session }
      }
      if (asDate(previous.revokedAt)) return { outcome: 'revoked', session: previous }

      const rotatedAt = asDate(previous.rotatedAt)
      // Strictly inside the window, not up to and including its edge: a tolerance of zero means
      // no tolerance, and with `<=` a replay landing in the same millisecond as the rotation was
      // accepted, which made `graceSeconds: 0` a setting that did nothing.
      const withinGrace = rotatedAt !== null && now.getTime() - rotatedAt.getTime() < Math.max(0, graceSeconds) * 1000
      if (!withinGrace) return { outcome: 'reused', session: previous }
      return stateOf(previous, now) === 'expired'
        ? { outcome: 'expired', session: previous }
        : { outcome: 'grace', session: previous }
    },

    async isLive(ctx: DataHandle, sid: string): Promise<boolean> {
      const { handle, session } = sessions(ctx, 'isLive')
      const row = await firstBy<Session>(handle.db, session, 'sid', sid)
      return row !== null && stateOf(row, new Date()) === 'live'
    },

    /**
     * Spends a generation and writes the next one.
     *
     * The `generation` in the WHERE clause is what makes two simultaneous renewals end with one
     * winner: the second update matches nothing and answers null, and the caller hands back the
     * secret the winner already issued instead of minting a second live credential.
     */
    async rotate(ctx: DataHandle, sid: string, generation: number, next) {
      const { handle, session } = sessions(ctx, 'rotate')
      const now = new Date()
      const rows = await handle.db
        .update(session)
        .set({
          secretHash: hashSecret(String(next.secret)),
          // The generation being spent becomes the previous one, read from the row itself: an
          // UPDATE assigns from the OLD values, so the two columns shift by one
          // in a single statement and the caller never has to hand back the secret it consumed.
          previousSecretHash: sql`${column(session, 'secretHash')}`,
          generation: generation + 1,
          rotatedAt: now,
          lastUsedAt: now,
          idleExpiresAt: new Date(next.idleExpiresAt as never)
        })
        .where(
          and(
            eq(column(session, 'sid'), sid as never),
            eq(column(session, 'generation'), generation as never),
            isNull(column(session, 'revokedAt'))
          )
        )
        .returning()
      return (rows[0] as Session) ?? null
    },

    async markAuthenticated(ctx: DataHandle, sid: string, subjectId: string, methods: string[]) {
      const { handle, session } = sessions(ctx, 'markAuthenticated')
      const now = new Date()
      const rows = await handle.db
        .update(session)
        .set({ authenticatedAt: now, authMethods: [...methods] })
        .where(
          and(
            eq(column(session, 'sid'), sid as never),
            eq(column(session, 'subjectId'), subjectId as never),
            isNull(column(session, 'revokedAt')),
            // A session nobody proved stays unproven: the person behind an impersonation is not
            // the subject, whatever they can type.
            isNull(column(session, 'impersonationId')),
            gt(column(session, 'idleExpiresAt'), now as never),
            gt(column(session, 'absoluteExpiresAt'), now as never)
          )
        )
        .returning()
      return (rows[0] as Session) ?? null
    },

    async revokeSession(ctx: DataHandle, sid: string, reason: string, subjectId?: string) {
      const { handle, session } = sessions(ctx, 'revokeSession')
      const rows = await handle.db
        .update(session)
        .set({ revokedAt: new Date(), revokedReason: reason })
        .where(
          and(
            eq(column(session, 'sid'), sid as never),
            subjectId === undefined ? undefined : eq(column(session, 'subjectId'), subjectId as never),
            isNull(column(session, 'revokedAt'))
          )
        )
        .returning()
      return rows.length > 0
    },

    async revokeAllOfSubject(ctx: DataHandle, subjectId: string, reason: string, exceptSid?: string) {
      const { handle, session } = sessions(ctx, 'revokeAllOfSubject')
      // Two revocations of one subject write the same rows: they follow each other.
      return await aloneOn(handle, `session:${subjectId}`, async (db) => {
        const rows = await db
          .update(session)
          .set({ revokedAt: new Date(), revokedReason: reason })
          .where(
            and(
              eq(column(session, 'subjectId'), subjectId as never),
              isNull(column(session, 'revokedAt')),
              exceptSid ? ne(column(session, 'sid'), exceptSid as never) : undefined
            )
          )
          .returning()
        return rows.length
      })
    },

    /**
     * One statement for the identifier and the secret, so no copy of the old one ever opens the moved
     * session. The generation moves too: a renewal that read the row before does not write over it.
     */
    async moveSession(ctx: DataHandle, sid: string, from: string, to: string, secret: string) {
      const { handle, session } = sessions(ctx, 'moveSession')
      const now = new Date()
      const rows = await handle.db
        .update(session)
        .set({
          subjectId: to,
          secretHash: hashSecret(String(secret)),
          previousSecretHash: null,
          generation: sql`${column(session, 'generation')} + 1`,
          rotatedAt: now,
          lastUsedAt: now
        })
        .where(
          and(
            eq(column(session, 'sid'), sid as never),
            eq(column(session, 'subjectId'), from as never),
            isNull(column(session, 'revokedAt'))
          )
        )
        .returning()
      return (rows[0] as Session) ?? null
    },

    async listOfSubject(ctx: DataHandle, subjectId: string) {
      const { handle, session } = sessions(ctx, 'listOfSubject')
      const rows = await handle.db
        .select()
        .from(session)
        .where(and(eq(column(session, 'subjectId'), subjectId as never), isNull(column(session, 'revokedAt'))))
      return rows as Session[]
    },

    /**
     * Rows no renewal can use any more: either clock having run out is enough, because a session
     * that cannot be renewed is finished whichever deadline reached it first.
     *
     * A revoked row is not singled out, and that is worth stating because it is easy to assume
     * otherwise: it is removed when its own clocks run out, like any other. Its idle clock keeps
     * the moment of its last renewal, so "when did this session end, and why" survives roughly an
     * idle period past the last time anybody used it, which is the window in which someone asks.
     */
    async purgeExpired(ctx: DataHandle, before?: Date | string) {
      const { handle, session } = sessions(ctx, 'purgeExpired')
      const cutoff = before ? new Date(before as never) : new Date()
      // One statement, and the predicate in SQL: reading the table into the process to filter it
      // here would make housekeeping cost more the more there is to clean up, which is the wrong
      // way round. `absolute_expires_at` is indexed for exactly this. A row somebody is writing is
      // skipped, not waited for: the next purge takes it.
      const past = handle.db
        .select({ sid: column(session, 'sid') })
        .from(session)
        .where(
          or(
            lte(column(session, 'absoluteExpiresAt'), cutoff as never),
            lte(column(session, 'idleExpiresAt'), cutoff as never)
          )
        )
        .for('update', { skipLocked: true })
      const rows = await handle.db
        .delete(session)
        .where(inArray(column(session, 'sid'), past))
        .returning({ sid: column(session, 'sid') })
      return rows.length
    }
  }
}
