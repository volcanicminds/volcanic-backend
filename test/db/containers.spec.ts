/* eslint-disable @typescript-eslint/no-explicit-any */
//
// One database per tenant, without running out of connections.
//
// The measured constraint is the connection and not the ORM: at `max_connections = 100`, a
// hundred and fifty containers each holding one fail with "sorry, too many clients already". So
// what is asserted here is the arithmetic and the LRU, because a design that keeps one pool per
// tenant works in every test and stops working on the day the sales team succeeds.
//
import fs from 'fs'
import os from 'os'
import path from 'path'
import pg from 'pg'
import { expect } from 'expect'
import { PostgresProvider } from '../../lib/database/adapters/postgres/index.js'
import { databaseUrl } from '../../lib/database/containers/connection.js'
import { ExportToolMissingError } from '../../lib/database/containers/export.js'
import { handleOn } from './fixtures/handleOn.js'

;(global as any).log = {}

// Not named `URL`: that shadows the global constructor this file also uses.
const DB_URL = process.env.DATABASE_URL
const suite = DB_URL ? describe : describe.skip

describe('containers · addressing another database (T-7.1)', () => {
  it('swaps the database and keeps everything else', () => {
    expect(databaseUrl('postgres://u:p@host:5432/control', 'tenant_acme')).toBe('postgres://u:p@host:5432/tenant_acme')
  })

  it('is built with the URL parser, not with string surgery', () => {
    // A password with an encoded slash in it is not a reason to connect somewhere else.
    const url = databaseUrl('postgres://u:p%2Fw@host:5432/control', 'tenant_acme')
    expect(new URL(url).pathname).toBe('/tenant_acme')
    expect(new URL(url).hostname).toBe('host')
  })
})

suite('containers · the connection budget (T-7.1)', function () {
  this.timeout(30000)

  const providers: PostgresProvider[] = []
  const track = (p: PostgresProvider) => {
    providers.push(p)
    return p
  }

  after(async () => {
    for (const p of providers) await p.shutdown()
  })

  it('says nothing under the schema strategy, where a container is not a pool', async () => {
    const provider = track(new PostgresProvider({ url: DB_URL, schema: 'public', strategy: 'schema', maxOpenContainers: 5000 }))
    let fatal: string | null = null
    await provider.assertConnectionBudget((m) => (fatal = m))
    // Under `schema` an open container is a set of table objects. There is nothing to budget.
    expect(fatal).toBe(null)
  })

  it('accepts a sizing that fits', async () => {
    const provider = track(
      new PostgresProvider({ url: DB_URL, schema: 'public', strategy: 'container', maxOpenContainers: 20, containerPoolMax: 2 })
    )
    let fatal: string | null = null
    await provider.assertConnectionBudget((m) => (fatal = m))
    expect(fatal).toBe(null)
  })

  it('refuses to start when the pools do not fit, and does the arithmetic out loud', async () => {
    const provider = track(
      new PostgresProvider({ url: DB_URL, schema: 'public', strategy: 'container', maxOpenContainers: 300, containerPoolMax: 4 })
    )
    let fatal: string | null = null
    await provider.assertConnectionBudget((m) => (fatal = m))

    // Discovering this at the two-hundredth tenant means discovering it in production.
    expect(fatal).toMatch(/do not fit/)
    expect(fatal).toMatch(/300 live containers x 4/)
    expect(fatal).toMatch(/maxOpen/)
  })

  it('leaves room for everything else that talks to the server', async () => {
    // `max_connections` includes superuser slots, replication and the operator's own psql. A
    // framework that plans to use all of it plans to be the reason nobody can log in to fix it.
    const provider = track(
      new PostgresProvider({ url: DB_URL, schema: 'public', strategy: 'container', maxOpenContainers: 40, containerPoolMax: 2 })
    )
    let fatal: string | null = null
    await provider.assertConnectionBudget((m) => (fatal = m))
    // 40 x 2 + 10 = 90 against the default 100: it does not fit once the reserve is counted.
    expect(fatal).toMatch(/do not fit/)
  })
})

