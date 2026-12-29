/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The limits of a connection, on a server that enforces them. PGlite has none of these: no server
// to cancel a statement, and no second session to hold a lock.
//
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'expect'
import { sql } from 'drizzle-orm'
import { PostgresProvider } from '../../lib/database/adapters/postgres/index.js'
import { createMigrationRunner } from '../../lib/database/migrations/runner.js'
import { unavailable } from '../../lib/util/unavailable.js'

const URL = process.env.DATABASE_URL
const suite = URL ? describe : describe.skip
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const failureOf = async (work: Promise<unknown>): Promise<unknown> =>
  await work.then(
    () => null,
    (error: unknown) => error
  )

suite('database · the limits of a connection, on a server', function () {
  this.timeout(30000)

  let provider: PostgresProvider
  let patient: PostgresProvider
  let control: any
  let other: any

  before(async () => {
    provider = new PostgresProvider({ url: URL, statementTimeoutMs: 300, idleInTransactionTimeoutMs: 300 })
    patient = new PostgresProvider({ url: URL })
    control = provider.control()
    other = patient.control()
    await other.execute(sql.raw('drop schema if exists test_limits cascade'))
    await other.execute(sql.raw('create schema test_limits'))
  })

  after(async () => {
    await other.execute(sql.raw('drop schema if exists test_limits cascade'))
    await provider.shutdown()
    await patient.shutdown()
  })

  it('cancels a statement past its time, and the next one is served', async () => {
    expect(unavailable(await failureOf(control.execute(sql`select pg_sleep(5)`)))?.code).toBe('DATABASE_UNAVAILABLE')
    expect((await control.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }])
  })

  it('gives the work of `maintain` a limit of its own', async () => {
    await provider.maintain(null, async (handle: any) => await handle.execute(sql`select pg_sleep(1)`))
  })

  it('ends a transaction left open, and the process lives', async () => {
    const left = control.transaction(async (tx: any) => {
      await tx.execute(sql`select 1`)
      await pause(2000)
    })
    expect(unavailable(await failureOf(left))?.code).toBe('DATABASE_UNAVAILABLE')
    expect((await control.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }])
  })

  it('fails the work of a connection the server terminates, and opens another', async () => {
    const cut = other.transaction(async (tx: any) => {
      const [{ pid }] = (await tx.execute(sql`select pg_backend_pid() as pid`)).rows
      await control.execute(sql`select pg_terminate_backend(${pid})`)
      await pause(2000)
    })
    expect(unavailable(await failureOf(cut))?.code).toBe('DATABASE_UNAVAILABLE')
    expect((await other.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }])
  })

  it('gives back a connection with every setting as it was: a search_path a function moved, a time limit, the role', async () => {
    const state = async () =>
      (await other.execute(sql`select pg_backend_pid() as pid, current_setting('search_path') as path,
        current_setting('statement_timeout') as time_limit, current_user as role`)).rows[0]
    await other.execute(
      sql.raw(`create function test_limits.enter() returns void language plpgsql as
        $f$ begin execute 'set search' || '_path to test_limits'; end $f$`)
    )
    await pause(50)
    const found = await state()
    await pause(50)
    for (const text of ['select test_limits.enter()', "set statement_timeout = '1234ms'", 'set role pg_monitor']) {
      await other.execute(sql.raw(text))
      await pause(50)
      expect([text, await state()]).toEqual([text, found])
      await pause(50)
    }
  })

  it('stops a migration that waits for a table in use, and applies it once the table is free', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'volcanic-limits-'))
    const before = process.env.MIGRATION_LOCK_TIMEOUT_MS
    process.env.MIGRATION_LOCK_TIMEOUT_MS = '200'
    try {
      const ledger =
        'CREATE TABLE "migration" ("id" text PRIMARY KEY NOT NULL, "set" text NOT NULL, "name" text NOT NULL, "hash" text NOT NULL, "applied_at" timestamp with time zone DEFAULT now() NOT NULL);'
      fs.writeFileSync(path.join(folder, '0000_initial.sql'), `${ledger}\n--> statement-breakpoint\nCREATE TABLE "widget" ("id" text PRIMARY KEY);`)
      fs.writeFileSync(path.join(folder, '0001_more.sql'), 'ALTER TABLE "widget" ADD COLUMN "name" text;')
      const container = { locator: 'test_limits' }
      const runner = createMigrationRunner(async () => ({ handle: other, locator: 'test_limits' }), { tenant: { name: 'tenant', folders: [folder] } })
      await runner.apply({ ...container, tenantId: 'id-limits' } as any, '0000_initial')

      await other.transaction(async (tx: any) => {
        await tx.execute(sql.raw('lock table test_limits.widget in access share mode'))
        await expect(runner.apply({ ...container, tenantId: 'id-limits' } as any)).rejects.toMatchObject({ code: 'MIGRATION_BLOCKED' })
      })
      expect(await runner.apply({ ...container, tenantId: 'id-limits' } as any)).toBe('0001_more')
    } finally {
      if (before === undefined) delete process.env.MIGRATION_LOCK_TIMEOUT_MS
      else process.env.MIGRATION_LOCK_TIMEOUT_MS = before
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })
})
