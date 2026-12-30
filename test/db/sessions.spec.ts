/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Against a container migrated on PGlite: the session registry as the database sees it.
//
// The controller-level behaviour lives in test/lib/authChannels.spec.ts with an in-memory store.
// What is proved here is the part that store cannot prove: that the SQL does what the contract
// says, in particular the two things that are statements and not JavaScript — the generation in
// the WHERE clause, which is what makes two simultaneous renewals end with one winner, and the
// shift of `secret_hash` into `previous_secret_hash` inside a single UPDATE.
//
import { expect } from 'expect'
import { eq, sql } from 'drizzle-orm'
import { createSessionManager, hashSecret } from '../../lib/database/managers/session.js'
import { uuidv7 } from '../../lib/util/uuid.js'
import { DATABASE_URL, migratedPglite, migratedPostgres, type Migrated } from './fixtures/migrated.js'

const sessions = createSessionManager()
let db: Migrated
let handle: any

const open = (overrides: Record<string, unknown> = {}) =>
  sessions.openSession(handle, {
    sid: uuidv7(),
    subjectId: 'u-ext-1',
    scope: 'tenant',
    secret: 'secret-one',
    idleExpiresAt: new Date(Date.now() + 3600_000),
    absoluteExpiresAt: new Date(Date.now() + 86_400_000),
    ...(overrides as any)
  })

