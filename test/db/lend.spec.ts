/* eslint-disable @typescript-eslint/no-explicit-any */
//
// How a connection is borrowed and given back, on a pool whose clients break when they are told to.
//
import { EventEmitter } from 'node:events'
import { mock } from 'node:test'
import { expect } from 'expect'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { PostgresProvider } from '../../lib/database/adapters/postgres/index.js'
import { DatabaseUnavailableError } from '../../lib/database/adapters/postgres/connectionLoss.js'
import { lend, RESET } from '../../lib/database/adapters/postgres/lend.js'
import { createAuthFlowManager } from '../../lib/database/managers/authFlow.js'
import { keepingLastHolder } from '../../lib/database/managers/lastHolder.js'
import { migratedPglite } from './fixtures/migrated.js'
import { installTracing } from './fixtures/tracing.js'

const textOf = (query: any): string => (typeof query === 'string' ? query : query.text)
const settled = () => new Promise((resolve) => setImmediate(resolve))

/** As `pg` does it: a client is an emitter, and an `error` nobody listens to is thrown. */
class FakeClient extends EventEmitter {
  readonly statements: string[] = []
  /** What each `release` was given: an error takes the client out of the pool. */
  readonly released: unknown[] = []
  answer: (text: string) => Promise<any> = async () => ({ rows: [], rowCount: 0, fields: [] })

  async query(query: any) {
    this.statements.push(textOf(query))
    return await this.answer(textOf(query))
  }
  release(error?: unknown) {
    this.released.push(error)
  }
}

