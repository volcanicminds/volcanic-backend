/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The names a tenant's container may not take, and the environment of the tools that dump it.
//
// The list of reserved words is written in the code because a refusal cannot wait for a database;
// what says it is complete is the server itself.
//
import { expect } from 'expect'
import { PostgresProvider, openPglite, type PgliteDb } from '../../lib/database/adapters/postgres/index.js'
import pg from 'pg'
import { databaseOf, databaseUrl, parseConnection, toolEnvironment } from '../../lib/database/containers/connection.js'
import { locatorRefusal, RESERVED_WORDS } from '../../lib/database/containers/names.js'

describe('containers · the names a container may not take (§6)', function () {
  this.timeout(30000)
  let db: PgliteDb

  before(async () => {
    db = await openPglite()
  })
  after(async () => {
    await db?.$client.close()
  })

  it('holds every word the server reserves, and no other', async () => {
    const { rows }: any = await db.$client.query("select word from pg_get_keywords() where catcode in ('R', 'T') order by word")
    expect([...RESERVED_WORDS].sort()).toEqual(rows.map((r: any) => r.word).sort())
  })

  it('refuses a reserved word, a table, a column and the names of the platform, each with its reason', () => {
    expect(locatorRefusal('user')).toBe("'user' is a reserved word of SQL")
    for (const name of ['token', 'session', 'governance_log', 'password', 'external_id', 'name']) {
      expect(locatorRefusal(name)).toBe(`'${name}' is the name of a table or of a column`)
    }
    for (const name of ['public', 'postgres', 'template1', 'information_schema', 'pg_toast', 'vm_package', 'vm_scratch_00']) {
      expect(locatorRefusal(name)).toBe(`'${name}' is a name the platform keeps for itself`)
    }
    for (const name of ['acme', 'tenant_user', 'tenant_id_1', 'widgets']) expect(locatorRefusal(name)).toBeNull()
  })

  it('refuses the schema and the database the deployment keeps its registry in', () => {
    const provider = new PostgresProvider({ url: 'postgres://app@127.0.0.1:1/platform', schema: 'registry' })
    for (const name of ['registry', 'platform']) expect(provider.locatorRefusal(name)).toContain('the platform keeps for itself')
    expect(provider.locatorRefusal('acme')).toBeNull()
  })
})

