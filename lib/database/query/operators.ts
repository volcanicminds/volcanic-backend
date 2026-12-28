import { sql, eq, ne, gt, gte, lt, lte, inArray, notInArray, isNull, isNotNull, between, not, type SQL } from 'drizzle-orm'
import type { Column } from 'drizzle-orm'
import { queryError } from './errors.js'
import { coerce, kindOf, readBoolean, type ColumnKind } from './coerce.js'

//
// The operator catalogue (docs/MAGIC_QUERY_V5.md §4).
//
// Naming rule, without exceptions: the base form is case-SENSITIVE, the `i` suffix makes it
// insensitive, the `n` prefix negates it. Case is a property of the operator, visible in the
// URL, and never of an environment variable: the same URL returns the same results on every
// server.
//
// Each operator works in two steps, so that a list query can keep its statement (index.ts):
// `bind` validates and coerces the raw value, and raises every error a condition can raise;
// `render` writes the SQL from the bound shape alone, with `arg(i)` standing for the i-th value.
// Whatever `render` writes differently must show in the `variant`, because two conditions with
// the same operator and variant share a statement.
//
// Each operator also declares the kinds of column it `accepts`. Postgres has no such operator for
// the others and answers with an error of its own, which a caller would read as a server fault.
//
export interface OperatorContext {
  column: Column
  /** The raw string from the query string, already checked for emptiness. */
  raw: string
}

export interface Bound {
  variant: string
  values: unknown[]
  /** True when `render` binds the values with the column's encoder, `arg(i, column)`. */
  typed: boolean
}

/** The i-th bound value, typed by `column` when given (the column's encoder runs on it). */
export type Arg = (index: number, column?: Column) => SQL

export interface Operator {
  name: string
  accepts: readonly ColumnKind[]
  bind(ctx: OperatorContext): Bound
  render(column: Column, variant: string, arg: Arg): SQL
}

const TEXT: readonly ColumnKind[] = ['text']
/** The kinds with one value that has an order and an equality. */
const SCALAR: readonly ColumnKind[] = ['text', 'integer', 'decimal', 'boolean', 'date', 'uuid', 'enum', 'time']
const ANY: readonly ColumnKind[] = [...SCALAR, 'array', 'json', 'opaque']

const LIKE_ESCAPE = /[\\%_]/g

/** Escapes the wildcards of a LIKE pattern, so the `%` of `amount:contains=50%` is not a wildcard. */
export const escapeLike = (value: string) => value.replace(LIKE_ESCAPE, (c) => `\\${c}`)

const list = (ctx: OperatorContext): unknown[] => {
  const parts = ctx.raw.split(',')
  if (parts.some((p) => p.length === 0)) {
    throw queryError('QUERY_EMPTY_VALUE', `a list value of '${ctx.column.name}' is empty`)
  }
  return parts.map((p) => coerce(ctx.column, p))
}

const boolValue = (ctx: OperatorContext): boolean => {
  const value = readBoolean(ctx.raw)
  if (value === undefined) throw queryError('QUERY_INVALID_VALUE', `'${ctx.column.name}' with this operator takes true or false`)
  return value
}

const one = (value: unknown): Bound => ({ variant: '', values: [value], typed: false })
const flag = (ctx: OperatorContext): Bound => ({ variant: String(boolValue(ctx)), values: [], typed: false })
const indices = (count: number) => Array.from({ length: count }, (_, i) => i)

// --- text matching --------------------------------------------------------------------
const likeSensitive = (column: Column, pattern: SQL): SQL => sql`${column} like ${pattern} escape '\\'`
const likeInsensitive = (column: Column, pattern: SQL): SQL => sql`${column} ilike ${pattern} escape '\\'`

const patterns = {
  contains: (v: string) => `%${escapeLike(v)}%`,
  starts: (v: string) => `${escapeLike(v)}%`,
  ends: (v: string) => `%${escapeLike(v)}`,
  like: (v: string) => v // the caller's wildcards are the intent: not escaped
}

type PatternKind = keyof typeof patterns

/** An odd number of trailing backslashes: Postgres refuses the pattern. */
const OPEN_ESCAPE = /(?<!\\)(?:\\\\)*\\$/

function textOperator(name: string, kind: PatternKind, insensitive: boolean, negated: boolean): Operator {
  return {
    name,
    accepts: TEXT,
    bind: (ctx) => {
      if (kind === 'like' && OPEN_ESCAPE.test(ctx.raw)) {
        throw queryError('QUERY_INVALID_VALUE', `the pattern of '${ctx.column.name}' ends with an escape that escapes nothing`)
      }
      return one(patterns[kind](ctx.raw))
    },
    render(column, _variant, arg) {
      const condition = insensitive ? likeInsensitive(column, arg(0)) : likeSensitive(column, arg(0))
      return negated ? (not(condition) as SQL) : condition
    }
  }
}

// --- array and json operators ---------------------------------------------------------
// A JS array interpolated into `sql` becomes a list, `($1, $2)`, which no cast turns into an
// array: the values go as ONE parameter, which the driver sends as an array literal.
const arrayOperator = (name: string, operator: string): Operator => ({
  name,
  accepts: ['array'],
  bind: (ctx) => one(ctx.raw.split(',')),
  render: (column, _variant, arg) => sql`${column} ${sql.raw(operator)} ${arg(0)}::text[]`
})

const jsonKeyOperator = (name: string, operator: string, many: boolean): Operator => ({
  name,
  accepts: ['json'],
  bind: (ctx) => one(many ? ctx.raw.split(',') : ctx.raw),
  render: (column, _variant, arg) =>
    many ? sql`${column} ${sql.raw(operator)} ${arg(0)}::text[]` : sql`${column} ${sql.raw(operator)} ${arg(0)}`
})

