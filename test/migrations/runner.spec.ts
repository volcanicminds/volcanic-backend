/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The migration engine, against a real Postgres.
//
// What is worth testing here is not "the SQL runs" but the four properties that make a fleet
// of containers survivable: the same unqualified file lands in a different schema each time,
// a failure halfway leaves the successful part applied so the next run resumes, an edited
// migration is caught instead of silently skipped, and nothing is left on the connection
// afterwards, although migrations are the one path allowed to name a schema at all.
//
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'expect'
import { sql } from 'drizzle-orm'
import { openPglite, PostgresProvider } from '../../lib/database/adapters/postgres/index.js'
import { handleOn } from '../db/fixtures/handleOn.js'
import { createMigrationRunner, loadSet, MigrationMismatchError } from '../../lib/database/migrations/runner.js'
import { readMigrations, statementsOf } from '../../lib/database/migrations/files.js'

;(global as any).log = {}

const URL = process.env.DATABASE_URL
const suite = URL ? describe : describe.skip

/** A migration set on disk, written per test so the content is visible next to the assertion. */
function folderWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-migrations-'))
  for (const [name, sqlText] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), sqlText)
  }
  return dir
}

/**
 * The machine `code` of a rejection.
 *
 * Asserted alongside the class because they are not the same promise: the class name is
 * internal and a consumer never sees it, while the code travels in the response body and is
 * what a client branches on. A test that pins only the class lets the contract change silently.
 */
const codeOfRejection = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (e: any) {
    return e?.code ?? 'NO_CODE'
  }
  return 'NO_ERROR'
}