describe('database/managers · the session registry (T-11.5)', () => {
  before(async () => {
    db = await migratedPglite()
    handle = db.raw
  })

  after(async () => await db?.close())

  it('refuses to work without a handle instead of finding one', async () => {
    await expect(sessions.findBySecret(undefined as never, 'x', 10)).rejects.toThrow(/needs a data handle/)
  })

  it('writes the hash of the secret and never the secret', async () => {
    const row: any = await open({ secret: 'plain-secret' })
    const stored: any = (await handle.db.select().from(handle.tables.session)).find((r: any) => r.sid === row.sid)

    expect(stored.secretHash).toBe(hashSecret('plain-secret'))
    expect(JSON.stringify(stored)).not.toContain('plain-secret')
    expect(stored.generation).toBe(1)
    expect(stored.previousSecretHash).toBeNull()
  })

  it('recognises the current secret, and nothing else', async () => {
    const row = await open({ secret: 'current-one' })
    const found: any = await sessions.findBySecret(handle, 'current-one', 10)

    expect(found.outcome).toBe('current')
    expect(found.session.sid).toBe(row.sid)
    expect((await sessions.findBySecret(handle, 'never-issued', 10)).outcome).toBe('unknown')
  })

  it('names the session an unknown secret says it belongs to, only while it lives', async () => {
    const row = await open({ secret: 'long-ago' })
    const ask = async (sid?: string) => (await sessions.findBySecret(handle, 'spent-long-ago', 10, sid)).outcome
    expect([await ask(), await ask(uuidv7()), await ask(row.sid)]).toEqual(['unknown', 'unknown', 'named'])
    await sessions.revokeSession(handle, row.sid, 'test')
    expect(await ask(row.sid)).toBe('revoked')
  })

  it('rotates no revoked session, whoever still holds its generation', async () => {
    const row = await open({ secret: 'closed-1' })
    await sessions.revokeSession(handle, row.sid, 'test')
    const next = { secret: 'closed-2', idleExpiresAt: new Date(Date.now() + 7200_000) }
    expect(await sessions.rotate(handle, row.sid, row.generation, next)).toBeNull()
    expect((await sessions.findBySecret(handle, 'closed-2', 10)).outcome).toBe('unknown')
    expect((await sessions.findBySecret(handle, 'closed-1', 10)).outcome).toBe('revoked')
  })

  it('holds a spent secret inside the window to the idle deadline too', async () => {
    const row = await open({ secret: 'idle-1' })
    await sessions.rotate(handle, row.sid, row.generation, { secret: 'idle-2', idleExpiresAt: new Date(Date.now() - 1000) })
    for (const secret of ['idle-1', 'idle-2']) expect((await sessions.findBySecret(handle, secret, 10)).outcome).toBe('expired')
  })

  it('closes a session only for the subject it names, when one is given', async () => {
    const row = await open({ secret: 'mine-1' })
    expect(await sessions.revokeSession(handle, row.sid, 'test', 'somebody-else')).toBe(false)
    expect((await sessions.findBySecret(handle, 'mine-1', 10)).outcome).toBe('current')
    expect(await sessions.revokeSession(handle, row.sid, 'test', row.subjectId)).toBe(true)
    expect((await sessions.findBySecret(handle, 'mine-1', 10)).outcome).toBe('revoked')
  })

  it('moves a session of the subject it is taken from and of nobody else, and leaves no old secret on it', async () => {
    const row = await open({ secret: 'move-1' })
    const rotated: any = await sessions.rotate(handle, row.sid, row.generation, { secret: 'move-2', idleExpiresAt: row.idleExpiresAt })
    expect(await sessions.moveSession(handle, row.sid, 'somebody-else', 'thief', 'move-3')).toBeNull()

    const moved: any = await sessions.moveSession(handle, row.sid, row.subjectId, 'renewed', 'move-3')
    expect(moved).toMatchObject({ sid: row.sid, subjectId: 'renewed', previousSecretHash: null, secretHash: hashSecret('move-3') })
    const outcomes = await Promise.all(['move-1', 'move-2', 'move-3'].map(async (s) => (await sessions.findBySecret(handle, s, 10)).outcome))
    expect(outcomes).toEqual(['unknown', 'unknown', 'current'])
    // A renewal that read the row before the move holds a generation that is over.
    expect(await sessions.rotate(handle, row.sid, rotated.generation, { secret: 'move-4', idleExpiresAt: row.idleExpiresAt })).toBeNull()
  })

  it('shifts the spent generation into the previous one, in a single statement', async () => {
    const row = await open({ secret: 'gen-1' })
    const rotated: any = await sessions.rotate(handle, row.sid, row.generation, {
      secret: 'gen-2',
      idleExpiresAt: new Date(Date.now() + 7200_000)
    })

    expect(rotated.generation).toBe(2)
    expect(rotated.secretHash).toBe(hashSecret('gen-2'))
    // The UPDATE assigns from the OLD row, which is what lets one statement move the credential
    // down a step instead of the caller handing back what it just consumed.
    expect(rotated.previousSecretHash).toBe(hashSecret('gen-1'))
    expect((await sessions.findBySecret(handle, 'gen-2', 10)).outcome).toBe('current')
  })

  it('tolerates the spent generation inside the window, and calls it a reuse outside it', async () => {
    const row = await open({ secret: 'grace-1' })
    await sessions.rotate(handle, row.sid, row.generation, { secret: 'grace-2', idleExpiresAt: new Date(Date.now() + 7200_000) })

    expect((await sessions.findBySecret(handle, 'grace-1', 10)).outcome).toBe('grace')
    // A tolerance of zero is a choice, and it has to mean no tolerance at all.
    expect((await sessions.findBySecret(handle, 'grace-1', 0)).outcome).toBe('reused')
  })

  it('lets exactly one of two simultaneous renewals win', async () => {
    const row = await open({ secret: 'race-1' })
    const next = { idleExpiresAt: new Date(Date.now() + 7200_000) }

    const first = await sessions.rotate(handle, row.sid, row.generation, { secret: 'race-2', ...next })
    // The loser asked to spend a generation that is no longer current: it gets null, and the
    // caller answers with an access token instead of minting a second live credential.
    const second = await sessions.rotate(handle, row.sid, row.generation, { secret: 'race-3', ...next })

    expect(first).not.toBeNull()
    expect(second).toBeNull()
    expect((await sessions.findBySecret(handle, 'race-3', 10)).outcome).toBe('unknown')
  })

  it('answers revoked after a revocation, and says so only once', async () => {
    const row = await open({ secret: 'revoke-1' })

    expect(await sessions.revokeSession(handle, row.sid, 'logout')).toBe(true)
    // Idempotent: revoking an already revoked session is the same state, not an error.
    expect(await sessions.revokeSession(handle, row.sid, 'logout')).toBe(false)

    const found: any = await sessions.findBySecret(handle, 'revoke-1', 10)
    expect(found.outcome).toBe('revoked')
    expect(found.session.revokedReason).toBe('logout')
  })

  it('says of a session by its sid whether it goes on', async () => {
    const live = await open({ secret: 'live-1' })
    const idle = await open({ secret: 'live-idle', idleExpiresAt: new Date(Date.now() - 1000) })
    const absolute = await open({ secret: 'live-abs', absoluteExpiresAt: new Date(Date.now() - 1000) })
    const revoked = await open({ secret: 'live-rev' })
    await sessions.revokeSession(handle, revoked.sid, 'logout')
    const answers = []
    for (const sid of [live.sid, idle.sid, absolute.sid, revoked.sid, 'sid-does-not-exist']) answers.push(await sessions.isLive(handle, sid))
    expect(answers).toEqual([true, false, false, false, false])
  })

  // A step-up proves the same row again. The conditions are the statement's WHERE clause,
  // so a row that is not the subject's, not live, or an impersonation is left as it was.
  it('marks a live session proven again, and nothing else', async () => {
    const opened = new Date(Date.now() - 600_000)
    const row = await open({ secret: 'fresh-1', authMethods: ['password'], authenticatedAt: opened })
    expect(new Date(row.authenticatedAt as any).getTime()).toBe(opened.getTime())

    expect(await sessions.markAuthenticated(handle, row.sid, 'someone-else', ['password'])).toBeNull()
    const proven: any = await sessions.markAuthenticated(handle, row.sid, 'u-ext-1', ['password', 'totp'])
    expect(proven.sid).toBe(row.sid)
    expect(proven.generation).toBe(row.generation)
    expect(proven.authMethods).toEqual(['password', 'totp'])
    expect(Date.now() - new Date(proven.authenticatedAt).getTime()).toBeLessThan(5000)

    const impersonated = await open({ secret: 'fresh-imp', impersonationId: 'imp-1' })
    expect(await sessions.markAuthenticated(handle, impersonated.sid, 'u-ext-1', ['password'])).toBeNull()
    const idle = await open({ secret: 'fresh-idle', idleExpiresAt: new Date(Date.now() - 1000) })
    expect(await sessions.markAuthenticated(handle, idle.sid, 'u-ext-1', ['password'])).toBeNull()
    const absolute = await open({ secret: 'fresh-abs', absoluteExpiresAt: new Date(Date.now() - 1000) })
    expect(await sessions.markAuthenticated(handle, absolute.sid, 'u-ext-1', ['password'])).toBeNull()
    const revoked = await open({ secret: 'fresh-rev' })
    await sessions.revokeSession(handle, revoked.sid, 'logout')
    expect(await sessions.markAuthenticated(handle, revoked.sid, 'u-ext-1', ['password'])).toBeNull()
    expect(await sessions.markAuthenticated(handle, 'sid-does-not-exist', 'u-ext-1', ['password'])).toBeNull()
  })

  it('closes every live session of a subject, and lists only what is still open', async () => {
    const subjectId = 'u-ext-many'
    await open({ subjectId, secret: 'many-1' })
    await open({ subjectId, secret: 'many-2' })

    expect((await sessions.listOfSubject(handle, subjectId)).length).toBe(2)
    expect(await sessions.revokeAllOfSubject(handle, subjectId, 'tokens invalidated by the user')).toBe(2)
    expect(await sessions.listOfSubject(handle, subjectId)).toEqual([])
    // Nothing left to close: the count is how many were closed, not how many exist.
    expect(await sessions.revokeAllOfSubject(handle, subjectId, 'again')).toBe(0)
  })

  it('refuses a session whose clocks have run out, on either of the two', async () => {
    const idle = await open({ subjectId: 'u-idle', secret: 'idle-1', idleExpiresAt: new Date(Date.now() - 1000) })
    const absolute = await open({
      subjectId: 'u-absolute',
      secret: 'absolute-1',
      absoluteExpiresAt: new Date(Date.now() - 1000)
    })

    expect((await sessions.findBySecret(handle, 'idle-1', 10)).outcome).toBe('expired')
    expect((await sessions.findBySecret(handle, 'absolute-1', 10)).outcome).toBe('expired')
    expect(idle.sid).not.toBe(absolute.sid)
  })

  it('purges what no renewal can use, and keeps a revoked session until its own deadline', async () => {
    const live = await open({ subjectId: 'u-purge', secret: 'purge-live' })
    const revoked = await open({ subjectId: 'u-purge', secret: 'purge-revoked' })
    await sessions.revokeSession(handle, revoked.sid, 'logout')
    await open({ subjectId: 'u-purge', secret: 'purge-dead', idleExpiresAt: new Date(Date.now() - 1000) })

    const removed = await sessions.purgeExpired(handle)
    expect(removed).toBeGreaterThanOrEqual(1)

    expect((await sessions.findBySecret(handle, 'purge-live', 10)).outcome).toBe('current')
    // The revoked row survives: "when did this session end, and why" has to outlive the session.
    expect((await sessions.findBySecret(handle, 'purge-revoked', 10)).outcome).toBe('revoked')
    expect((await sessions.findBySecret(handle, 'purge-dead', 10)).outcome).toBe('unknown')
    expect(live.scope).toBe('tenant')
  })

  it('revokes the sessions of a subject one request at a time, so two of them never wait for each other', async () => {
    await open({ subjectId: 'u-queue', secret: 'queue-1' })
    const queued = await handle.transaction(async (tx: any) => {
      const bound = { ...handle, db: tx, transaction: (inner: any) => tx.transaction(inner) }
      expect(await sessions.revokeAllOfSubject(bound, 'u-queue', 'blocked')).toBe(1)
      const { rows } = await tx.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`)
      return rows[0].n
    })
    expect(queued).toBe(1)
  })
})

// One connection has nobody to wait for: PGlite cannot show this one.
const onAServer = DATABASE_URL ? describe : describe.skip
onAServer('database/managers · the purge of sessions beside other writers, on Postgres (needs DATABASE_URL)', function () {
  this.timeout(30_000)
  let server: Migrated
  before(async () => {
    server = await migratedPostgres({ control: 'test_purge_ctl', tenant: 'test_purge_acme' })
  })
  after(async () => await server?.close())

  it('leaves a row somebody is writing to the next purge, instead of waiting for it', async () => {
    const raw: any = server.raw
    const past = new Date(Date.now() - 1000)
    const sids = [uuidv7(), uuidv7()]
    for (const sid of sids) {
      const row = { sid, subjectId: 'u-1', scope: 'tenant' as const, secret: sid, idleExpiresAt: past, absoluteExpiresAt: past }
      await sessions.openSession(raw, row)
    }
    await raw.transaction(async (tx: any) => {
      const session = raw.tables.session
      await tx.select().from(session).where(eq(session.sid, sids[0])).for('update')
      expect(await sessions.purgeExpired(raw)).toBe(1)
    })
    expect(await sessions.purgeExpired(raw)).toBe(1)
  })
})
