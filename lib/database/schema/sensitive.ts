import { getTableColumns, getTableName, type Table } from 'drizzle-orm'

//
// Which columns of a table hold a secret, or the hash of one. The declaration sits beside the
// table, and whoever has to keep a secret in its place reads it: the query layer, the change
// tracker and the scrub of a tenant's package.
//
// It is kept on the table object, under a registered symbol: an alias of the table answers with
// it too, and so does a table built by another copy of this module.
//
const FIELDS = Symbol.for('@volcanicminds/backend:sensitive')

const everywhere = new Set<string>()

/**
 * Declares `fields` of `table` sensitive, by the names a client sees (`secretKey`, not
 * `secret_key`). Declarations add up: nothing takes a name away.
 */
export function sensitive<T extends Table>(table: T, ...fields: (keyof T['_']['columns'] & string)[]): T {
  const columns = getTableColumns(table)
  for (const field of fields) {
    if (!Object.hasOwn(columns, field)) throw new Error(`'${field}' is declared sensitive and is not a column of '${getTableName(table)}'`)
    everywhere.add(field)
  }
  Object.defineProperty(table, FIELDS, { value: [...declaredFields(table), ...fields], configurable: true })
  return table
}

/** The fields `table` declares sensitive. */
export const declaredFields = (table: Table): readonly string[] =>
  (table as unknown as Record<symbol, readonly string[] | undefined>)[FIELDS] ?? []

/** Every field any table of the process declares sensitive. */
export const fieldsDeclaredAnywhere = (): ReadonlySet<string> => everywhere
