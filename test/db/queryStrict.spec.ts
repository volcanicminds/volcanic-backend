/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What a list promises whatever the URL says: a query that cannot run is a 400 with a code and
// never an error of the database, every row is on exactly one page, and a long walk has a way
// through that does not count or skip rows (docs/MAGIC_QUERY_V5.md §2, §4, §6).
//
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  char,
  date,
  inet,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  time,
  timestamp,
  uuid,
  varchar
} from 'drizzle-orm/pg-core'
import { expect } from 'expect'
import { executeCount, executeFind, parseQuery } from '../../lib/database/query/index.js'
import { appTables } from '../../lib/database/schema/pg.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'
import { installTracing } from './fixtures/tracing.js'

const { user } = appTables('public')
const mood = pgEnum('probe_mood', ['calm', 'tense'])

// One column of every kind the operators tell apart, and a primary key that is not called `id`.
const probe = pgTable('probe', {
  code: integer('code').primaryKey(),
  name: text('name'),
  short: varchar('short', { length: 10 }),
  fixed: char('fixed', { length: 3 }),
  small: smallint('small'),
  big: bigint('big', { mode: 'bigint' }),
  bigNumber: bigint('big_number', { mode: 'number' }),
  price: numeric('price', { precision: 8, scale: 2 }),
  ratio: real('ratio'),
  active: boolean('active'),
  day: date('day', { mode: 'date' }),
  dayText: date('day_text', { mode: 'string' }),
  at: timestamp('at', { withTimezone: true }),
  atText: timestamp('at_text', { withTimezone: true, mode: 'string' }),
  ref: uuid('ref'),
  mood: mood('mood'),
  opens: time('opens'),
  tags: text('tags').array(),
  meta: jsonb('meta'),
  address: inet('address')
})

const pair = pgTable('probe_pair', { left: text('left_part').notNull(), right: integer('right_part').notNull(), tag: text('tag') }, (t) => [
  primaryKey({ columns: [t.left, t.right] })
])
const loose = pgTable('probe_loose', { name: text('name') })

const ROWS = 600
const REF = '0190a1b2-0000-7000-8000-000000000001'

let db: Migrated
let handle: any

const probeFind = (params: Record<string, unknown>, options = {}) => executeFind<any>(handle, probe, params, options)

/** The answer to a query: its rows, the code it is refused with, or the database error it caused. */
const outcome = async (params: Record<string, unknown>, table: any = probe): Promise<string | number> => {
  try {
    return (await executeFind(handle, table, params)).records.length
  } catch (e: any) {
    return e.statusCode === 400 ? e.code : `database error: ${e.cause?.message ?? e.message}`
  }
}

const refusals = async (cases: [Record<string, unknown>, string][], table: any = probe) => {
  const got: unknown[] = []
  for (const [params] of cases) got.push([params, await outcome(params, table)])
  expect(got).toEqual(cases)
}