describe('migrations · the format (T-5.1)', () => {
  it('orders by file name, and carries a checksum', () => {
    const dir = folderWith({
      '0001_first.sql': 'create table a (id text);',
      '0000_zeroth.sql': 'create table b (id text);',
      'notes.md': 'ignored'
    })
    const files = readMigrations(dir)

    // The order is the directory, not an index file that can disagree with it.
    expect(files.map((f) => f.name)).toEqual(['0000_zeroth', '0001_first'])
    expect(files[0].hash).toMatch(/^[0-9a-f]{64}$/)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('splits on the breakpoint drizzle-kit writes, and tolerates a file without one', () => {
    const dir = folderWith({
      '0000_two.sql': 'create table a (id text);\n--> statement-breakpoint\ncreate table b (id text);\n',
      '0001_one.sql': 'create table c (id text);'
    })
    const [two, one] = readMigrations(dir)
    expect(statementsOf(two).length).toBe(2)
    expect(statementsOf(one).length).toBe(1)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('does not read an unreachable database as an empty one', async () => {
    const dir = folderWith({ '0000_init.sql': 'select 1;' })
    const unreachable = createMigrationRunner(
      async () => ({
        handle: {
          execute: async () => {
            throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:55432'), { code: 'ECONNREFUSED' })
          },
          transaction: async () => undefined
        },
        locator: 'public'
      }),
      { control: { name: 'control', folders: [dir] }, tenant: { name: 'tenant', folders: [dir] } }
    )

    // The dangerous shape a migration tool can take is telling a system that HAS migrated
    // that it has not. Only "the table does not exist yet" is an answer; everything else is
    // a failure and travels as one.
    await expect(unreachable.pending({ locator: 'public' })).rejects.toThrow(/ECONNREFUSED/)
    await expect(unreachable.version({ locator: 'public' })).rejects.toThrow(/ECONNREFUSED/)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a set it has no migrations for, instead of applying none and reporting success', async () => {
    // The failure this guards against is not an exception, it is a SUCCESS: a missing set would
    // load zero files, apply zero of them, and answer "done" to a deployment whose tables were
    // never created. The first query then fails somewhere else, saying something unrelated.
    const orphan = createMigrationRunner(
      async () => {
        throw new Error('a container was opened for a set that does not exist')
      },
      { control: { name: 'control', folders: [] } }
    )

    await expect(orphan.apply({ tenantId: 'x', locator: 'tenant_x' })).rejects.toThrow(/No 'tenant' migrations exist/)
    expect(() => orphan.expected({ tenantId: 'x', locator: 'tenant_x' })).toThrow(/npm run db:generate:tenant/)
  })

  it('refuses two migrations with the same name across folders', () => {
    const a = folderWith({ '0000_init.sql': 'select 1;' })
    const b = folderWith({ '0000_init.sql': 'select 2;' })
    // A consumer shadowing a framework migration would be silent, and one of the two would
    // never run.
    expect(() => loadSet({ name: 'control', folders: [a, b] })).toThrow(/Duplicate migration/)
    fs.rmSync(a, { recursive: true, force: true })
    fs.rmSync(b, { recursive: true, force: true })
  })
})

//
// Two folders, on a real database that needs no server: the framework's and the project's, whose
// names were given by two tools that know nothing of each other.
//
describe('migrations · the order across folders', function () {
  this.timeout(30000)

  const LEDGER =
    'CREATE TABLE "migration" ("id" text PRIMARY KEY NOT NULL, "set" text NOT NULL, "name" text NOT NULL, "hash" text NOT NULL, "applied_at" timestamp with time zone DEFAULT now() NOT NULL);'
  const PUBLIC = { locator: 'public' }
  const names = (list: { name: string }[]) => list.map((m) => m.name)

  let provider: PostgresProvider
  let framework: string
  let project: string
  let folders: string[]

  const runnerOn = (list = folders) =>
    createMigrationRunner(async () => ({ handle: provider.control() as any, locator: 'public' }), { control: { name: 'control', folders: list } })

  beforeEach(async () => {
    provider = new PostgresProvider({ pglite: await openPglite() })
    framework = folderWith({ '0000_initial.sql': LEDGER, '0001_users.sql': 'CREATE TABLE "user" ("id" text PRIMARY KEY);' })
    // It sorts before everything the framework ships, and points at one of its tables.
    project = folderWith({ '0000_aaa.sql': 'CREATE TABLE "widget" ("id" text PRIMARY KEY, "owner" text REFERENCES "user"("id"));' })
    folders = [framework, project]
  })

  afterEach(async () => {
    await provider.shutdown()
    for (const dir of [framework, project]) fs.rmSync(dir, { recursive: true, force: true })
  })

  it('runs every file of the framework before the first one of the project', async () => {
    const runner = runnerOn()
    expect(names(await runner.pending(PUBLIC))).toEqual(['0000_initial', '0001_users', '0000_aaa'])
    expect(await runner.apply(PUBLIC)).toBe('0000_aaa')
    expect(await runner.pending(PUBLIC)).toEqual([])
    expect(names(await runner.applied(PUBLIC))).toEqual(['0000_initial', '0001_users', '0000_aaa'])
    expect([runner.expected(PUBLIC), await runner.version(PUBLIC)]).toEqual(['0000_aaa', '0000_aaa'])
  })

  it('finds a file of the framework still to apply under a project whose last name is already there', async () => {
    fs.writeFileSync(path.join(project, '0009_zzz.sql'), 'CREATE TABLE "gadget" ("id" text PRIMARY KEY);')
    await runnerOn().apply(PUBLIC)

    // A release of the framework: a new process, with one more file in its folder.
    fs.writeFileSync(path.join(framework, '0002_more.sql'), 'ALTER TABLE "user" ADD COLUMN "email" text;')
    const updated = runnerOn()
    expect(await updated.version(PUBLIC)).toBe(updated.expected(PUBLIC))
    expect(names(await updated.pending(PUBLIC))).toEqual(['0002_more'])
    await updated.apply(PUBLIC)
    expect(await updated.pending(PUBLIC)).toEqual([])
  })

  it('waits for a table in use no longer than its limit, applies nothing, and says it can be run again', async () => {
    const statements: string[] = []
    let busy = true
    const spying = (tx: any) => ({
      execute: async (query: any) => {
        const text = query.queryChunks.map((chunk: any) => chunk.value ?? '').join('')
        statements.push(text)
        if (busy && /create table "user"/i.test(text)) {
          throw new Error('Failed query', { cause: Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }) })
        }
        return await tx.execute(query)
      }
    })
    const control: any = provider.control()
    const handle: any = Object.assign(Object.create(control), {
      transaction: (fn: any) => control.transaction((tx: any) => fn(spying(tx)))
    })
    const runner = createMigrationRunner(async () => ({ handle, locator: 'public' }), { control: { name: 'control', folders } })

    await expect(runner.apply(PUBLIC)).rejects.toMatchObject({ name: 'MigrationBlockedError', code: 'MIGRATION_BLOCKED' })
    expect(statements.slice(1, 3)).toEqual(['set local statement_timeout = 0', 'set local lock_timeout = 10000'])
    expect(names(await runner.applied(PUBLIC))).toEqual(['0000_initial'])
    busy = false
    expect(await runner.apply(PUBLIC)).toBe('0000_aaa')
  })

  it('stops at a named migration by its place in the order, and refuses a name it does not have', async () => {
    const runner = runnerOn()
    expect(names(await runner.pending(PUBLIC, '0001_users'))).toEqual(['0000_initial', '0001_users'])
    expect(await runner.apply(PUBLIC, '0001_users')).toBe('0001_users')
    expect(names(await runner.pending(PUBLIC))).toEqual(['0000_aaa'])
    expect(await codeOfRejection(runner.apply(PUBLIC, '0005_nothing'))).toBe('MIGRATION_UNKNOWN')
  })

  it('names what another installation applied and this one does not have, by content too', async () => {
    const runner = runnerOn()
    await runner.apply(PUBLIC)
    const applied = await runner.applied(PUBLIC)
    expect(runner.unknown(PUBLIC, applied)).toEqual([])
    expect(runner.unknown(PUBLIC, applied.slice(0, 1))).toEqual([])
    const [first, ...rest] = applied
    expect(runner.unknown(PUBLIC, [{ ...first, hash: 'another' }, ...rest, { name: '0000_theirs', hash: 'x' }])).toEqual([
      '0000_initial',
      '0000_theirs'
    ])
    // What it does not have stays applied: newer code put it there, and this container is not behind.
    expect(await runnerOn([framework]).pending(PUBLIC)).toEqual([])
  })

  it('refuses a file whose content changed, wherever it is', async () => {
    await runnerOn().apply(PUBLIC)
    fs.appendFileSync(path.join(framework, '0001_users.sql'), ' -- edited')
    expect(await codeOfRejection(runnerOn().pending(PUBLIC))).toBe('MIGRATION_CHANGED')
  })

  it('refuses a file that already ran under another name, naming both, and applies nothing of it', async () => {
    fs.writeFileSync(path.join(framework, '0002_seed.sql'), `INSERT INTO "user" ("id") VALUES ('first');`)
    await runnerOn().apply(PUBLIC)
    fs.renameSync(path.join(framework, '0002_seed.sql'), path.join(framework, '0002_first_user.sql'))

    const error: any = await runnerOn()
      .apply(PUBLIC)
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'MIGRATION_RENAMED' })
    expect(error.message).toContain('0002_seed')
    expect(error.message).toContain('0002_first_user')
    expect(await codeOfRejection(runnerOn().pending(PUBLIC))).toBe('MIGRATION_RENAMED')
    expect((await (provider.control() as any).raw.query('select id from "user"')).rows).toEqual([{ id: 'first' }])
  })

  it('takes two files with one content for two migrations, as long as the set has both', async () => {
    const same = `INSERT INTO "note" ("text") VALUES ('again');`
    fs.writeFileSync(path.join(project, '0001_notes.sql'), 'CREATE TABLE "note" ("text" text);')
    fs.writeFileSync(path.join(project, '0002_one.sql'), same)
    await runnerOn().apply(PUBLIC)
    fs.writeFileSync(path.join(project, '0003_two.sql'), same)
    expect(await runnerOn().apply(PUBLIC)).toBe('0003_two')
    expect((await (provider.control() as any).raw.query('select text from note')).rows.length).toBe(2)
  })

  it('refuses a file that opens or ends a transaction before anything runs, and says which', async () => {
    const words = ['BEGIN', 'start  transaction', 'commit', 'END', 'rollback', 'abort work', "prepare transaction 'x'"]
    for (const text of words) {
      fs.writeFileSync(path.join(project, '0001_own.sql'), `CREATE TABLE "gadget" ("id" text); /* x */ ${text};`)
      const error: any = await runnerOn()
        .apply(PUBLIC)
        .catch((e: unknown) => e)
      expect([text, error.code]).toEqual([text, 'MIGRATION_TRANSACTION'])
      expect(error.message).toContain('0001_own')
      // The files before it are fine, and did not run.
      const { rows } = await (provider.control() as any).raw.query(`select to_regclass('public.migration') as ledger`)
      expect(rows).toEqual([{ ledger: null }])
    }
  })

  it('takes a savepoint, and the same words in a comment, a string, a name or the code of a function', async () => {
    const statements = [
      '-- commit;\nSAVEPOINT a',
      'ROLLBACK TO SAVEPOINT a',
      'ROLLBACK WORK TO a',
      `CREATE TABLE "commit" ("end" text DEFAULT 'x; commit; y') /* ; rollback; */`,
      'DO $$ BEGIN PERFORM 1; END $$',
      'CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END'
    ]
    fs.writeFileSync(path.join(project, '0001_fine.sql'), statements.join(';\n--> statement-breakpoint\n'))
    expect(await runnerOn().apply(PUBLIC)).toBe('0001_fine')
  })

  it('writes what it applied in the container, whatever a file does to the search_path', async () => {
    await (provider.control() as any).raw.query('create schema elsewhere')
    fs.writeFileSync(path.join(project, '0001_moves.sql'), 'SET LOCAL search_path TO elsewhere;')
    expect(await runnerOn().apply(PUBLIC)).toBe('0001_moves')
    expect(names(await runnerOn().applied(PUBLIC))).toContain('0001_moves')
  })

  it('reads the files once, however many times it is asked', async () => {
    const runner = runnerOn()
    await runner.apply(PUBLIC)
    for (const dir of [framework, project]) fs.rmSync(dir, { recursive: true, force: true })
    for (let i = 0; i < 3; i++) expect(await runner.pending(PUBLIC)).toEqual([])
    expect(runner.expected(PUBLIC)).toBe('0000_aaa')
  })
})

