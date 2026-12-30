/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The tenant context leaves nothing on the connection.
//
// The verification is a POOL DOUBLE that records every statement the data layer emits, so the
// claim under test is not "the code looks right" but "these are the statements, and none of them
// writes session state".
// No database is involved, which is why this suite runs everywhere. The real-Postgres
// half of the proof lives in postgres.spec.ts and in the isolation bench. The PGlite block
// opens a database, inside the process, so it runs everywhere too.
//
// The risk is not a missing reset: it is that a reset is needed at all. These tests state the
// property that removes the need.
//
import { expect } from 'expect'
import { sql } from 'drizzle-orm'
import { PostgresProvider, openPglite, type PgliteDb } from '../../lib/database/adapters/postgres/index.js'
import {
  assertNoSessionState,
  assertNoTransactionControl,
  guardPool,
  queryTextOf,
  SessionStateError
} from '../../lib/database/adapters/postgres/guard.js'
import { RESET } from '../../lib/database/adapters/postgres/lend.js'
import { RequestLeases } from '../../lib/database/leases.js'

const EMPTY = { rows: [], rowCount: 0, command: 'SELECT', fields: [], oid: 0 }

/** Named `...Pool` on purpose: drizzle decides to open a real transaction by that name. */
class RecordingPool {
  readonly statements: string[] = []
  readonly released: boolean[] = []

  async query(config: any, _values?: any) {
    this.statements.push(queryTextOf(config))
    return EMPTY
  }

  /** One client object, handed out again on every checkout: that is what a pool does. */
  private readonly client = {
    query: async (config: any, _values?: any) => {
      this.statements.push(queryTextOf(config))
      return EMPTY
    },
    release: () => {
      this.released.push(true)
    },
    on: () => undefined,
    off: () => undefined
  }

  async connect() {
    return this.client
  }

  async end() {}
}

const providerOn = (pool: RecordingPool) => new PostgresProvider({ pool: pool as any, schema: 'public' })
const scopeOf = (id: string) => ({ requestId: id })

/**
 * The guard throws at the driver, and drizzle wraps whatever the driver throws. Walking the
 * cause chain is the difference between "the query failed" and "the framework refused it",
 * which is the only one of the two worth asserting.
 */
async function refused(run: () => Promise<unknown>): Promise<SessionStateError> {
  try {
    await run()
  } catch (e: any) {
    for (let err = e; err; err = err.cause) if (err instanceof SessionStateError) return err
    throw new Error(`expected the statement to be refused by the guard, got: ${e?.message}`, { cause: e })
  }
  throw new Error('expected the statement to be refused, it went through')
}

