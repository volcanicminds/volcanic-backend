/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Moving a container's SQL into a package and back.
//
// The failure this must never have is the plausible one: a dump that exists, opens cleanly, and
// carries a credential, a line `psql` runs on the machine, or fewer rows than it claims. So the
// assertions are the refusals and the scrub, on the reader alone and then on a real server.
//
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Readable, Writable } from 'stream'
import { expect } from 'expect'
import { openPglite } from '../../lib/database/adapters/postgres/index.js'
import {
  copyContainer,
  dumpInto,
  dumpReader,
  loadFrom,
  PACKAGE_SCHEMA,
  renameSchema,
  replaceSchema,
  requireTools
} from '../../lib/database/containers/export.js'
import { countsDiffer, RESTORED_PASSWORD } from '../../lib/database/containers/scrub.js'
import { handleOn } from '../db/fixtures/handleOn.js'

;(global as any).log = {}

const URL = process.env.DATABASE_URL
const suite = URL ? describe : describe.skip

/** What the reader makes of `text`, fed in chunks of `size` bytes so a line or a character may be cut. */
async function through(text: string, closing = '', size = 7): Promise<string> {
  const bytes = Buffer.from(text)
  const chunks: Buffer[] = []
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size))
  let out = ''
  // `compose` and not `pipe`: an error of the reader has to reach this loop.
  for await (const chunk of (Readable.from(chunks) as any).compose(dumpReader(closing))) out += String(chunk)
  return out
}

/** A sink that keeps nothing: what a test of a failure writes into. */
const nowhere = () => new Writable({ write: (_chunk, _encoding, done) => done() })

/**
 * Runs `fn` with `scripts` in place of the programs of the same name: each is a shell script, and
 * `$HERE` in it is a directory `fn` reads after.
 */
async function withTools(scripts: Record<string, string>, fn: (here: string) => Promise<void>): Promise<void> {
  const here = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-export-tools-'))
  const saved = process.env.PATH
  for (const [name, script] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(here, name), `#!/bin/sh\nHERE='${here}'\n${script}\n`, { mode: 0o755 })
  }
  process.env.PATH = `${here}:${saved}`
  try {
    await fn(here)
  } finally {
    process.env.PATH = saved
    fs.rmSync(here, { recursive: true, force: true })
  }
}

/** The machine `code` of a rejection: what travels in the response body and what a client branches on. */
const codeOfRejection = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (e: any) {
    return e?.code ?? 'NO_CODE'
  }
  return 'NO_ERROR'
}