suite('migrations · applying a set (T-5.1)', function () {
  this.timeout(30000)

  let provider: PostgresProvider
  const ACME = 'test_mig_acme'
  const GLOBEX = 'test_mig_globex'
  let dir: string

  const SET = () => ({ control: { name: 'control', folders: [dir] }, tenant: { name: 'tenant', folders: [dir] } })

  const runnerOn = () =>
    createMigrationRunner(async (container) => {
      const handle: any = container.tenantId
        ? await handleOn(provider, container.locator, container.tenantId)
        : provider.control()
      return { handle, locator: container.locator }
    }, SET())

  before(async () => {
    provider = new PostgresProvider({ url: URL, schema: 'public', poolMax: 1 })
    for (const schema of [ACME, GLOBEX]) {
      await provider.dropSchema(schema)
      await provider.createSchema(schema)
    }
    dir = folderWith({
      '0000_init.sql':
        'CREATE TABLE "migration" ("id" text PRIMARY KEY NOT NULL, "set" text NOT NULL, "name" text NOT NULL, "hash" text NOT NULL, "applied_at" timestamp with time zone DEFAULT now() NOT NULL);\n' +
        '--> statement-breakpoint\n' +
        'CREATE TABLE "widget" ("id" text PRIMARY KEY NOT NULL, "tag" text);',
      '0001_add_note.sql': 'ALTER TABLE "widget" ADD COLUMN "note" text;'
    })
  })

  after(async () => {
    await provider.dropSchema(ACME)
    await provider.dropSchema(GLOBEX)
    await provider.shutdown()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('puts the same unqualified file into a different container each time', async () => {
    const runner = runnerOn()
    expect((await runner.pending({ tenantId: 'a', locator: ACME })).map((m) => m.name)).toEqual([
      '0000_init',
      '0001_add_note'
    ])

    expect(await runner.apply({ tenantId: 'a', locator: ACME })).toBe('0001_add_note')
    expect(await runner.apply({ tenantId: 'b', locator: GLOBEX })).toBe('0001_add_note')

    const control: any = provider.control()
    // Two schemas, one set of files, and neither container knows about the other.
    for (const schema of [ACME, GLOBEX]) {
      const cols: any = await control.execute(
        sql.raw(`select column_name from information_schema.columns where table_schema = '${schema}' and table_name = 'widget'`)
      )
      expect(cols.rows.map((r: any) => r.column_name).sort()).toEqual(['id', 'note', 'tag'])
    }
  })

  it('leaves nothing on the connection, though it is the one path allowed to name a schema', async () => {
    const control: any = provider.control()
    // The SET LOCAL of the migration is undone by its own commit, by definition of the
    // statement: the one path allowed to name a schema still leaves the connection clean.
    const path$ = await control.execute(sql`select current_setting('search_path') as sp`)
    expect(path$.rows[0].sp).toBe('public')
  })

  it('records what it applied, inside the container', async () => {
    const runner = runnerOn()
    expect(await runner.version({ tenantId: 'a', locator: ACME })).toBe('0001_add_note')

    const control: any = provider.control()
    const rows: any = await control.execute(sql.raw(`select "set", "name" from "${ACME}".migration order by name`))
    expect(rows.rows.map((r: any) => r.name)).toEqual(['0000_init', '0001_add_note'])
    expect(rows.rows.every((r: any) => r.set === 'tenant')).toBe(true)
  })

  it('is a no-op the second time, and resumable rather than repeated', async () => {
    const runner = runnerOn()
    expect(await runner.pending({ tenantId: 'a', locator: ACME })).toEqual([])
    // Applying twice would fail on the CREATE TABLE if the record had not been written in
    // the same transaction as the change.
    expect(await runner.apply({ tenantId: 'a', locator: ACME })).toBe('0001_add_note')
  })

  it('stops at the version it was asked for', async () => {
    const THIRD = 'test_mig_third'
    await provider.dropSchema(THIRD)
    await provider.createSchema(THIRD)

    const runner = runnerOn()
    expect(await runner.apply({ tenantId: 'c', locator: THIRD }, '0000_init')).toBe('0000_init')
    expect((await runner.pending({ tenantId: 'c', locator: THIRD })).map((m) => m.name)).toEqual(['0001_add_note'])
    await provider.dropSchema(THIRD)
  })

  it('refuses a migration that changed after it ran', async () => {
    fs.writeFileSync(path.join(dir, '0001_add_note.sql'), 'ALTER TABLE "widget" ADD COLUMN "other" text;')
    const runner = runnerOn()

    // The container and the repository disagree about what happened. Skipping it would leave
    // a schema nobody can reason about; the answer is to stop.
    await expect(runner.pending({ tenantId: 'a', locator: ACME })).rejects.toThrow(MigrationMismatchError)
    expect(await codeOfRejection(runner.pending({ tenantId: 'a', locator: ACME }))).toBe('MIGRATION_CHANGED')
    fs.writeFileSync(path.join(dir, '0001_add_note.sql'), 'ALTER TABLE "widget" ADD COLUMN "note" text;')
  })

  it('leaves the successful part applied when one migration fails', async () => {
    const BROKEN = 'test_mig_broken'
    await provider.dropSchema(BROKEN)
    await provider.createSchema(BROKEN)

    const broken = folderWith({
      '0000_init.sql':
        'CREATE TABLE "migration" ("id" text PRIMARY KEY NOT NULL, "set" text NOT NULL, "name" text NOT NULL, "hash" text NOT NULL, "applied_at" timestamp with time zone DEFAULT now() NOT NULL);\n' +
        '--> statement-breakpoint\n' +
        'CREATE TABLE "widget" ("id" text PRIMARY KEY NOT NULL);',
      '0001_bad.sql': 'ALTER TABLE "nothing_here" ADD COLUMN "x" text;'
    })

    const runner = createMigrationRunner(
      async (container) => ({
        handle: await handleOn(provider, container.locator, container.tenantId as string),
        locator: container.locator
      }),
      { tenant: { name: 'tenant', folders: [broken] }, control: { name: 'control', folders: [broken] } }
    )

    await expect(runner.apply({ tenantId: 'x', locator: BROKEN })).rejects.toThrow()
    // One transaction per migration, not one for the set: on a fleet of a thousand
    // containers, "start over" means "never finish".
    expect(await runner.version({ tenantId: 'x', locator: BROKEN })).toBe('0000_init')

    await provider.dropSchema(BROKEN)
    fs.rmSync(broken, { recursive: true, force: true })
  })
})
