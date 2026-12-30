/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The functions of a container that are tied to its name, and whether a container is there: two
// questions asked of the catalog, on a real one.
//
// A restore renames the schema, and the text of a function stays as it is. What is asserted is
// that every way of naming the schema is found, that a neighbour whose name only starts the same
// is not, and that what the documentation recommends does follow the rename.
//
import { expect } from 'expect'
import { sql } from 'drizzle-orm'
import { PostgresProvider, openPglite } from '../../lib/database/adapters/postgres/index.js'
import { functionsNaming } from '../../lib/database/containers/functions.js'
import { RESTORED_PASSWORD, countRows, scrubCredentials } from '../../lib/database/containers/scrub.js'
import { handleOn } from './fixtures/handleOn.js'

const trigger = (name: string, body: string, settings = '') =>
  `create function acme.${name}() returns trigger language plpgsql ${settings} as $$ begin ${body} return new; end $$;`

describe('containers · what the catalog says of one (§6.4)', function () {
  this.timeout(30000)

  let provider: PostgresProvider
  let handle: any
  const run = async (text: string) => await handle.execute(sql.raw(text))

  before(async () => {
    const pglite = await openPglite()
    provider = new PostgresProvider({ schema: 'public', pglite })
    handle = pglite
    for (const schema of ['acme', 'acme_2']) {
      await run(`create schema ${schema}`)
      await run(`create table ${schema}.audit (id text)`)
    }
  })

  after(async () => await provider.shutdown())

  it('names the functions that hold the name of their schema, however it is written', async () => {
    await run(trigger('qualified', 'insert into acme.audit values (new.id);'))
    await run(trigger('quoted', 'insert into "acme"."audit" values (new.id);'))
    await run(trigger('uppercase', 'insert into ACME.audit values (new.id);'))
    await run(trigger('in_a_string', "execute 'insert into acme.audit values ($1)' using new.id;"))
    // A clause of the function, which the guard of the session's own search_path lets through.
    await run(trigger('by_its_path', 'insert into audit values (new.id);', 'set "search_path" = acme, public'))
    // Two with one name, and different arguments: one name.
    await run('create function acme.total() returns bigint language sql as $$ select count(*) from acme.audit $$')
    await run('create function acme.total(others int) returns bigint language sql as $$ select count(*) + others from acme.audit $$')
    // The same text in another schema is another container's.
    await run('create function acme_2.theirs() returns bigint language sql as $$ select count(*) from acme.audit $$')

    const named = ['by_its_path', 'in_a_string', 'qualified', 'quoted', 'total', 'uppercase']
    expect(await functionsNaming(handle, 'acme')).toEqual(named)
    expect(await functionsNaming(handle, 'acme_2')).toEqual([])
  })

  it('leaves out a name that only contains it, and the two forms that follow a rename', async () => {
    await run('create schema tenant_b')
    await run('create table tenant_b.audit (id text)')
    await run('create table tenant_b.widget (id text)')
    await run(`create function tenant_b.neighbour() returns text language sql as $$ select 'tenant_b2.audit, my_tenant_b, tenant_b_old' $$`)
    await run(`create function tenant_b.counted() returns bigint language sql begin atomic select count(*) from tenant_b.audit; end`)
    await run(`create function tenant_b.audited() returns trigger language plpgsql as $$
      begin execute format('insert into %I.audit values ($1)', tg_table_schema) using new.id; return new; end $$`)
    await run('create trigger audited after insert on tenant_b.widget for each row execute function tenant_b.audited()')
    expect(await functionsNaming(handle, 'tenant_b')).toEqual([])

    // What a restore does, and a neighbour that takes the name the package came from.
    await run('alter schema tenant_b rename to tenant_c')
    await run('create schema tenant_b')
    await run('create table tenant_b.audit (id text)')
    await run(`insert into tenant_c.widget values ('w1')`)
    expect((await run('select tenant_c.counted()::int as n, (select count(*)::int from tenant_b.audit) as theirs')).rows).toEqual([{ n: 1, theirs: 0 }])
  })

  it('empties the credentials with the triggers of the application off, and leaves each as it was', async () => {
    await run('create schema tenant_t')
    await run('create table tenant_t."user" (id text primary key, password text, reset_password_tokens text[])')
    await run('create table tenant_t.session (id text primary key)')
    await run('create table tenant_t.device (id text primary key, session_id text references tenant_t.session (id) on delete cascade)')
    await run('create table tenant_t.audit (what text)')
    await run('create table tenant_t."orderLine" (id text)')
    // One names the container it was made in, one finds its table by the path: the first fails on
    // the renamed copy of an export, the second adds a row to a restore.
    await run('create function tenant_t.named() returns trigger language plpgsql as $$ begin insert into tenant_t.audit values (tg_op); return null; end $$')
    await run('create function tenant_t.unnamed() returns trigger language plpgsql as $$ begin insert into audit values (tg_op); return null; end $$')
    await run('create trigger a_named after update on tenant_t."user" for each row execute function tenant_t.named()')
    await run('create trigger b_always after update on tenant_t."user" for each row execute function tenant_t.unnamed()')
    await run('create trigger c_off after update on tenant_t."user" for each row execute function tenant_t.unnamed()')
    await run('create trigger d_replica after update on tenant_t."user" for each row execute function tenant_t.unnamed()')
    // The delete of the sessions reaches this table through its foreign key.
    await run('create trigger "E Cascade" after delete on tenant_t.device for each row execute function tenant_t.unnamed()')
    await run('alter table tenant_t."user" enable always trigger b_always')
    await run('alter table tenant_t."user" disable trigger c_off')
    await run('alter table tenant_t."user" enable replica trigger d_replica')
    await run(`insert into tenant_t."user" values ('u1', 'hash', '{code}')`)
    await run(`insert into tenant_t.session values ('s1')`)
    await run(`insert into tenant_t.device values ('d1', 's1')`)
    await run('alter schema tenant_t rename to vm_package')

    const copy = await handleOn(provider, 'vm_package', 'id-copy')
    const states = async () =>
      (
        await run(`select tgname as name, tgenabled::text as state from pg_trigger t join pg_class c on c.oid = t.tgrelid
          where c.relnamespace = 'vm_package'::regnamespace and not tgisinternal order by tgname`)
      ).rows.map((r: any) => [r.name, r.state])
    const before = await states()
    expect(before.map(([, state]: string[]) => state).sort()).toEqual(['A', 'D', 'O', 'O', 'R'])

    await scrubCredentials(copy, 'vm_package')
    expect((await run('select * from vm_package."user"')).rows).toEqual([{ id: 'u1', password: RESTORED_PASSWORD, reset_password_tokens: [] }])
    expect(await countRows(copy, 'vm_package')).toEqual({ audit: 0, device: 0, orderLine: 0, session: 0, user: 1 })
    expect(await states()).toEqual(before)

    // A failure halfway leaves the rows and the triggers as they were.
    await run(`insert into vm_package.session values ('s2')`)
    await run(`create table vm_package.held (session_id text references vm_package.session (id))`)
    await run(`insert into vm_package.held values ('s2')`)
    await expect(scrubCredentials(copy, 'vm_package')).rejects.toThrow()
    expect(await states()).toEqual(before)
  })

  it('says whether a container is there, and refuses a name that is none', async () => {
    await run('create schema tenant_gone')
    expect(await provider.containerExists('tenant_gone')).toBe(true)
    await provider.dropContainer('tenant_gone')
    expect(await provider.containerExists('tenant_gone')).toBe(false)
    expect(await provider.containerExists('acme')).toBe(true)
    await expect(provider.containerExists('acme"; drop schema acme')).rejects.toThrow()
  })
})