suite('containers · one database per tenant (T-7.1)', function () {
  this.timeout(60000)

  let control: PostgresProvider
  let provider: PostgresProvider
  const NAMES = ['test_ctr_a', 'test_ctr_b', 'test_ctr_c']

  before(async () => {
    control = new PostgresProvider({ url: DB_URL, schema: 'public' })
    // `CREATE DATABASE` cannot run inside a transaction, so it goes through a plain client.
    const client: any = await (control as any).pool.connect()
    for (const name of NAMES) {
      await client.query(`drop database if exists "${name}"`)
      await client.query(`create database "${name}"`)
    }
    client.release()

    provider = new PostgresProvider({
      url: DB_URL,
      schema: 'public',
      strategy: 'container',
      maxOpenContainers: 2,
      containerPoolMax: 1,
      containerIdleMs: 0
    })
  })

  after(async () => {
    await provider.shutdown()
    const client: any = await (control as any).pool.connect()
    for (const name of NAMES) await client.query(`drop database if exists "${name}"`)
    client.release()
    await control.shutdown()
  })

  it('gives each tenant its own database, with unqualified tables', async () => {
    const a: any = await handleOn(provider, 'test_ctr_a', 'id-a')
    await a.execute('create table widget (tag text)')
    await a.execute("insert into widget (tag) values ('A')")

    const b: any = await handleOn(provider, 'test_ctr_b', 'id-b')
    await b.execute('create table widget (tag text)')
    await b.execute("insert into widget (tag) values ('B')")

    // The container is the database the connection is attached to, so the SQL names no
    // schema: qualifying would name one that does not exist there.
    expect((await a.execute('select tag from widget')).rows[0].tag).toBe('A')
    expect((await b.execute('select tag from widget')).rows[0].tag).toBe('B')
    expect(a.db).not.toBe(b.db)
  })

  it('closes the least recently used container when the bound is reached', async () => {
    const live = () => (provider as any).openContainers.size

    await handleOn(provider, 'test_ctr_a', 'id-a')
    await handleOn(provider, 'test_ctr_b', 'id-b')
    expect(live()).toBe(2)

    await handleOn(provider, 'test_ctr_c', 'id-c')
    // Twenty live containers serving three hundred tenants is the shape. One pool per tenant
    // is the shape that stops working when there are enough tenants to matter.
    expect(live()).toBe(2)
    expect([...(provider as any).openContainers.keys()]).not.toContain('test_ctr_a')
  })

  it('closes a container nobody has touched, without waiting for a new one', async () => {
    const idle = new PostgresProvider({
      url: DB_URL,
      schema: 'public',
      strategy: 'container',
      maxOpenContainers: 10,
      containerPoolMax: 1,
      containerIdleMs: 60_000
    })
    try {
      await handleOn(idle, 'test_ctr_a', 'id-a')
      await handleOn(idle, 'test_ctr_b', 'id-b')
      expect((idle as any).openContainers.size).toBe(2)

      // An idle pool is connections held for nothing, and connections are the resource the
      // whole bound exists to protect.
      const closed = await idle.closeIdleContainers(Date.now() + 120_000)
      expect(closed.sort()).toEqual(['test_ctr_a', 'test_ctr_b'])
      expect((idle as any).openContainers.size).toBe(0)
    } finally {
      await idle.shutdown()
    }
  })

  it('never closes a container a request is holding', async () => {
    const held = { requestId: 'r1' }
    await provider.forLocator('test_ctr_a', 'id-a', held)
    await handleOn(provider, 'test_ctr_b', 'id-b')
    await handleOn(provider, 'test_ctr_c', 'id-c')

    // Closing a pool under a running query costs the request: the free one gives its place.
    expect([...(provider as any).openContainers.keys()]).toContain('test_ctr_a')
    await provider.releaseRequestScope(held as never)
  })
})