describe('export · the reader every dump goes through (T-17.1)', () => {
  /** A dump as `pg_dump` writes it, of a schema whose name is also a table, a column, a default and a value. */
  const dumpOf = (schema: string) =>
    [
      "SELECT pg_catalog.set_config('search_path', '', false);",
      `CREATE SCHEMA ${schema};`,
      `CREATE FUNCTION ${schema}.label() RETURNS text LANGUAGE sql IMMUTABLE AS $$ select '${schema}'::text $$;`,
      `CREATE TABLE ${schema}.${schema} (id text NOT NULL, ${schema} text DEFAULT '${schema}'::text, CONSTRAINT kind CHECK ((${schema} <> 'not ${schema}'::text)));`,
      `CREATE VIEW ${schema}.seen AS SELECT ${schema}.${schema} AS label FROM ${schema}.${schema};`,
      `INSERT INTO ${schema}.${schema} (id, ${schema}) VALUES ('1', 'the ${schema} of a customer');`,
      `ALTER TABLE ONLY ${schema}.${schema} ADD CONSTRAINT ${schema}_pkey PRIMARY KEY (id);`,
      ''
    ].join('\n')

  it('passes every line as it is, and adds what closes the load after the last one', async () => {
    const dump = `${dumpOf('acme')}COPY acme.widget (id) FROM stdin;\nacme and \\copy are values\n\\.\n`
    expect(await through(dump)).toBe(dump)
    const closing = renameSchema('acme', PACKAGE_SCHEMA)
    expect(await through(dump, closing)).toBe(`${dump}\n${closing}`)
    // A last line without its end is still a line of its own.
    expect(await through('select 1;', closing)).toBe(`select 1;\n${closing}`)
  })

  it('changes the name of the schema and of nothing else, out into a package and back into a tenant', async function () {
    this.timeout(30000)
    const db = await openPglite()
    const server = db.$client
    const rows = async (text: string) => (await server.query<any>(text)).rows
    const contents = async (schema: string) => {
      expect(await rows(`select * from "${schema}"."label"`)).toEqual([{ id: '1', label: 'the label of a customer' }])
      expect(await rows(`select label from "${schema}".seen`)).toEqual([{ label: 'the label of a customer' }])
      expect(await rows(`select "${schema}".label() as said`)).toEqual([{ said: 'label' }])
      await server.exec(`begin; insert into "${schema}"."label" (id) values ('2')`)
      expect(await rows(`select label from "${schema}"."label" where id = '2'`)).toEqual([{ label: 'label' }])
      await server.exec('rollback')
    }
    const schemas = async () => (await rows(`select nspname as s from pg_namespace where nspname in ('label', '${PACKAGE_SCHEMA}', 'tenant_b')`)).map((r) => r.s)
    try {
      await server.exec(`begin; ${await through(dumpOf('label'), renameSchema('label', PACKAGE_SCHEMA))} commit`)
      expect(await schemas()).toEqual([PACKAGE_SCHEMA])
      await contents(PACKAGE_SCHEMA)

      // The way back: the tenant's name is claimed, empty, before the load.
      await server.exec('create schema tenant_b')
      await server.exec(replaceSchema(PACKAGE_SCHEMA, 'tenant_b'))
      expect(await schemas()).toEqual(['tenant_b'])
      await contents('tenant_b')

      // A name that holds something is somebody's.
      await server.exec(`create schema ${PACKAGE_SCHEMA}`)
      await expect(server.exec(replaceSchema(PACKAGE_SCHEMA, 'tenant_b'))).rejects.toThrow(/depend on it/)
      await contents('tenant_b')
    } finally {
      await server.close()
    }
  })

  it('refuses a meta-command outside the data with RESTORE_INTEGRITY_FAILED, and keeps the two pg_dump writes', async () => {
    const kept = await through('\\restrict abc123\nselect 1;\n\\unrestrict abc123\n')
    expect(kept).toBe('\\restrict abc123\nselect 1;\n\\unrestrict abc123\n')

    for (const line of ['\\! touch /tmp/owned', '\\copy x from program \'id\'', '\\restrict abc; \\! id', '\\i /etc/passwd']) {
      expect(await codeOfRejection(through(`select 1;\n${line}\nselect 2;\n`))).toBe('RESTORE_INTEGRITY_FAILED')
    }
  })

  it('says on which line the meta-command is, counting the rows it goes past, and where such a line comes from', async () => {
    const dump = 'COPY t (v) FROM stdin;\n\\N\n\\\\!\n\\.\ncreate function f() as $$\n\\echo x\n$$;\n'
    for (const size of [1, 7, 500]) {
      await expect(through(dump, '', size)).rejects.toThrow(/line 6 of the dump is a psql meta-command.*The text of a function may hold it/)
    }
  })

  it('refuses a dump that ends in the middle of a table, whose rows the closing statement would join', async () => {
    const cut = 'COPY acme.widget (id) FROM stdin;\nw1\nw2\n'
    expect(await codeOfRejection(through(cut, renameSchema('acme', PACKAGE_SCHEMA)))).toBe('RESTORE_INTEGRITY_FAILED')
    expect(await codeOfRejection(through(cut))).toBe('RESTORE_INTEGRITY_FAILED')
  })

  it('reads a character cut between two chunks as one character', async () => {
    const text = "COPY t (v) FROM stdin;\nè più così\n\\.\nselect 'perché';\n"
    for (const size of [1, 2, 3, 5]) expect(await through(text, '', size)).toBe(text)
  })

  it('tells two sets of counts apart by the first table that differs', () => {
    expect(countsDiffer({ user: 2, token: 1 }, { token: 1, user: 2 })).toBeNull()
    expect(countsDiffer({ user: 2 }, { user: 1 })).toBe('user: 2 expected, 1 found')
    expect(countsDiffer({ user: 2 }, { user: 2, extra: 0 })).toBe('extra: absent expected, 0 found')
  })
})