describe('database · a connection lent out', () => {
  let client: FakeClient
  let pool: any
  beforeEach(() => {
    client = new FakeClient()
    pool = { connect: async () => client, query: async (query: any) => await client.query(query), end: async () => undefined }
  })

  it('fails the work at once when the server cuts it, and does not go back to the pool', async () => {
    const cut = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })
    const work = lend(pool, async () => await new Promise(() => undefined))
    await settled()
    client.emit('error', cut)
    await expect(work).rejects.toMatchObject({ statusCode: 503, code: 'DATABASE_UNAVAILABLE', cause: cut })
    expect(client.released).toEqual([cut])
    expect(client.listenerCount('error')).toBe(0)
  })

  it('does so in every way the provider holds one: a transaction, text SQL, text SQL in a transaction', async () => {
    const control: any = new PostgresProvider({ pool, schema: 'public' }).control()
    const hang = () => new Promise<never>(() => undefined)
    const ways: Record<string, () => Promise<unknown>> = {
      transaction: () => control.transaction(hang),
      execute: () => control.execute(sql`select pg_sleep(60)`),
      raw: () => control.raw.query('select pg_sleep(60)'),
      rawTransaction: () => control.raw.transaction(hang)
    }
    for (const [way, run] of Object.entries(ways)) {
      client = new FakeClient()
      client.answer = async (text) => (/pg_sleep/.test(text) ? await hang() : { rows: [], rowCount: 0, fields: [] })
      const work = run().then(
        () => 'done',
        (error) => error
      )
      await settled()
      await settled()
      client.emit('error', new Error('Connection terminated unexpectedly'))
      expect([way, await work]).toEqual([way, expect.any(DatabaseUnavailableError)])
      expect([way, client.released.length, client.released[0] instanceof Error]).toEqual([way, 1, true])
    }
  })

  it('never carries to the server a `commit` written inside a transaction, in any way of writing one', async () => {
    const control: any = new PostgresProvider({ pool, schema: 'public' }).control()
    const ways: Record<string, () => Promise<unknown>> = {
      drizzle: () => control.transaction((tx: any) => tx.execute(sql`commit`)),
      raw: () => control.raw.transaction((query: any) => query('commit'))
    }
    for (const [way, run] of Object.entries(ways)) {
      client = new FakeClient()
      await expect(run()).rejects.toMatchObject({ code: 'DB_SESSION_STATE_FORBIDDEN' })
      expect([way, client.statements.filter((s) => /^(begin|commit|rollback)$/i.test(s))]).toEqual([way, ['begin', 'rollback']])
    }
  })

  it('leaves the pool when its transaction could not be rolled back', async () => {
    const stuck = new Error('current transaction is aborted, commands ignored until end of transaction block')
    client.answer = async (text) => {
      if (/^(rollback|reset)/.test(text)) throw stuck
      return { rows: [], rowCount: 0, fields: [] }
    }
    const control: any = new PostgresProvider({ pool, schema: 'public' }).control()
    await expect(control.transaction(async () => Promise.reject(new Error('the work failed')))).rejects.toThrow()
    expect(client.released).toEqual([stuck])
  })

  it('goes back clean after work that failed on its own, and the caller reads that failure', async () => {
    await expect(lend(pool, async () => Promise.reject(new Error('the work failed')))).rejects.toThrow('the work failed')
    expect(client.statements).toEqual([RESET])
    expect(client.released).toEqual([undefined])
  })

  /** What SQL written by hand may leave on a session, each with the statement that leaves it. */
  const left: Record<string, string> = {
    user: 'set session authorization pg_monitor',
    role: 'set role pg_monitor',
    limit: "set statement_timeout = '1234ms'",
    locks: 'select pg_advisory_lock(7)',
    channels: 'listen news',
    cursors: 'declare c cursor with hold for select 1',
    clean: 'create temporary table scratch (id int)'
  }
  const leavesNothing = async (send: (text: string) => Promise<any>, whats: string[]) => {
    const state = async () =>
      (
        await send(`select session_user::text as "user", current_user::text as role, current_setting('statement_timeout') as "limit",
          (select count(*)::int from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()) as locks,
          (select count(*)::int from pg_listening_channels()) as channels,
          (select count(*)::int from pg_cursors where is_holdable) as cursors, to_regclass('pg_temp.scratch') is null as clean`)
      ).rows[0]
    const found = await state()
    for (const what of whats) {
      await send(left[what])
      expect([what, (await state())[what]]).not.toEqual([what, found[what]])
      await send(RESET)
      expect([what, await state()]).toEqual([what, found])
    }
  }

  it('leaves nothing of who held it: role, settings, locks, subscriptions, cursors, temporary tables', async () => {
    const db = new PGlite()
    try {
      // Without the user: the one PGlite starts with was never authenticated, and it goes back to none.
      const whats = Object.keys(left).filter((what) => what !== 'user')
      await leavesNothing(async (text) => (await db.exec(text)).at(-1), whats)
    } finally {
      await db.close()
    }
  })

  const onServer = process.env.DATABASE_URL ? it : it.skip
  onServer('leaves nothing of who held it on a server, the user included (needs DATABASE_URL)', async () => {
    const { default: pg } = await import('pg')
    const session = new pg.Client({ connectionString: process.env.DATABASE_URL })
    await session.connect()
    try {
      await leavesNothing((text) => session.query(text), Object.keys(left))
    } finally {
      await session.end()
    }
  })

  it('puts the user back before the role, and both before the settings only they may touch', () => {
    expect(RESET).toMatch(/^reset session authorization; reset role; reset all; /)
  })

  it('leaves the pool when the reset is not answered in time, after work that succeeded and work that failed', async () => {
    const works: Record<string, () => Promise<unknown>> = {
      succeeded: async () => 'answer',
      failed: async () => Promise.reject(new Error('the work failed'))
    }
    for (const [how, work] of Object.entries(works)) {
      client = new FakeClient()
      client.answer = async () => await new Promise(() => undefined)
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        const answer = lend(pool, async (loan) => ((loan.handWritten = true), await work())).catch((error) => error.message)
        await settled()
        mock.timers.tick(4999)
        await settled()
        expect([how, client.released]).toEqual([how, []])
        mock.timers.tick(1)
        await settled()
        expect([how, client.released.length, client.released[0] instanceof Error]).toEqual([how, 1, true])
        expect(await answer).toBe(how === 'succeeded' ? 'answer' : 'the work failed')
      } finally {
        mock.timers.reset()
      }
    }
  })

  it('does not make the caller wait for the reset, and goes back only after it', async () => {
    let reset!: () => void
    client.answer = async () => await new Promise((resolve) => (reset = () => resolve({ rows: [] })))
    expect(await lend(pool, async (loan) => ((loan.handWritten = true), 'answer'))).toBe('answer')
    expect(client.released).toEqual([])
    reset()
    await settled()
    expect(client.released).toEqual([undefined])
  })

  it('spends no reset on the locks the managers take in a transaction of theirs', async () => {
    const db = await migratedPglite()
    const tracing = installTracing()
    try {
      const flows = createAuthFlowManager()
      const flow = { flowId: 'f1', secret: 's1' }
      await flows.openFlow(db.tenant, { ...flow, scope: 'tenant', subjectId: 'u1', expiresAt: new Date(Date.now() + 60_000) })
      const send = { secret: flow.secret, method: 'email-otp', code: '1', expiresAt: new Date(Date.now() + 60_000) }
      const limits = { perFlow: 3, perSubject: [{ max: 5, windowSeconds: 900 }] }
      const works = [
        async () => void (await flows.recordChallenge(db.tenant, flow.flowId, { ...send, limits })),
        async () => await keepingLastHolder(db.tenant, 'test', { table: 'user', canSignIn: { blocked: false } }, 'u1', 'admin', async () => undefined)
      ]
      for (const work of works) {
        tracing.reset()
        await work()
        const sent = tracing.spans().map((span) => String(span.attributes['db.query.text']))
        expect(sent.filter((text) => text.includes('pg_advisory_xact_lock')).length).toBe(1)
        expect(sent.filter((text) => /^reset/i.test(text))).toEqual([])
      }
    } finally {
      await tracing.uninstall()
      await db.close()
    }
  })

  it('says the database is not there when no connection can be had, and nothing of its password', async () => {
    const provider = new PostgresProvider({ url: 'postgres://u:n0t-in-any-error@127.0.0.1:1/control' })
    const error: any = await (provider.control() as any).transaction(async () => undefined).catch((e: unknown) => e)
    await provider.shutdown()
    expect(error).toMatchObject({ statusCode: 503, code: 'DATABASE_UNAVAILABLE' })
    expect(String(error.stack) + JSON.stringify(error)).not.toContain('n0t-in-any-error')
  })
})