describe('database · session state (T-3.1)', () => {
  describe('the rule', () => {
    it('refuses a session search_path, in every spelling', () => {
      expect(() => assertNoSessionState('set search_path to tenant_acme', false)).toThrow(SessionStateError)
      expect(() => assertNoSessionState('SET SESSION search_path TO tenant_acme', false)).toThrow(SessionStateError)
      expect(() => assertNoSessionState('select 1; set search_path to public', false)).toThrow(SessionStateError)
      // Outside a transaction Postgres discards SET LOCAL: a statement that does nothing
      // is a belief about the code that is wrong, so it is refused rather than tolerated.
      expect(() => assertNoSessionState('set local search_path to tenant_acme', false)).toThrow(SessionStateError)
    })

    it('allows SET LOCAL inside a transaction, and only that', () => {
      expect(() => assertNoSessionState('set local search_path to tenant_acme', true)).not.toThrow()
      expect(() => assertNoSessionState('set search_path to tenant_acme', true)).toThrow(SessionStateError)
    })

    it('refuses the other names of the same setting, and a comment between two words', () => {
      const spellings = [
        "set schema 'tenant_acme'",
        "select 1; set session schema 'tenant_acme'",
        "select set_config('search_path', 'tenant_acme', false)",
        "select pg_catalog.set_config( 'search_path' , 'tenant_acme', $1)",
        'set /* x */ search_path to tenant_acme',
        'set -- x\n search_path to tenant_acme',
        'set /* a /* nested */ one */ session search_path to tenant_acme',
        'set "search_path" to tenant_acme',
        "select '/*'; set search_path to tenant_acme; select '*/'",
        'do $$ begin set search_path to tenant_acme; end $$',
        'do $a$ begin execute $b$ set search_path to tenant_acme $b$; end $a$',
        `select "set_config"('search_path', 'tenant_acme', false)`,
        "select set_config(E'search\\x5fpath', 'tenant_acme', false)",
        "select set_config(setting_name => 'search_path', new_value => 'tenant_acme', is_local => false)",
        'set U&"search\\005fpath" to tenant_acme',
        "alter role app set search_path = 'tenant_acme'"
      ]
      for (const inTransaction of [false, true]) {
        for (const text of spellings) expect(() => assertNoSessionState(text, inTransaction)).toThrow(SessionStateError)
      }
    })

    it('allows in a transaction what the transaction undoes, whatever its spelling, and nothing beside it', () => {
      const local = ["set local schema 'acme'", "select set_config('search_path', 'a, b', true)", 'set local /* x */ search_path to acme']
      for (const text of local) {
        expect(() => assertNoSessionState(text, true)).not.toThrow()
        expect(() => assertNoSessionState(text, false)).toThrow(SessionStateError)
        expect(() => assertNoSessionState(`${text}; set search_path to globex`, true)).toThrow(SessionStateError)
      }
    })

    it('refuses a set_config that does not write down which setting it sets, unless the transaction undoes it', () => {
      const named = ['$1', "'search' || '_path'", 'lower($1)', '(select name from setting)', 'k', '$$search_path$$', "coalesce($1, 'a')"]
      for (const name of named) {
        const call = (isLocal: string) => `select set_config(${name}, 'tenant_acme', ${isLocal})`
        for (const isLocal of ['false', '$2', 'true and false', "'true'"]) {
          expect(() => assertNoSessionState(call(isLocal), false)).toThrow(SessionStateError)
          expect(() => assertNoSessionState(call(isLocal), true)).toThrow(SessionStateError)
        }
        expect(() => assertNoSessionState(call('true'), false)).toThrow(SessionStateError)
        expect(() => assertNoSessionState(call('true'), true)).not.toThrow()
      }
      // One call inside another: each is judged by its own arguments.
      const nested = "select set_config('app.tenant', set_config($1, 'x', false), true)"
      expect(() => assertNoSessionState(nested, true)).toThrow(SessionStateError)
      // Written where a row is, it runs all the same.
      expect(() => assertNoSessionState('update widget set tag = set_config($1, $2, false)', false)).toThrow(SessionStateError)
      for (const isLocal of ['true', 'false']) {
        expect(() => assertNoSessionState(`select set_config('app.tenant', $1, ${isLocal})`, false)).not.toThrow()
      }
    })

    it('reads the code of a function as code that runs in a transaction', () => {
      const body = (code: string) => `create function f() returns void language plpgsql as $f$ begin ${code} end $f$`
      expect(() => assertNoSessionState(body('set local search_path to acme;'), false)).not.toThrow()
      expect(() => assertNoSessionState(body("perform set_config('search_path', 'acme', true);"), false)).not.toThrow()
      expect(() => assertNoSessionState(body('set search_path to acme;'), true)).toThrow(SessionStateError)
      expect(() => assertNoSessionState(body("perform set_config('search_path', 'acme', false);"), true)).toThrow(SessionStateError)
    })

    it('refuses what it cannot read to the end, and says why', () => {
      const nested = (depth: number) => {
        let text = 'select 1 -- search_path'
        for (let i = 0; i < depth; i++) text = `do $t${i}$ ${text} $t${i}$`
        return text
      }
      expect(() => assertNoSessionState(nested(8), true)).not.toThrow()
      expect(() => assertNoSessionState(nested(9), true)).toThrow(/inside one another/)
    })

    it('takes no longer than the length of a text asks for, whatever the text', () => {
      const times = (piece: string, size: number) => piece.repeat(Math.ceil(size / piece.length))
      const hostile: Record<string, (size: number) => string> = {
        'nested tags': (size) => {
          let text = ''
          for (let i = 0; text.length < size; i++) text += `$t${i}$ `
          return text
        },
        'open tags': (size) => times('$a$ $b$ ', size),
        'open comments': (size) => times('/*', size),
        'open quotes': (size) => times(`' " `, size),
        'open strings with escapes': (size) => times(`e'\\' `, size),
        statements: (size) => times('set ;', size),
        'words before a set': (size) => times('set session ', size),
        'open calls': (size) => times('set_config(', size),
        'open brackets': (size) => times('(', size),
        spaces: (size) => `set${times(' ', size)}x`,
        'a long word': (size) => times('a', size),
        functions: (size) => times('create function f() ', size)
      }
      for (const [name, build] of Object.entries(hostile)) {
        for (const kilobytes of [16, 64, 256]) {
          const text = `search_path ${build(kilobytes * 1024)}`
          for (const judge of [() => assertNoSessionState(text, false), () => assertNoTransactionControl(`end_ ${text} commit`)]) {
            const started = performance.now()
            try {
              judge()
            } catch (error) {
              expect(error).toBeInstanceOf(SessionStateError)
            }
            const took = performance.now() - started
            expect([name, kilobytes, took < 100 ? 'in time' : `${Math.round(took)} ms`]).toEqual([name, kilobytes, 'in time'])
          }
        }
      }
    })

    it('lets through what only looks like it', () => {
      const harmless = [
        "insert into note (body) values ('how to set search_path to acme')",
        "select 'set search_path to acme; select set_config(''search_path'', ''x'', false)'",
        "insert into note (body) values ($$ set search_path to acme $$)",
        'select "set search_path", "schema" from note',
        'update plan set search_path = $1 where id = $2',
        'insert into plan (id) values ($1) on conflict (id) do update set search_path = excluded.search_path',
        'merge into plan p using next n on p.id = n.id when matched then update set search_path = n.search_path',
        'with moved as (update plan set schema = $1 returning id) select * from moved',
        "comment on table plan is 'set search_path to acme'",
        'grant execute on function set_config(text, text, boolean) to app',
        'reset search_path',
        'show search_path',
        'alter table widget set schema archive',
        'update plan set schema = $1 where id = $2',
        "select 'a comment /* in a string'",
        '-- set search_path to acme\nselect 1',
        'create function f() returns int language sql set search_path = acme as $$ select 1 $$',
        'create or replace function f() returns int language sql as $$ select 1; $$ set search_path = acme',
        'alter function f() set search_path = acme'
      ]
      for (const text of harmless) expect(() => assertNoSessionState(text, false)).not.toThrow()
    })

    it('does not fire on a name that merely contains the words', () => {
      expect(() => assertNoSessionState('select * from settings where key = $1', false)).not.toThrow()
      expect(() => assertNoSessionState('insert into search_path_audit (v) values ($1)', false)).not.toThrow()
    })
  })

  describe('what the data layer actually emits', () => {
    it('reads a container without writing anything to the connection', async () => {
      const pool = new RecordingPool()
      const provider = providerOn(pool)
      const acme: any = await provider.forLocator('tenant_acme', 'acme-id', scopeOf('r1'))
      const globex: any = await provider.forLocator('tenant_globex', 'globex-id', scopeOf('r2'))

      await acme.db.select().from(acme.tables.user)
      await globex.db.select().from(globex.tables.user)
      await (provider.control() as any).db.select().from((provider.control() as any).registry.tenant)

      expect(pool.statements.length).toBe(3)
      // The container is in the SQL, not in the session.
      expect(pool.statements[0]).toContain('"tenant_acme"."user"')
      expect(pool.statements[1]).toContain('"tenant_globex"."user"')
      for (const statement of pool.statements) {
        expect(statement.toLowerCase()).not.toContain('search_path')
      }
    })

    it('refuses raw SQL that would poison the pooled connection', async () => {
      const pool = new RecordingPool()
      const provider = providerOn(pool)
      const acme: any = await provider.forLocator('tenant_acme', 'acme-id', scopeOf('r1'))

      const err = await refused(() => acme.execute(sql.raw('set search_path to tenant_globex')))
      expect(err.code).toBe('DB_SESSION_STATE_FORBIDDEN')
      // Raw SQL on a tenant handle runs inside a transaction that enters the container, so
      // `begin` and the container's own SET LOCAL do reach the wire. What never does is the
      // statement that would point the session at somebody else.
      expect(pool.statements.some((s) => /set local search_path to "tenant_acme"/i.test(s))).toBe(true)
      expect(pool.statements.some((s) => /tenant_globex/i.test(s))).toBe(false)
    })

    it('lets a transaction use SET LOCAL, and still refuses the session form there', async () => {
      const pool = new RecordingPool()
      const provider = providerOn(pool)
      const control: any = provider.control()

      await control.transaction(async (tx: any) => {
        await tx.execute(sql.raw('set local search_path to tenant_acme'))
      })

      expect(pool.statements[0].toLowerCase()).toContain('begin')
      expect(pool.statements[1].toLowerCase()).toContain('set local search_path')
      expect(pool.statements[2].toLowerCase()).toContain('commit')
      await new Promise((resolve) => setImmediate(resolve))
      expect(pool.released.length).toBe(1)

      await refused(() =>
        control.transaction(async (tx: any) => {
          await tx.execute(sql.raw('set search_path to tenant_acme'))
        })
      )
    })

    it('wraps text SQL on a tenant in a transaction that enters the container, and on the control plane in nothing (T-16.2)', async () => {
      const pool = new RecordingPool()
      const provider = providerOn(pool)
      const acme: any = await provider.forLocator('tenant_acme', 'acme-id', scopeOf('r1'))

      await acme.raw.query('select tag from widget where tag = $1', ['ACME'])
      const inside = ['begin', 'set local search_path to "tenant_acme"', 'select tag from widget where tag = $1', 'commit']
      expect(pool.statements).toEqual([...inside, RESET])
      await new Promise((resolve) => setImmediate(resolve))
      expect(pool.released.length).toBe(1)

      pool.statements.length = 0
      await (provider.control() as any).raw.query('select 1')
      expect(pool.statements).toEqual(['select 1', RESET])
      await refused(() => acme.raw.query('set search_path to tenant_globex'))
    })

    it('does not carry a transaction flag over to the next checkout', async () => {
      const pool = new RecordingPool()
      const guarded: any = guardPool(pool as any)

      const first = await guarded.connect()
      await first.query('begin')
      expect(() => first.query('set local search_path to tenant_acme')).not.toThrow()
      first.release()

      // The same object comes back out: if the depth had survived the checkout, the
      // statement below would be allowed and the next request would inherit a container.
      const second = await guarded.connect()
      expect(second).toBe(first)
      expect(() => second.query('set local search_path to tenant_acme')).toThrow(SessionStateError)
    })
  })

  describe('on PGlite, the one session it has (T-14.1)', function () {
    this.timeout(60000)
    let db: PgliteDb
    let provider: PostgresProvider

    before(async () => {
      db = await openPglite()
      provider = new PostgresProvider({ pglite: db })
      const control: any = provider.control()
      await provider.createSchema('tenant_acme')
      await control.execute(sql.raw('create table tenant_acme.widget (tag text)'))
      await control.execute(sql.raw(`insert into tenant_acme.widget (tag) values ('ACME')`))
    })

    after(async () => {
      await provider.shutdown()
    })

    it('refuses session state on the instance and in a transaction, and allows SET LOCAL there', async () => {
      const control: any = provider.control()
      await refused(() => control.execute(sql.raw('set search_path to tenant_acme')))
      // Outside a transaction SET LOCAL has no effect: the code that sends it believes something false.
      await refused(() => control.execute(sql.raw('set local search_path to tenant_acme')))
      // Under Drizzle too, straight on the client: the guard sits on the instance.
      await refused(async () => db.$client.query('set search_path to tenant_acme'))
      await refused(async () => db.$client.exec('set session search_path to tenant_acme'))

      const inside = await control.transaction(async (tx: any) => {
        await tx.execute(sql.raw('set local search_path to tenant_acme'))
        return (await tx.execute(sql.raw('select tag from widget'))).rows
      })
      expect(inside).toEqual([{ tag: 'ACME' }])
      expect((await control.execute(sql.raw('show search_path'))).rows).toEqual([{ search_path: 'public' }])
      await refused(() => control.transaction(async (tx: any) => tx.execute(sql.raw('set search_path to tenant_acme'))))
    })

    it('runs text SQL with bound parameters inside the tenant schema, and leaves the session as it found it (T-16.2)', async () => {
      const acme: any = await provider.forLocator('tenant_acme', 'acme-id', scopeOf('r1'))
      expect((await acme.raw.query('select tag from widget where tag = $1', ['ACME'])).rows).toEqual([{ tag: 'ACME' }])
      expect((await (provider.control() as any).raw.query('show search_path')).rows).toEqual([{ search_path: 'public' }])
      await refused(() => acme.raw.query('set search_path to tenant_acme'))
    })
  })

  describe('a search_path moved where no text shows it', function () {
    this.timeout(60000)
    let provider: PostgresProvider
    let control: any
    const path = async () => (await control.execute(sql.raw('show search_path'))).rows[0].search_path
    const MOVE = 'select hidden.enter()'

    before(async () => {
      provider = new PostgresProvider({ pglite: await openPglite() })
      control = provider.control()
      await control.db.$client.exec(`create schema hidden; create function hidden.enter() returns void language plpgsql as
        $f$ begin execute 'set search' || '_path to hidden'; end $f$; create role reader`)
    })

    after(async () => await provider.shutdown())

    it('is reset after every way of running SQL by hand', async () => {
      const found = await path()
      const ways: Record<string, () => Promise<unknown>> = {
        execute: () => control.execute(sql.raw(MOVE)),
        transaction: () => control.transaction((tx: any) => tx.execute(sql.raw(MOVE))),
        savepoint: () => control.transaction((tx: any) => tx.transaction((inner: any) => inner.execute(sql.raw(MOVE)))),
        raw: () => control.raw.query(MOVE),
        rawTransaction: () => control.raw.transaction((query: any) => query(MOVE))
      }
      for (const [way, run] of Object.entries(ways)) {
        await run()
        expect([way, (await control.db.$client.query('show search_path')).rows[0].search_path]).toEqual([way, found])
      }
    })

    it('is not the only setting put back: a time limit, a setting of the application and the role are too', async () => {
      const client = control.db.$client
      const state = async () =>
        (await client.query(`select current_setting('statement_timeout') as time_limit, current_user as role,
          coalesce(current_setting('app.tenant', true), '') as tenant`)).rows[0]
      const found = await state()
      const left = ["set statement_timeout = '1234ms'", "select set_config('app.tenant', 'acme', false)", 'set role reader']
      const ways: Record<string, (text: string) => Promise<unknown>> = {
        execute: (text) => control.execute(sql.raw(text)),
        transaction: (text) => control.transaction((tx: any) => tx.execute(sql.raw(text))),
        raw: (text) => control.raw.query(text),
        rawTransaction: (text) => control.raw.transaction((query: any) => query(text))
      }
      for (const [way, run] of Object.entries(ways)) {
        for (const text of left) {
          await run(text)
          expect([way, text, await state()]).toEqual([way, text, found])
        }
      }
    })

    it('refuses a transaction opened or closed by a statement sent on its own', async () => {
      const acme: any = await provider.forLocator('hidden', 'hidden-id', scopeOf('r1'))
      const words = ['begin', 'START TRANSACTION', 'commit', 'end', 'rollback', '/* x */ abort', "select 1; prepare transaction 'x'"]
      // Hidden behind what ends where Postgres ends it: a comment at a carriage return, an escaped string at its last part.
      words.push('-- a note\rbegin', "select E'a' -- and\r\n '\\'; '; commit")
      const alone: ((text: string) => Promise<unknown>)[] = [
        (text) => control.execute(sql.raw(text)),
        (text) => control.raw.query(text),
        (text) => acme.execute(sql.raw(text)),
        (text) => acme.raw.query(text)
      ]
      for (const run of alone) {
        for (const text of words) {
          const error = await refused(() => run(text))
          expect(error.message).toContain('transaction()')
        }
      }
      // The same words as a value or a name, and a savepoint, are nothing of the kind.
      await control.execute(sql.raw(`select 'commit; begin' as "end"`))
      await control.raw.query("select 'rollback' as note")
      const { rows } = await control.raw.query("select E'a'\n--\n'\\'; commit; --' as note")
      expect(rows).toEqual([{ note: "a'; commit; --" }])
      await control.transaction(async (tx: any) => {
        for (const text of ['savepoint a', 'rollback to savepoint a']) await tx.execute(sql.raw(text))
      })
      // They end a transaction no connection is in: what refuses this one is the server, which knows none by that name.
      for (const text of ["commit prepared 'x'", "rollback prepared 'x'"]) {
        const error: any = await control.raw.query(text).catch((e: unknown) => e)
        expect([text, error]).toEqual([text, expect.not.objectContaining({ code: 'DB_SESSION_STATE_FORBIDDEN' })])
        expect([text, error]).toEqual([text, expect.any(Error)])
      }
    })

    it('refuses the same words inside a transaction, which goes on in the container it entered', async () => {
      const acme: any = await provider.forLocator('hidden', 'hidden-id', scopeOf('r2'))
      const ways: Record<string, (text: string, then: string) => Promise<any>> = {
        execute: (text, then) =>
          acme.transaction(async (tx: any) => (await refused(() => tx.execute(sql.raw(text))), await tx.execute(sql.raw(then)))),
        savepoint: (text, then) =>
          acme.transaction((tx: any) =>
            tx.transaction(async (inner: any) => (await refused(() => inner.execute(sql.raw(text))), await inner.execute(sql.raw(then))))
          ),
        raw: (text, then) => acme.raw.transaction(async (query: any) => (await refused(() => query(text)), await query(then)))
      }
      for (const [way, run] of Object.entries(ways)) {
        for (const text of ['commit', 'rollback', '-- end\rcommit', 'commit and chain', 'begin']) {
          const { rows } = await run(text, 'select current_schema() as schema')
          expect([way, text, rows]).toEqual([way, text, [{ schema: 'hidden' }]])
        }
      }
    })

    it('asks nothing more of a statement the query builder wrote', async () => {
      const pool = new RecordingPool()
      const plain: any = providerOn(pool).control()
      await plain.db.select().from(plain.tables.user)
      await plain.transaction(async (tx: any) => await tx.select().from(plain.tables.user))
      expect(pool.statements.filter((s) => /search_path|^reset/i.test(s))).toEqual([])
    })
  })

  describe('the single release point', () => {
    it('never evicts a container a live request is holding', async () => {
      const pool = new RecordingPool()
      const provider = new PostgresProvider({ pool: pool as any, schema: 'public', maxOpenContainers: 1 })
      const held = scopeOf('r1')
      const passing: any = scopeOf('r2')

      const acme: any = await provider.forLocator('tenant_acme', 'acme-id', held)
      const globex: any = await provider.forLocator('tenant_globex', 'globex-id', passing)
      // Over the bound with both in use: nothing is dropped. Staying over a cache bound is
      // the cheap failure; closing a container under a running request is not.
      expect((await provider.forLocator('tenant_globex', 'globex-id', passing)).tables.user).toBe(globex.tables.user)

      // r2 ends. Now the bound can be honoured, and it is honoured on the free one.
      await provider.releaseRequestScope(passing)
      expect((await provider.forLocator('tenant_acme', 'acme-id', held)).tables.user).toBe(acme.tables.user)
      expect((await provider.forLocator('tenant_globex', 'globex-id', scopeOf('r3'))).tables.user).not.toBe(
        globex.tables.user
      )
    })

    it('gives a scope back once, whatever calls it', async () => {
      const pool = new RecordingPool()
      const provider = providerOn(pool)
      const scope: any = scopeOf('r1')
      const other: any = scopeOf('r2')

      await provider.forLocator('tenant_acme', 'acme-id', scope)
      await provider.forLocator('tenant_acme', 'acme-id', other)
      await provider.releaseRequestScope(scope)
      // The second call is a no-op: it frees nothing of what another request holds.
      await provider.releaseRequestScope(scope, new Error('client aborted'))
      const inUse = () => (provider as any).leases.inUse('tenant_acme')
      expect(inUse()).toBe(true)
      await provider.releaseRequestScope(other)
      expect(inUse()).toBe(false)
    })

    it('gives a scope back whatever its caller has written on it', async () => {
      const provider = providerOn(new RecordingPool())
      const scope: any = scopeOf('r1')
      await provider.forLocator('tenant_acme', 'acme-id', scope)

      // The mark is the caller's, set before the call: an adapter that read it would keep the lease.
      scope.released = true
      await provider.releaseRequestScope(scope)
      expect((provider as any).leases.inUse('tenant_acme')).toBe(false)

      const unmarked: any = scopeOf('r2')
      await provider.releaseRequestScope(unmarked)
      expect(unmarked).toEqual(scopeOf('r2'))
    })

    it('refuses a container name it has not validated, before it becomes a cache key', async () => {
      const pool = new RecordingPool()
      const provider = providerOn(pool)
      const scope = scopeOf('r1')
      await expect(provider.forLocator('public"; drop schema public cascade --', 'x', scope)).rejects.toThrow('Invalid')
      await expect(provider.forLocator('tenant-acme', 'x', scope)).rejects.toThrow('Invalid')
      await expect(provider.forLocator('tenant_acme', 'x', scope)).resolves.toBeTruthy()
    })
  })

  describe('leases', () => {
    it('counts holders per request, not per call', () => {
      const leases = new RequestLeases()
      const [first, second] = [{ requestId: 'r1' }, { requestId: 'r2' }]
      leases.take(first, 'acme')
      leases.take(first, 'acme')
      leases.take(second, 'acme')
      expect(leases.inUse('acme')).toBe(true)

      leases.release(first)
      expect(leases.inUse('acme')).toBe(true)
      leases.release(second)
      expect(leases.inUse('acme')).toBe(false)
      expect(leases.size).toBe(0)
    })

    it('survives a release that never took anything', () => {
      const leases = new RequestLeases()
      expect(() => leases.release({ requestId: 'ghost' })).not.toThrow()
    })
  })
})