describe('containers · the environment of pg_dump and psql (§6.4)', () => {
  // Read before each test: a file loaded after this one may set a name of its own.
  let saved: NodeJS.ProcessEnv
  const planted: Record<string, string> = {
    JWT_SECRET: 'planted-jwt',
    MFA_DB_SECRET: 'planted-mfa',
    DATABASE_URL_PLANTED: 'postgres://x:planted-url@h/d',
    PGSERVICE: 'elsewhere',
    PGSSLMODE: 'verify-full'
  }
  beforeEach(() => {
    saved = { ...process.env }
    Object.assign(process.env, planted)
  })
  afterEach(() => {
    for (const name of Object.keys(planted)) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })

  it('reads every part of the connection string, decoded', () => {
    expect(toolEnvironment('postgres://us%40er:p%2Fa%3Ass%25@db.internal:6432/plat%20form?application_name=vm&connect_timeout=5')).toMatchObject({
      PGHOST: 'db.internal',
      PGPORT: '6432',
      PGUSER: 'us@er',
      PGPASSWORD: 'p/a:ss%',
      PGDATABASE: 'plat form',
      PGAPPNAME: 'vm',
      PGCONNECT_TIMEOUT: '5'
    })
    expect(toolEnvironment('postgresql://u@[::1]:5432/d').PGHOST).toBe('::1')
    expect(toolEnvironment('postgres:///d?host=%2Fvar%2Frun%2Fpostgresql').PGHOST).toBe('/var/run/postgresql')
    expect(databaseOf('postgres://u:100%@h/d')).toBe('d')
    expect(toolEnvironment('postgres://u:100%@h/d').PGPASSWORD).toBe('100%')
  })

  it('takes the encryption from the connection string, and from the operator when it says nothing', () => {
    expect(toolEnvironment('postgres://u@h/d')).toMatchObject({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system' })
    expect(toolEnvironment('postgres://u@h/d?sslmode=require&sslrootcert=/etc/ca.pem')).toMatchObject({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: '/etc/ca.pem' })
    expect(toolEnvironment('postgres://u@h/d?sslmode=no-verify')).not.toHaveProperty('PGSSLROOTCERT')
    expect(toolEnvironment('postgres://u@h/d?require_auth=scram-sha-256&ssl_min_protocol_version=TLSv1.3&hostaddr=10.0.0.9')).toMatchObject({
      PGREQUIREAUTH: 'scram-sha-256',
      PGSSLMINPROTOCOLVERSION: 'TLSv1.3'
    })
    expect(toolEnvironment('postgres://u@h/d?hostaddr=10.0.0.9')).not.toHaveProperty('PGHOSTADDR')

    process.env.PGSSLMODE = 'no-verify'
    expect(toolEnvironment('postgres://u@h/d').PGSSLMODE).toBe('require')
    process.env.PGSSLMODE = 'require'
    expect(toolEnvironment('postgres://u@h/d').PGSSLMODE).toBe('verify-full')
    delete process.env.PGSSLMODE
    expect(toolEnvironment('postgres://u@h/d')).not.toHaveProperty('PGSSLMODE')
  })

  // `pg` is asked, not described: what its client holds says whether the server is verified.
  const spellings = ['ssl=true', 'ssl=1', 'ssl=0', 'ssl=false', 'ssl=no-verify', 'ssl=', 'sslnegotiation=direct', 'sslmode=&ssl=1']
  for (const mode of ['disable', 'allow', 'prefer', 'require', 'verify-full', 'no-verify']) spellings.push(`sslmode=${mode}`, `uselibpqcompat=true&sslmode=${mode}`)
  for (const spelling of spellings) {
    it(`never encrypts a dump less than the pool: ${spelling}`, () => {
      delete process.env.PGSSLMODE
      const encryption = (url: string) => {
        const { ssl } = new pg.Client({ connectionString: url }) as any
        return !ssl ? 'none' : ssl.rejectUnauthorized === false ? 'unverified' : 'verified'
      }
      const url = `postgres://u@h/platform?${spelling}`
      const modes: Record<string, string[]> = { none: ['disable'], unverified: ['require'], verified: ['verify-full'] }
      expect(modes[encryption(url)]).toContain(toolEnvironment(url).PGSSLMODE)
      // The database of a tenant is reached as the registry is.
      expect(encryption(databaseUrl(url, 'tenant_acme'))).toBe(encryption(url))
      expect(toolEnvironment(databaseUrl(url, 'tenant_acme')).PGSSLMODE).toBe(toolEnvironment(url).PGSSLMODE)
    })
  }

  // The tenant's database is reached with the same string, whatever form it has.
  const forms: [string, Record<string, string>][] = [
    ['postgres://u:p%2Fw@/platform?host=/var/run/postgresql', { PGHOST: '/var/run/postgresql', PGUSER: 'u', PGPASSWORD: 'p/w' }],
    ['postgres://u:pw@%2Fvar%2Frun%2Fpostgresql/platform', { PGHOST: '/var/run/postgresql', PGUSER: 'u', PGPASSWORD: 'pw' }],
    ['socket://u:pw@/var/run/postgresql?db=platform&encoding=utf8', { PGHOST: '/var/run/postgresql', PGUSER: 'u', PGPASSWORD: 'pw', PGCLIENTENCODING: 'utf8' }],
    ['socket:/var/run/postgresql?db=platform', { PGHOST: '/var/run/postgresql' }],
    ['/var/run/postgresql platform', { PGHOST: '/var/run/postgresql' }],
    ['postgres://u:p%20w@[::1]:6432/platform?application_name=vm', { PGHOST: '::1', PGPORT: '6432', PGPASSWORD: 'p w', PGAPPNAME: 'vm' }]
  ]
  for (const [url, expected] of forms) {
    it(`reaches with the tools the server pg reaches: ${url.replace(/:p[^@]*@/, ':…@')}`, () => {
      expect(toolEnvironment(url)).toMatchObject({ ...expected, PGDATABASE: 'platform' })
      expect(toolEnvironment(databaseUrl(url, 'tenant_acme'))).toMatchObject({ ...expected, PGDATABASE: 'tenant_acme' })

      // What the pool of the platform and the pool of a tenant's database connect to.
      const target = (connectionString: string) => {
        const { host, port, user, password, database } = new pg.Client({ connectionString }) as any
        return { host, port, user, password, database }
      }
      expect(target(databaseUrl(url, 'tenant_acme'))).toEqual({ ...target(url), database: 'tenant_acme' })
      expect(databaseOf(url)).toBe('platform')
    })
  }

  it('falls back to the user where the string names no database, as pg does', () => {
    expect(databaseOf('postgres://app@h')).toBe('app')
    expect(databaseOf('postgres://app@h/')).toBe('app')
  })

  it('carries no secret of this process, and nothing that would send the tools to another server', () => {
    for (const env of [toolEnvironment(), toolEnvironment('postgres://u@h/d')]) {
      expect(env.PATH).toBe(process.env.PATH)
      expect(JSON.stringify(env)).not.toContain('planted')
      expect(env).not.toHaveProperty('PGSERVICE')
    }
    expect(toolEnvironment()).not.toHaveProperty('PGPASSWORD')
  })

  it('names what is wrong with a connection string without repeating it', () => {
    for (const url of ['postgres://u:s3cret@h:port/d', 'postgres://u:s3cret%E0@h/d', 'mysql://u:s3cret@h/d', 's3cret', '']) {
      let error: any
      try {
        parseConnection(url)
      } catch (e) {
        error = e
      }
      expect(error?.message).toBe('The database connection string is not a valid postgres:// URL')
      expect(JSON.stringify({ ...error, stack: error.stack, cause: error.cause })).not.toContain('s3cret')
    }
  })
})