describe('database/query · what a list promises', () => {
  before(async () => {
    db = await migratedPglite()
    handle = db.control
    await handle.execute(sql`create type probe_mood as enum ('calm', 'tense')`)
    await handle.execute(sql`
      create table probe (
        code integer primary key, name text, short varchar(10), fixed char(3), small smallint, big bigint, big_number bigint,
        price numeric(8, 2), ratio real, active boolean, day date, day_text date, at timestamptz, at_text timestamptz,
        ref uuid, mood probe_mood, opens time, tags text[], meta jsonb, address inet
      )`)
    await handle.execute(sql`create table probe_pair (left_part text, right_part integer, tag text, primary key (left_part, right_part))`)
    await handle.execute(sql`create table probe_loose (name text)`)
    // Every row ties with every other on all the columns but the key, as after a bulk import. The
    // rows are written in a scattered order, so the order of the heap is not the order of the key.
    await handle.execute(sql`
      insert into probe
      select g, 'row', 'row', 'abc', 7, 9007199254740993, 7, 12.50, 0.5, true, '2026-03-04', '2026-03-04',
        '2026-03-04T10:00:00Z', '2026-03-04T10:00:00Z', ${REF}, 'calm', '10:30', '{a,b}', '{"a":1}', '10.0.0.1'
      from generate_series(1, ${sql.raw(String(ROWS))}) g order by (g * 7919) % 601`)
    await handle.execute(sql`
      insert into probe_pair select chr(97 + g % 5), g, 'same' from generate_series(1, 60) g order by (g * 31) % 61`)
    await handle.execute(sql`insert into probe_loose values ('b'), ('a')`)
  })

  after(async () => await db?.close())

  describe('a malformed query is refused before it reaches the database', () => {
    it('refuses a name inherited from the prototype, as a field and as an operator', async () => {
      await refusals([
        [{ 'name:constructor': 'x' }, 'QUERY_UNKNOWN_OPERATOR'],
        [{ 'name:toString': 'x' }, 'QUERY_UNKNOWN_OPERATOR'],
        [{ constructor: '1' }, 'QUERY_UNKNOWN_FIELD'],
        [{ 'toString:null': 'true' }, 'QUERY_UNKNOWN_FIELD'],
        [{ _sort: 'constructor' }, 'QUERY_UNKNOWN_FIELD'],
        [{ _fields: 'constructor' }, 'QUERY_UNKNOWN_FIELD']
      ])
    })

    it('refuses an operator the type of the column does not take', async () => {
      await refusals([
        [{ 'active:contains': 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'at:contains': '2026' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'code:like': '1%' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'code:empty': 'true' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'mood:eqi': 'CALM' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'ref:starts': '0190' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'name:arrayContains': 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'name:jsonHasKey': 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'tags:jsonHasKey': 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ tags: 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'tags:in': 'a,b' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ 'meta:arrayContains': 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ meta: 'a' }, 'QUERY_OPERATOR_NOT_APPLICABLE'],
        [{ address: 'not an address' }, 'QUERY_OPERATOR_NOT_APPLICABLE']
      ])
    })

    it('names the operators the column does take', () => {
      expect(() => parseQuery(probe, { 'tags:contains': 'a' })).toThrow(/tags.*arrayContains, arrayContainedBy, arrayOverlaps/)
    })

    it('refuses a number its column cannot hold', async () => {
      await refusals([
        [{ code: '1.5' }, 'QUERY_INVALID_VALUE'],
        [{ code: '1e20' }, 'QUERY_INVALID_VALUE'],
        [{ code: '0x10' }, 'QUERY_INVALID_VALUE'],
        [{ code: ' ' }, 'QUERY_INVALID_VALUE'],
        [{ code: '2147483648' }, 'QUERY_INVALID_VALUE'],
        [{ 'code:between': '1..x' }, 'QUERY_INVALID_VALUE'],
        [{ 'code:in': '1,x' }, 'QUERY_INVALID_VALUE'],
        [{ small: '32768' }, 'QUERY_INVALID_VALUE'],
        [{ big: '9223372036854775808' }, 'QUERY_INVALID_VALUE'],
        [{ big: '1.5' }, 'QUERY_INVALID_VALUE'],
        // The column holds it, the number a client reads it as does not.
        [{ bigNumber: '9007199254740993' }, 'QUERY_INVALID_VALUE'],
        [{ price: 'abc' }, 'QUERY_INVALID_VALUE'],
        [{ price: 'NaN' }, 'QUERY_INVALID_VALUE'],
        [{ price: '1e999999999' }, 'QUERY_INVALID_VALUE'],
        [{ price: '1e-999999999' }, 'QUERY_INVALID_VALUE'],
        [{ ratio: '1e300' }, 'QUERY_INVALID_VALUE'],
        [{ ratio: '1e-300' }, 'QUERY_INVALID_VALUE']
      ])
    })

    it('refuses a date written in any way but the three it reads', async () => {
      await refusals(
        [
          '2026-02-31',
          '2026-13-01',
          '2026-02-31T10:00:00Z',
          '2026-03-04T10:00:00',
          '2026-03-04T10:00Z',
          '2026-03-04T24:00:00Z',
          '2026-03-04T10:00:00+99:00',
          '2026-3-4',
          '2026-03',
          '03/04/2026',
          'March 4, 2026',
          '-1',
          '+999999-01-01T00:00:00Z',
          '0000-01-01',
          '0001-01-01T00:00:00+10:00',
          '8640000000000000',
          '99999999999999999999'
        ].flatMap((value): [Record<string, unknown>, string][] => [
          [{ at: value }, 'QUERY_INVALID_VALUE'],
          [{ atText: value }, 'QUERY_INVALID_VALUE'],
          [{ day: value }, 'QUERY_INVALID_VALUE'],
          [{ dayText: value }, 'QUERY_INVALID_VALUE']
        ])
      )
    })

    it('refuses a value outside what its column can be', async () => {
      await refusals([
        [{ ref: 'abc' }, 'QUERY_INVALID_VALUE'],
        [{ mood: 'angry' }, 'QUERY_INVALID_VALUE'],
        [{ opens: '25:00' }, 'QUERY_INVALID_VALUE'],
        [{ active: 'yes' }, 'QUERY_INVALID_VALUE'],
        [{ 'name:like': 'a\\' }, 'QUERY_INVALID_VALUE'],
        [{ 'name:like': 'a\\\\\\' }, 'QUERY_INVALID_VALUE'],
        [{ name: 'a\0b' }, 'QUERY_INVALID_VALUE'],
        [{ 'tags:arrayContains': 'a\0b' }, 'QUERY_INVALID_VALUE'],
        [{ 'meta:jsonHasKey': 'a\0b' }, 'QUERY_INVALID_VALUE']
      ])
    })

    it('refuses a condition with more than one operator, which would otherwise lose one', async () => {
      await refusals([[{ 'name:eq:contains': 'row' }, 'QUERY_UNKNOWN_OPERATOR']])
    })

    it('refuses a reserved parameter it cannot read', async () => {
      await refusals([
        [{ _page: '1e300' }, 'QUERY_INVALID_PAGE'],
        [{ _page: '1.5' }, 'QUERY_INVALID_PAGE'],
        [{ _page: '0' }, 'QUERY_INVALID_PAGE'],
        [{ _page: '' }, 'QUERY_INVALID_PAGE'],
        [{ _pageSize: '2.5' }, 'QUERY_INVALID_PAGE'],
        [{ _pageSize: 'many' }, 'QUERY_INVALID_PAGE'],
        [{ _page: ['1', '2'] }, 'QUERY_DUPLICATE_CONDITION'],
        [{ _sort: ['code', 'name'] }, 'QUERY_DUPLICATE_CONDITION'],
        [{ _logic: ['a', 'b'] }, 'QUERY_DUPLICATE_CONDITION'],
        [{ _withDeleted: 'yes' }, 'QUERY_INVALID_VALUE'],
        [{ _count: 'no' }, 'QUERY_INVALID_VALUE'],
        [{ _relations: 'client' }, 'QUERY_UNKNOWN_FIELD'],
        [{ 'client.name': 'acme' }, 'QUERY_RELATION_NOT_ALLOWED']
      ])
    })

    it('runs every value its column can hold', async () => {
      for (const params of [
        { 'code:between': '1..600' },
        { 'code:gt': '-2147483648' },
        { short: 'row' },
        { 'fixed:starts': 'ab' },
        { small: '7' },
        { big: '9007199254740993' },
        { bigNumber: '7' },
        { price: '12.5' },
        { price: '1.25e1' },
        { 'price:lt': '1e300' },
        { ratio: '0.5' },
        { active: 'TRUE' },
        { day: '2026-03-04' },
        { dayText: '2026-03-04' },
        { dayText: '2026-03-04T23:00:00Z' },
        { at: '2026-03-04T10:00:00Z' },
        { at: '2026-03-04T10:00:00.000Z' },
        { at: '2026-03-04T12:00:00+02:00' },
        { at: String(Date.UTC(2026, 2, 4, 10)) },
        { at: new Date('2026-03-04T10:00:00Z') },
        { atText: '2026-03-04T10:00:00Z' },
        { atText: String(Date.UTC(2026, 2, 4, 10)) },
        { 'at:between': '2026-03-04..2026-03-05' },
        { 'at:le': '9999-12-31T23:59:59Z' },
        { ref: REF },
        { 'mood:in': 'calm,tense' },
        { opens: '10:30' },
        { 'tags:arrayOverlaps': 'a,z' },
        { 'meta:jsonHasKey': 'a' },
        { 'address:null': 'false' },
        { 'meta:null': 'false' },
        { 'name:like': 'r%' },
        { 'name:like': 'row\\\\', 'name:null': 'false' }
      ] as Record<string, unknown>[]) {
        const expected = params['name:like'] === 'row\\\\' ? 0 : ROWS
        const answer = await executeCount(handle, probe, params).catch((e: any) => e.cause?.message ?? e.message)
        expect([params, answer]).toEqual([params, expected])
      }
    })
  })

  describe('every row is on exactly one page', () => {
    const walk = async (table: any, params: Record<string, unknown>, pageSize: number, key: (row: any) => unknown) => {
      const seen: unknown[] = []
      for (let page = 1; ; page++) {
        const { records } = await executeFind<any>(handle, table, { ...params, _page: String(page), _pageSize: String(pageSize) })
        seen.push(...records.map(key))
        if (records.length < pageSize) return seen
      }
    }
    const keys = Array.from({ length: ROWS }, (_, i) => i + 1)

    it('breaks the ties of a sort with the primary key, whatever its name, in the direction of the sort', async () => {
      expect(await walk(probe, { _sort: 'at' }, 25, (r) => r.code)).toEqual(keys)
      expect(await walk(probe, { _sort: '-at' }, 25, (r) => r.code)).toEqual([...keys].reverse())
      expect(await walk(probe, { _sort: 'active,-name' }, 25, (r) => r.code)).toEqual([...keys].reverse())
    })

    it('orders by the primary key when no sort is asked', async () => {
      expect(await walk(probe, {}, 25, (r) => r.code)).toEqual(keys)
    })

    it('uses every column of a composite key', async () => {
      const seen = (await walk(pair, { _sort: 'tag' }, 7, (r) => `${r.left}${String(r.right).padStart(2, '0')}`)) as string[]
      expect(seen).toEqual([...seen].sort())
      expect(new Set(seen).size).toBe(60)
    })

    it('adds the key once when the sort names it, and nothing on a table without one', () => {
      expect(parseQuery(probe, { _sort: '-code' }).orderBy.length).toBe(1)
      expect(parseQuery(pair, { _sort: 'right' }).orderBy.length).toBe(2)
      expect(parseQuery(loose, { _sort: 'name' }).orderBy.length).toBe(1)
      expect(parseQuery(loose, {}).orderBy.length).toBe(0)
    })
  })

  describe('a long walk', () => {
    const traced = async (params: Record<string, unknown>, options = {}) => {
      const tracing = installTracing()
      try {
        const result = await probeFind(params, options)
        return { ...result, statements: tracing.spans().length }
      } finally {
        await tracing.uninstall()
      }
    }

    it('answers whether there is more, without a total, with _count=false', async () => {
      const first = await traced({ _count: 'false', _pageSize: '100' })
      expect(first.statements).toBe(1)
      expect(first.records.length).toBe(100)
      expect(first.headers).toEqual({ 'v-count': 100, 'v-page': 1, 'v-pageSize': 100, 'v-hasMore': 'true' })

      // The last page is exactly full: only the extra row tells it from the ones before.
      const last = await traced({ _count: 'false', _pageSize: '100', _page: '6' })
      expect(last.records.length).toBe(100)
      expect(last.headers['v-hasMore']).toBe('false')
      expect(last.statements).toBe(1)
    })

    it('keeps the total and its headers when nothing is asked', async () => {
      expect((await probeFind({ _pageSize: '100' })).headers).toEqual({
        'v-count': 100,
        'v-total': ROWS,
        'v-page': 1,
        'v-pageSize': 100,
        'v-pageCount': 6
      })
      expect((await probeFind({ _pageSize: '100', _count: 'true' })).headers['v-total']).toBe(ROWS)
    })

    it('refuses an offset past the ceiling, naming what to use instead', async () => {
      const saved = process.env.VOLCANIC_MAX_OFFSET
      process.env.VOLCANIC_MAX_OFFSET = '1000'
      try {
        expect(await outcome({ _page: '11', _pageSize: '100' })).toBe(0)
        expect(await outcome({ _page: '12', _pageSize: '100' })).toBe('QUERY_OFFSET_TOO_LARGE')
        expect(() => parseQuery(probe, { _page: '12', _pageSize: '100' })).toThrow(/1000.*_after/)
        // The ceiling of a route wins over the one of the deployment.
        expect(() => parseQuery(probe, { _page: '3', _pageSize: '100' }, { maxOffset: 100 })).toThrow(/100/)
      } finally {
        if (saved === undefined) delete process.env.VOLCANIC_MAX_OFFSET
        else process.env.VOLCANIC_MAX_OFFSET = saved
      }
      expect(await outcome({ _page: '1001', _pageSize: '100' })).toBe(0)
      expect(await outcome({ _page: '1002', _pageSize: '100' })).toBe('QUERY_OFFSET_TOO_LARGE')
      expect(await outcome({ _page: '9'.repeat(400) })).toBe('QUERY_OFFSET_TOO_LARGE')
    })

    it('walks the whole table with _after, in both directions', async () => {
      for (const sort of [undefined, 'code', '-code']) {
        const seen: number[] = []
        for (let more = true; more; ) {
          const params: Record<string, unknown> = { _count: 'false', _pageSize: '70' }
          if (sort) params._sort = sort
          if (seen.length) params._after = String(seen.at(-1))
          const { records, headers } = await probeFind(params)
          seen.push(...records.map((r) => r.code))
          more = headers['v-hasMore'] === 'true'
        }
        const keys = Array.from({ length: ROWS }, (_, i) => i + 1)
        expect(seen).toEqual(sort === '-code' ? keys.reverse() : keys)
      }
    })

    it('counts what the filter matches, not what is left after the cursor', async () => {
      const { records, headers } = await probeFind({ 'code:gt': '100', _after: '590', _pageSize: '25' })
      expect(records.map((r) => r.code)).toEqual([591, 592, 593, 594, 595, 596, 597, 598, 599, 600])
      expect(headers).toEqual({ 'v-count': 10, 'v-total': 500, 'v-pageSize': 25, 'v-pageCount': 20, 'v-hasMore': 'false' })
    })

    it('keeps the filter and the restriction of the route around the cursor', async () => {
      const { records } = await probeFind({ 'code:le': '20', _after: '10' }, { extraWhere: sql`${probe.code} % 2 = 0` })
      expect(records.map((r) => r.code)).toEqual([12, 14, 16, 18, 20])
      // The restriction alone, with an `or` of its own: the page starts after the cursor all the same.
      const branches = await probeFind({ _after: '10' }, { extraWhere: sql`${probe.code} = 5 or ${probe.code} = 15` })
      expect(branches.records.map((r) => r.code)).toEqual([15])
      const either = await probeFind({ 'code:eq[a]': '5', 'code:eq[b]': '15', _logic: '(a OR b)', _after: '10' })
      expect(either.records.map((r) => r.code)).toEqual([15])
    })

    it('refuses _after wherever the order is not the primary key', async () => {
      await refusals([
        [{ _after: '5', _sort: 'at' }, 'QUERY_AFTER_NOT_ALLOWED'],
        [{ _after: '5', _sort: 'code,at' }, 'QUERY_AFTER_NOT_ALLOWED'],
        [{ _after: '5', _page: '2' }, 'QUERY_AFTER_NOT_ALLOWED'],
        [{ _after: 'x' }, 'QUERY_INVALID_VALUE'],
        [{ _after: '' }, 'QUERY_EMPTY_VALUE'],
        [{ _after: ['1', '2'] }, 'QUERY_DUPLICATE_CONDITION']
      ])
      await refusals([[{ _after: 'a' }, 'QUERY_AFTER_NOT_ALLOWED']], pair)
      await refusals([[{ _after: 'a' }, 'QUERY_AFTER_NOT_ALLOWED']], loose)
      expect(() => parseQuery(user, { _after: 'a' }, { sensitiveFields: ['id'] })).toThrow(/_after/)
    })
  })
})
