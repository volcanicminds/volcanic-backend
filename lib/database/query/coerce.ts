import type { Column } from 'drizzle-orm'
import { queryError } from './errors.js'

//
// What a column can be compared with (docs/MAGIC_QUERY_V5.md §4 and §6).
//
// The kind comes from the SQL type, because it is the database that refuses an operator or a
// value: `timestamp` read as a string and `timestamp` read as a `Date` take the same operators
// and the same dates. The JavaScript type only decides the shape the value is handed over in.
//
export type ColumnKind = 'text' | 'integer' | 'decimal' | 'boolean' | 'date' | 'uuid' | 'enum' | 'time' | 'array' | 'json' | 'opaque'

const KINDS: Record<string, ColumnKind> = {
  text: 'text',
  varchar: 'text',
  'character varying': 'text',
  char: 'text',
  character: 'text',
  citext: 'text',
  smallint: 'integer',
  smallserial: 'integer',
  integer: 'integer',
  serial: 'integer',
  bigint: 'integer',
  bigserial: 'integer',
  numeric: 'decimal',
  decimal: 'decimal',
  real: 'decimal',
  'double precision': 'decimal',
  boolean: 'boolean',
  date: 'date',
  timestamp: 'date',
  'timestamp with time zone': 'date',
  'timestamp without time zone': 'date',
  uuid: 'uuid',
  time: 'time',
  // The only array the operators can read: they cast their value to `text[]`.
  'text[]': 'array',
  // Not `json`, which has no key operators and no equality in Postgres.
  jsonb: 'json'
}

/** The SQL type without its length, precision or scale: `numeric(8, 2)` is `numeric`. */
const baseType = (column: Column): string =>
  column
    .getSQLType()
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** `opaque` is a type no value of which can be checked here: only `:null` applies to it. */
export function kindOf(column: Column): ColumnKind {
  if (column.columnType === 'PgEnumColumn') return 'enum'
  const type = baseType(column)
  return Object.hasOwn(KINDS, type) ? KINDS[type] : 'opaque'
}

const invalid = (column: Column, expected: string) => queryError('QUERY_INVALID_VALUE', `'${column.name}' ${expected}`)

const INTEGER = /^[+-]?\d+$/
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const INTEGER_BITS: Record<string, bigint> = { smallint: 15n, smallserial: 15n, integer: 31n, serial: 31n }

function toInteger(column: Column, raw: string): unknown {
  // Finite first: a number of thousands of digits must not reach BigInt.
  if (!INTEGER.test(raw) || !Number.isFinite(Number(raw))) throw invalid(column, 'is a whole number')
  const value = BigInt(raw.replace('+', ''))
  const limit = 2n ** (INTEGER_BITS[baseType(column)] ?? 63n)
  if (value < -limit || value >= limit) throw invalid(column, 'cannot hold a number this large')
  if (column.dataType === 'bigint') return value
  if (column.dataType !== 'number') return raw
  if (!Number.isSafeInteger(Number(value))) throw invalid(column, 'cannot be read exactly as a number this large')
  return Number(value)
}

function toDecimal(column: Column, raw: string): unknown {
  if (!DECIMAL.test(raw)) throw invalid(column, 'is a number')
  const value = baseType(column) === 'real' ? Math.fround(Number(raw)) : Number(raw)
  // Past what the type holds, or so small that it reads as the zero it is not.
  const written = raw.split(/e/i)[0]
  if (!Number.isFinite(value) || (value === 0 && /[1-9]/.test(written))) throw invalid(column, 'is a number out of range')
  if (column.dataType === 'bigint') {
    if (!INTEGER.test(raw)) throw invalid(column, 'is a whole number')
    return BigInt(raw.replace('+', ''))
  }
  return column.dataType === 'number' ? Number(raw) : raw
}

const EPOCH = /^\d+$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const INSTANT = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const DATE_FORMS = 'is a date: use YYYY-MM-DD, a full ISO instant with Z or an offset, or epoch milliseconds'

/** `2026-02-31` parses as 3 March: a day is real only when it comes back as it was written. */
const isDay = (day: string): boolean => {
  const at = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day)
}

function toDate(column: Column, raw: string): unknown {
  // All digits means epoch MILLISECONDS. Left to `new Date(string)`, '1500' would be the
  // year 1500 and a client sending a timestamp would get eight centuries of nonsense back
  // with no error.
  const day = DAY.test(raw) ? raw : INSTANT.exec(raw)?.[1]
  if (!EPOCH.test(raw) && !(day && isDay(day))) throw invalid(column, DATE_FORMS)

  const at = EPOCH.test(raw) ? new Date(Number(raw)) : new Date(raw)
  const year = at.getUTCFullYear()
  // Outside these years the ISO form is not one Postgres reads. A failed parse is NaN, and stops here too.
  if (!(year >= 1 && year <= 9999)) throw invalid(column, DATE_FORMS)

  if (column.dataType === 'date') return at
  return baseType(column) === 'date' ? at.toISOString().slice(0, 10) : at.toISOString()
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?$/

/** `true` or `false`, in any case; undefined for anything else. */
export function readBoolean(raw: string): boolean | undefined {
  const lower = raw.toLowerCase()
  return lower === 'true' ? true : lower === 'false' ? false : undefined
}

/** Coercion is driven by the COLUMN, not by the shape of the string (docs/MAGIC_QUERY_V5.md §6). */
export function coerce(column: Column, raw: string): unknown {
  switch (kindOf(column)) {
    case 'boolean': {
      const value = readBoolean(raw)
      if (value === undefined) throw invalid(column, 'is a boolean: use true or false')
      return value
    }
    case 'integer':
      return toInteger(column, raw)
    case 'decimal':
      return toDecimal(column, raw)
    case 'date':
      return toDate(column, raw)
    case 'uuid':
      if (!UUID.test(raw)) throw invalid(column, 'is a uuid')
      return raw
    case 'time':
      if (!TIME.test(raw)) throw invalid(column, 'is a time of day: use HH:MM or HH:MM:SS')
      return raw
    case 'enum':
      if (!column.enumValues?.includes(raw)) throw invalid(column, `is one of ${column.enumValues?.join(', ')}`)
      return raw
    // The string as written: `code:eq=0042` must not lose its leading zeros, and on a text
    // column the word `null` is the word, not SQL NULL. `:null=true` is how one asks for NULL,
    // which is unambiguous and works on every column type.
    case 'text':
    case 'array':
    case 'json':
    case 'opaque':
      return raw
  }
}