describe('export · the refusals, without a server (T-17.1)', () => {
  it('refuses with EXPORT_TOOL_MISSING when the client is not there', async () => {
    // An empty PATH is a machine without the client: the export fails instead of becoming a smaller one.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-export-path-'))
    const saved = process.env.PATH
    process.env.PATH = empty
    try {
      expect(await codeOfRejection(requireTools('pg_dump', 'psql'))).toBe('EXPORT_TOOL_MISSING')
    } finally {
      process.env.PATH = saved
      fs.rmSync(empty, { recursive: true, force: true })
    }
  })

  it('refuses with EXPORT_TOOL_MISSING and both versions when pg_dump is older than the server, on either way it says so', async () => {
    // A recent pg_dump puts the versions on a `detail:` line after the error, an older one on the
    // first line: a client too old is the tool missing for this server, never an export failed.
    const layouts = [
      ['pg_dump: error: aborting because of server version mismatch', 'pg_dump: detail: server version: 18.0; pg_dump version: 16.4'],
      ['pg_dump: server version: 18.0; pg_dump version: 16.4', 'pg_dump: aborting because of server version mismatch']
    ]
    for (const lines of layouts) {
      await withTools({ pg_dump: `${lines.map((line) => `echo '${line}' >&2`).join('\n')}\nexit 1` }, async () => {
        const error: any = await dumpInto('postgres://nobody@127.0.0.1:1/none', null, nowhere()).then(
          () => null,
          (e) => e
        )
        expect(error?.code).toBe('EXPORT_TOOL_MISSING')
        expect(error?.message).toContain('server version: 18.0; pg_dump version: 16.4')
      })
    }
  })

  it('fails with EXPORT_FAILED when psql cannot reach the server', async function () {
    // Nothing listens on port 1: psql starts, fails, and exits non-zero.
    const code = await codeOfRejection(loadFrom('postgres://nobody@127.0.0.1:1/none', Readable.from(['select 1;\n'])))
    if (code === 'EXPORT_TOOL_MISSING') return this.skip()
    expect(code).toBe('EXPORT_FAILED')
  })

  it('answers with the words of a pg_dump that died in the middle of a table', async () => {
    const dying = "printf 'COPY acme.widget (id) FROM stdin;\\nw1\\n'\necho 'pg_dump: error: the server closed the connection' >&2\nexit 1"
    await withTools({ pg_dump: dying, psql: 'cat > "$HERE/loaded"' }, async () => {
      const target = 'postgres://nobody@127.0.0.1:1/none'
      await expect(dumpInto(target, null, nowhere())).rejects.toMatchObject({ code: 'EXPORT_FAILED', message: expect.stringContaining('the server closed the connection') })
      await expect(copyContainer(target, 'acme', target)).rejects.toMatchObject({ code: 'EXPORT_FAILED' })
    })
  })

  it('tells the two programs where to connect in their environment: no password in the arguments, no secret of the server', async () => {
    const planted: Record<string, string> = { JWT_SECRET: 'planted-jwt', MFA_DB_SECRET: 'planted-mfa' }
    const saved = Object.fromEntries(Object.keys(planted).map((name) => [name, process.env[name]]))
    Object.assign(process.env, planted)
    const record = (tool: string) => `printf '%s\\n' "$@" > "$HERE/${tool}.args"\nenv > "$HERE/${tool}.env"`
    try {
      await withTools(
        { pg_dump: `${record('pg_dump')}\necho 'CREATE SCHEMA acme;'`, psql: `${record('psql')}\ncat > "$HERE/loaded"` },
        async (here) => {
          const read = (name: string) => fs.readFileSync(path.join(here, name), 'utf8')
          await copyContainer('postgres://app:s3cr%2Fet@db.one:6001/live', 'acme', 'postgres://app:s3cr%2Fet@db.two:6002/copy', renameSchema('acme', PACKAGE_SCHEMA))

          expect(read('pg_dump.args').trim().split('\n')).toEqual(['--no-password', '--schema', '"acme"', '--no-owner', '--no-privileges'])
          expect(read('psql.args').trim().split('\n')).toEqual(['--no-password', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction'])
          for (const [tool, host, port, database] of [['pg_dump', 'db.one', '6001', 'live'], ['psql', 'db.two', '6002', 'copy']]) {
            const env = read(`${tool}.env`).split('\n')
            expect(env).toEqual(expect.arrayContaining([`PGHOST=${host}`, `PGPORT=${port}`, `PGDATABASE=${database}`, 'PGUSER=app', 'PGPASSWORD=s3cr/et']))
            expect(env.join('\n')).not.toContain('planted')
          }
          expect(read('loaded')).toBe(`CREATE SCHEMA acme;\n\nALTER SCHEMA "acme" RENAME TO "${PACKAGE_SCHEMA}";\n`)
        }
      )
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})

suite('export · a Postgres container, out and back (T-17.1, T-17.4)', function () {
  this.timeout(60000)

  const SOURCE = 'test_export_acme'
  const RESTORED = 'test_export_acme_back'
  const BAD = 'test_export_bad'
  // A container called like a column of its own, a default and a value.
  const NAMESAKE = 'tag'
  const NAMESAKE_BACK = 'test_export_tag_back'
  const ALL = [SOURCE, RESTORED, BAD, NAMESAKE, NAMESAKE_BACK]
  const scratchLeft = async () => (await provider.db.execute("select datname from pg_database where datname like 'vm_scratch_%'")).rows
  const HASH = '$2b$10$abcdefghijklmnopqrstuuJ1yJ0q2XcZ0k7l9mN3oP5qR7sT9vW1y'
  let dir: string
  let provider: any
  let tools = true

  before(async function () {
    try {
      await requireTools('pg_dump', 'psql')
    } catch {
      tools = false
      return this.skip()
    }
    const { PostgresProvider } = await import('../../lib/database/adapters/postgres/index.js')
    provider = new PostgresProvider({ url: URL, schema: 'public', poolMax: 2 })
    for (const locator of ALL) await provider.dropSchema(locator)
    await provider.createSchema(SOURCE)

    const handle: any = await handleOn(provider, SOURCE, SOURCE)
    await handle.execute(`create table "user" (
      id text primary key, email text not null, password text not null, external_id text not null,
      mfa_enabled boolean not null default false, mfa_secret text, reset_password_tokens text[] not null default '{}',
      is_founder boolean not null default false, deleted_at timestamptz, created_at timestamptz not null default now())`)
    await handle.execute('create table session (id text primary key, user_id text)')
    await handle.execute(
      'create table token (id text primary key, external_id text not null, pairing_code_hash text, pairing_code_expires_at timestamptz)'
    )
    await handle.execute('create table widget (id text primary key, tag text)')
    await handle.execute(`insert into "user" (id, email, password, external_id, mfa_enabled, mfa_secret, reset_password_tokens, is_founder) values
      ('u-founder', 'founder@acme.test', '${HASH}', 'ext-founder', true, 'ENCRYPTED-TOTP-SECRET', '{RESET-ME}', true),
      ('u-member', 'member@acme.test', '${HASH}', 'ext-member', false, null, default, false)`)
    await handle.execute("insert into session (id, user_id) values ('s1', 'u-founder')")
    await handle.execute(
      "insert into token (id, external_id, pairing_code_hash, pairing_code_expires_at) values ('tok-1', 'ext-token', 'PAIRING-CODE-HASH', now())"
    )
    await handle.execute("insert into widget (id, tag) values ('w1', 'ACME PRIVATE ROW')")

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-export-pg-'))
  })

  after(async () => {
    if (!tools) return
    for (const locator of ALL) await provider.dropSchema(locator)
    await provider.shutdown()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  let dump: any
  it('writes a dump with the rows, without a credential, and without the name of the container', async () => {
    dump = await provider.exportContainer({ id: 'id-acme', slug: 'acme', locator: SOURCE }, { target: path.join(dir, 'tenant.sql'), schemaVersion: '0001_init' })
    const rowCounts = { user: 2, session: 0, token: 1, widget: 1 }
    expect(dump).toMatchObject({ schemaVersion: '0001_init', schema: PACKAGE_SCHEMA, rowCounts, boundFunctions: [] })

    const text = fs.readFileSync(dump.path, 'utf8')
    expect(text).toContain('ACME PRIVATE ROW')
    expect(text).toContain(RESTORED_PASSWORD)
    for (const secret of [HASH, 'ENCRYPTED-TOTP-SECRET', 'RESET-ME', 'PAIRING-CODE-HASH', SOURCE, 'vm_scratch_']) {
      expect(text).not.toContain(secret)
    }
    // The external identities and the access log point at a user's external_id: it travels.
    expect(text).toContain('ext-founder')
    // No scratch database outlives the export, and only its owner reads the file.
    expect(await scratchLeft()).toEqual([])
    expect(fs.statSync(dump.path).mode & 0o777).toBe(0o600)
  })

  it('names the functions whose text holds the name of the container, which the package cannot rename', async () => {
    const handle: any = await handleOn(provider, SOURCE, SOURCE)
    await handle.execute(`create function ${SOURCE}.widgets() returns bigint language sql as $$ select count(*) from ${SOURCE}.widget $$`)
    try {
      const made = await provider.exportContainer({ id: 'id-acme', slug: 'acme', locator: SOURCE }, { target: path.join(dir, 'bound.sql'), schemaVersion: null })
      expect(made.boundFunctions).toEqual(['widgets'])
      expect(fs.readFileSync(made.path, 'utf8')).toContain(`from ${SOURCE}.widget`)
    } finally {
      await handle.execute(`drop function ${SOURCE}.widgets()`)
    }
  })

  it('takes a container called like its own columns and values out and back, with every name and value as it was', async () => {
    await provider.createSchema(NAMESAKE)
    const source: any = await handleOn(provider, NAMESAKE, NAMESAKE)
    await source.execute("create table widget (id text primary key, tag text default 'tag', constraint kind check (tag <> 'not tag'))")
    await source.execute('create view tags as select tag from widget')
    await source.execute("insert into widget (id, tag) values ('w1', 'the tag of a customer')")
    // What a restore reads to say what the caller renews.
    await source.execute('create table "user" (id text, is_founder boolean, deleted_at timestamptz, created_at timestamptz)')
    await source.execute('create table token (id text)')

    const made = await provider.exportContainer({ id: 'id-tag', slug: 'tag', locator: NAMESAKE }, { target: path.join(dir, 'tag.sql'), schemaVersion: null })
    const renew = await provider.restoreContainer(NAMESAKE_BACK, { dump: made.path, schema: made.schema, rowCounts: made.rowCounts })
    expect(renew).toEqual({ tokenIds: [], founderId: null })
    const back: any = await handleOn(provider, NAMESAKE_BACK, NAMESAKE_BACK)
    expect((await back.execute('select tag from tags')).rows).toEqual([{ tag: 'the tag of a customer' }])

    const text = fs.readFileSync(made.path, 'utf8')
    expect(text).toContain(`${PACKAGE_SCHEMA}.widget`)
    expect(text).toContain("tag text DEFAULT 'tag'::text")
    expect(text).toContain('the tag of a customer')
    expect(text).not.toContain('CREATE SCHEMA tag')
  })

  it('refuses the dump of the other strategy before anything is created', async () => {
    const code = await codeOfRejection(provider.restoreContainer(BAD, { dump: dump.path, schema: null, rowCounts: dump.rowCounts }))
    expect(code).toBe('RESTORE_INTEGRITY_FAILED')
    expect((await provider.db.execute(`select 1 from pg_namespace where nspname = '${BAD}'`)).rows).toEqual([])
  })

  it('restores the dump into a new container, scrubbed again, and names what the caller renews', async () => {
    const renew = await provider.restoreContainer(RESTORED, { dump: dump.path, schema: dump.schema, rowCounts: dump.rowCounts })
    expect(renew).toEqual({ tokenIds: ['tok-1'], founderId: 'u-founder' })

    const handle: any = await handleOn(provider, RESTORED, RESTORED)
    const users = await handle.execute('select id, password, external_id, mfa_enabled, mfa_secret from "user" order by id')
    expect(users.rows).toEqual([
      { id: 'u-founder', password: RESTORED_PASSWORD, external_id: 'ext-founder', mfa_enabled: false, mfa_secret: null },
      { id: 'u-member', password: RESTORED_PASSWORD, external_id: 'ext-member', mfa_enabled: false, mfa_secret: null }
    ])
    expect((await handle.execute('select tag from widget')).rows).toEqual([{ tag: 'ACME PRIVATE ROW' }])
  })

  it('answers null, having touched nothing, when the container is already there', async () => {
    expect(await provider.restoreContainer(RESTORED, { dump: dump.path, schema: dump.schema, rowCounts: dump.rowCounts })).toBeNull()
    const handle: any = await handleOn(provider, RESTORED, RESTORED)
    expect((await handle.execute('select count(*)::int as n from widget')).rows).toEqual([{ n: 1 }])
  })

  it('hands pack the scrubbed copy before the rows are counted, and leaves the live container as it was (T-17.10)', async () => {
    const seen: any[] = []
    const packed = await provider.exportContainer(
      { id: 'id-acme', slug: 'acme', locator: SOURCE },
      {
        target: path.join(dir, 'packed.sql'),
        schemaVersion: '0001_init',
        pack: async (handle: any) => {
          seen.push(...(await handle.execute('select password, mfa_secret from "user" order by id')).rows)
          await handle.execute('delete from widget')
        }
      }
    )
    expect(seen).toEqual([
      { password: RESTORED_PASSWORD, mfa_secret: null },
      { password: RESTORED_PASSWORD, mfa_secret: null }
    ])
    expect(packed.rowCounts).toMatchObject({ user: 2, widget: 0 })
    expect(fs.readFileSync(packed.path, 'utf8')).not.toContain('ACME PRIVATE ROW')
    const live: any = await handleOn(provider, SOURCE, SOURCE)
    expect((await live.execute('select tag from widget')).rows).toEqual([{ tag: 'ACME PRIVATE ROW' }])

    // A pack that throws fails the export, and no scratch database outlives it.
    const failed = provider.exportContainer(
      { id: 'id-acme', slug: 'acme', locator: SOURCE },
      { target: path.join(dir, 'failed.sql'), schemaVersion: '0001_init', pack: async () => Promise.reject(new Error('pack refused')) }
    )
    await expect(failed).rejects.toThrow('pack refused')
    expect(await scratchLeft()).toEqual([])
  })

  it('refuses a dump that does not hold the rows it claims, or carries a meta-command, and drops what it made', async () => {
    const exists = async () => (await provider.db.execute(`select 1 from pg_namespace where nspname = '${BAD}'`)).rows.length

    const fewer = { dump: dump.path, schema: dump.schema, rowCounts: { ...dump.rowCounts, widget: 2 } }
    expect(await codeOfRejection(provider.restoreContainer(BAD, fewer))).toBe('RESTORE_INTEGRITY_FAILED')
    expect(await exists()).toBe(0)

    const planted = path.join(dir, 'planted.sql')
    fs.writeFileSync(planted, fs.readFileSync(dump.path, 'utf8') + '\\! touch /tmp/owned\n')
    expect(await codeOfRejection(provider.restoreContainer(BAD, { ...fewer, dump: planted, rowCounts: dump.rowCounts }))).toBe(
      'RESTORE_INTEGRITY_FAILED'
    )
    expect(await exists()).toBe(0)
  })
})