const comparison = (name: string, compare: (column: Column, value: SQL) => SQL): Operator => ({
  name,
  accepts: SCALAR,
  bind: (ctx) => ({ variant: '', values: [coerce(ctx.column, ctx.raw)], typed: true }),
  render: (column, _variant, arg) => compare(column, arg(0, column))
})

/** A list: its length is the variant, since `in ($1, $2)` and `in ($1, $2, $3)` are two statements. */
const membership = (name: string, negated: boolean): Operator => ({
  name,
  accepts: SCALAR,
  bind: (ctx) => {
    const values = list(ctx)
    return { variant: String(values.length), values, typed: true }
  },
  render: (column, variant, arg) => {
    const args = indices(Number(variant)).map((i) => arg(i, column))
    return (negated ? notInArray(column, args) : inArray(column, args)) as SQL
  }
})

/** The range separator is `..`: with `:` an ISO timestamp would split the condition apart. */
const range = (name: string, negated: boolean): Operator => ({
  name,
  accepts: SCALAR,
  bind: (ctx) => {
    const parts = ctx.raw.split('..')
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw queryError('QUERY_INVALID_RANGE', `'${ctx.column.name}' takes a range written as from..to`)
    }
    return { variant: '', values: [coerce(ctx.column, parts[0]), coerce(ctx.column, parts[1])], typed: true }
  },
  render: (column, _variant, arg) => {
    const condition = between(column, arg(0, column), arg(1, column))
    return (negated ? not(condition) : condition) as SQL
  }
})

export const OPERATORS: Record<string, Operator> = {
  // null and empty
  null: {
    name: 'null',
    accepts: ANY,
    bind: flag,
    render: (column, variant) => (variant === 'true' ? isNull(column) : isNotNull(column))
  },
  empty: {
    name: 'empty',
    accepts: TEXT,
    bind: flag,
    render: (column, variant) => (variant === 'true' ? eq(column, '' as never) : ne(column, '' as never))
  },

  // equality and set membership
  eq: comparison('eq', (column, value) => eq(column, value)),
  neq: comparison('neq', (column, value) => ne(column, value)),
  eqi: {
    name: 'eqi',
    accepts: TEXT,
    bind: (ctx) => one(escapeLike(ctx.raw)),
    render: (column, _variant, arg) => likeInsensitive(column, arg(0))
  },
  neqi: {
    name: 'neqi',
    accepts: TEXT,
    bind: (ctx) => one(escapeLike(ctx.raw)),
    render: (column, _variant, arg) => not(likeInsensitive(column, arg(0))) as SQL
  },
  in: membership('in', false),
  nin: membership('nin', true),

  // comparison
  gt: comparison('gt', (column, value) => gt(column, value)),
  ge: comparison('ge', (column, value) => gte(column, value)),
  lt: comparison('lt', (column, value) => lt(column, value)),
  le: comparison('le', (column, value) => lte(column, value)),
  between: range('between', false),
  nbetween: range('nbetween', true),

  // arrays and json
  arrayContains: arrayOperator('arrayContains', '@>'),
  arrayContainedBy: arrayOperator('arrayContainedBy', '<@'),
  arrayOverlaps: arrayOperator('arrayOverlaps', '&&'),
  jsonHasKey: jsonKeyOperator('jsonHasKey', '?', false),
  jsonHasAllKeys: jsonKeyOperator('jsonHasAllKeys', '?&', true),
  jsonHasAnyKey: jsonKeyOperator('jsonHasAnyKey', '?|', true)
}

// text operators, generated so the naming rule cannot drift from the catalogue
for (const kind of ['contains', 'starts', 'ends', 'like'] as PatternKind[]) {
  OPERATORS[kind] = textOperator(kind, kind, false, false)
  OPERATORS[`${kind}i`] = textOperator(`${kind}i`, kind, true, false)
  OPERATORS[`n${kind}`] = textOperator(`n${kind}`, kind, false, true)
  OPERATORS[`n${kind}i`] = textOperator(`n${kind}i`, kind, true, true)
}

export function operatorFor(name: string): Operator {
  if (!Object.hasOwn(OPERATORS, name)) {
    // Names are matched exactly, case included, and the catalogue is not all lowercase
    // (`arrayContains`, `jsonHasKey`): the rule is exactness, and the helpful answer to a
    // wrongly cased name is the name it was meant to be.
    const meant = Object.keys(OPERATORS).find((known) => known.toLowerCase() === name.toLowerCase())
    throw queryError(
      'QUERY_UNKNOWN_OPERATOR',
      meant
        ? `'${name}' is not an operator: names are matched exactly, did you mean '${meant}'?`
        : `'${name}' is not an operator (names are matched exactly, case included)`
    )
  }
  return OPERATORS[name]
}

/** Binds the value of a condition, once the column is of a kind the operator accepts. */
export function bindCondition(operator: Operator, field: string, ctx: OperatorContext): Bound {
  const kind = kindOf(ctx.column)
  if (!operator.accepts.includes(kind)) {
    const usable = Object.values(OPERATORS).filter((o) => o.accepts.includes(kind))
    throw queryError(
      'QUERY_OPERATOR_NOT_APPLICABLE',
      `'${operator.name}' does not apply to the type of '${field}', which takes ${usable.map((o) => o.name).join(', ')}`
    )
  }
  refuseNul(field, ctx.raw)
  return operator.bind(ctx)
}

/** Postgres stores no NUL in any type and fails the statement that carries one. */
export function refuseNul(field: string, raw: string): void {
  if (raw.includes('\0')) throw queryError('QUERY_INVALID_VALUE', `the value of '${field}' contains a NUL character`)
}