suite('containers · the lifecycle of a database per tenant (T-16.1)', function () {
  this.timeout(60000)

  const TENANT: any = { id: 'id-life', slug: 'life', locator: 'test_ctr_life', status: 'active', schemaVersion: null }
  const CONTROL_ROW = 'CONTROL PLANE ROW'
  // From outside the provider: what is on the server, not what the provider believes.
  let outside: pg.Pool
  let provider: PostgresProvider
  let dir: string

  const databaseExists = async () =>
    (await outside.query('select 1 from pg_database where datname = $1', [TENANT.locator])).rows.length === 1
  const live = () => [...(provider as any).openContainers.keys()]

  before(async () => {
    outside = new pg.Pool({ connectionString: DB_URL, max: 2 })
    await outside.query(`drop database if exists "${TENANT.locator}" with (force)`)
    await outside.query('create table if not exists public.test_ctr_life_control (tag text)')
    await outside.query('insert into public.test_ctr_life_control (tag) values ($1)', [CONTROL_ROW])
    provider = new PostgresProvider({
      url: DB_URL,
      schema: 'public',
      strategy: 'container',
      maxOpenContainers: 2,
      containerPoolMax: 1,
      containerIdleMs: 0
    })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-export-ctr-'))
  })

  after(async () => {
    await provider.shutdown()
    await outside.query(`drop database if exists "${TENANT.locator}" with (force)`)
    await outside.query('drop table if exists public.test_ctr_life_control')
    await outside.end()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('creates a database, and no schema in the control one', async () => {
    expect(await provider.createContainer(TENANT)).toBe(true)
    expect(await databaseExists()).toBe(true)
    const schemas = await outside.query('select 1 from information_schema.schemata where schema_name = $1', [TENANT.locator])
    expect(schemas.rows).toEqual([])
  })

  it('refuses a database that is already there, instead of adopting it (T-16.4)', async () => {
    // What is inside a database nobody provisioned is not known: it is not handed to a tenant.
    expect(await provider.createContainer(TENANT)).toBe(false)
    expect(await databaseExists()).toBe(true)
  })

  it('refuses a schema that is already there too, and leaves what is in it (T-16.4)', async () => {
    const schemas = new PostgresProvider({ url: DB_URL, schema: 'public', strategy: 'schema' })
    const taken: any = { ...TENANT, locator: 'test_ctr_taken' }
    try {
      await outside.query(`drop schema if exists "${taken.locator}" cascade`)
      expect(await schemas.createContainer(taken)).toBe(true)
      await outside.query(`create table "${taken.locator}".kept (tag text)`)
      await outside.query(`insert into "${taken.locator}".kept (tag) values ('still here')`)

      expect(await schemas.createContainer(taken)).toBe(false)
      expect((await outside.query(`select tag from "${taken.locator}".kept`)).rows).toEqual([{ tag: 'still here' }])
    } finally {
      await outside.query(`drop schema if exists "${taken.locator}" cascade`)
      await schemas.shutdown()
    }
  })

  it('counts the rows of the tenant tables and sizes its database', async () => {
    const handle: any = await handleOn(provider, TENANT.locator, TENANT.id)
    await handle.execute('create table widget (id text primary key, tag text)')
    await handle.execute("insert into widget (id, tag) values ('w1', 'LIFE PRIVATE ROW'), ('w2', 'other')")

    const preview = await provider.inspectContainer(TENANT)
    expect(preview.rowCounts).toEqual({ widget: 2 })
    expect(preview.sizeBytes).toBeGreaterThan(0)
  })

  let exported: any
  it('exports the whole database of the tenant, and nothing of the control one', async function () {
    const handle: any = await handleOn(provider, TENANT.locator, TENANT.id)
    await handle.execute('create table "user" (id text primary key, password text not null, is_founder boolean, deleted_at timestamptz, created_at timestamptz default now())')
    await handle.execute('create table token (id text primary key)')
    await handle.execute(`insert into "user" (id, password, is_founder) values ('u-life', '$2b$10$LIFEHASH', true)`)
    try {
      exported = await provider.exportContainer(TENANT, { target: path.join(dir, 'tenant.sql'), schemaVersion: '0001_init' })
    } catch (e) {
      if (e instanceof ExportToolMissingError) return this.skip() // no pg_dump as recent as the server
      throw e
    }
    const dump = fs.readFileSync(exported.path, 'utf8')
    expect(dump).toContain('LIFE PRIVATE ROW')
    expect(dump).not.toContain(CONTROL_ROW)
    expect(dump).not.toContain('LIFEHASH')
    // A database names no schema of its own: the dump loads into the `public` of the next one.
    // For the same reason no function of it can be tied to the name of the database.
    expect(exported).toMatchObject({ schemaVersion: '0001_init', schema: null, rowCounts: { widget: 2, user: 1, token: 0 }, boundFunctions: [] })
  })

  it('restores the dump into a new database, and drops nothing it did not make', async function () {
    if (!exported) return this.skip()
    const back = 'test_ctr_life_back'
    try {
      const renew = await provider.restoreContainer(back, { dump: exported.path, schema: null, rowCounts: exported.rowCounts })
      expect(renew).toEqual({ tokenIds: [], founderId: 'u-life' })
      const handle: any = await handleOn(provider, back, back)
      expect((await handle.execute('select tag from widget order by id')).rows).toEqual([{ tag: 'LIFE PRIVATE ROW' }, { tag: 'other' }])
      expect(await provider.restoreContainer(TENANT.locator, { dump: exported.path, schema: null, rowCounts: exported.rowCounts })).toBeNull()
      expect(await databaseExists()).toBe(true)
    } finally {
      await provider.dropContainer(back)
    }
  })

  it('survives the server ending an idle connection, and opens a new one', async () => {
    // What another instance's `DROP DATABASE ... WITH (FORCE)`, or a server restart, does to the
    // pools here. Unheard, the pool's `error` event ends the process, and mocha reports it.
    const handle: any = await handleOn(provider, TENANT.locator, TENANT.id)
    await handle.execute('select 1')
    const ended = await outside.query(
      'select pg_terminate_backend(pid) as ok from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()',
      [TENANT.locator]
    )
    expect(ended.rows.length).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await handle.execute('select 1 as n')).rows[0].n).toBe(1)
  })

  it('runs text SQL with bound parameters inside the database (T-16.2)', async () => {
    const handle: any = await handleOn(provider, TENANT.locator, TENANT.id)
    expect((await handle.raw.query('select tag from widget where id = $1', ['w1'])).rows).toEqual([{ tag: 'LIFE PRIVATE ROW' }])
    const counted = await handle.raw.transaction(async (query: any) => {
      await query('insert into widget (id, tag) values ($1, $2)', ['w3', 'third'])
      return (await query('select count(*)::int as n from widget')).rows[0].n
    })
    expect(counted).toBe(3)
  })

  it('drops the database with its pool here and the sessions held elsewhere', async () => {
    expect(live()).toContain(TENANT.locator)
    // Another process still connected: without FORCE the drop fails on it.
    const elsewhere = new pg.Client({ connectionString: databaseUrl(DB_URL!, TENANT.locator) })
    elsewhere.on('error', () => {})
    await elsewhere.connect()

    expect(await provider.containerExists(TENANT.locator)).toBe(true)
    await provider.dropContainer(TENANT.locator)
    expect(await provider.containerExists(TENANT.locator)).toBe(false)
    expect(await databaseExists()).toBe(false)
    expect(live()).not.toContain(TENANT.locator)
    await elsewhere.end().catch(() => {})
  })
})
