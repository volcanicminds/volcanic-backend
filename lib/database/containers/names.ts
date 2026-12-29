import { getTableColumns, getTableName } from 'drizzle-orm'
import { appTables } from '../schema/pg.js'
import { PACKAGE_SCHEMA, SCRATCH_PREFIX } from './export.js'

//
// The names a tenant's container may not take.
//
// A declared name ends up in statements an operator writes by hand, in the text of dumps and in
// the lists of the server's schemas and databases. One that is also a word of the language, or a
// table or a column of the framework, reads as something else in every one of those places.
//

/** The words Postgres reserves (`pg_get_keywords()`, categories R and T): unusable as a name unless quoted. */
export const RESERVED_WORDS = new Set(
  (
    'all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column ' +
    'concurrently constraint create cross current_catalog current_date current_role current_schema current_time ' +
    'current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign freeze from ' +
    'full grant group having ilike in initially inner intersect into is isnull join lateral leading left like limit localtime ' +
    'localtimestamp natural not notnull null offset on only or order outer overlaps placing primary references returning ' +
    'right select session_user similar some symmetric system_user table tablesample then to trailing true union unique user ' +
    'using variadic verbose when where window with'
  ).split(' ')
)

/** What the server and this framework already call something: schemas under `schema`, databases under `container`. */
const TAKEN = new Set(['public', 'information_schema', 'postgres', 'template0', 'template1', PACKAGE_SCHEMA])

let ownNames: Set<string> | null = null

/** The tables of a container and their columns, as the database spells them. */
function frameworkNames(): Set<string> {
  ownNames ??= new Set(
    Object.values(appTables('public')).flatMap((table) => [getTableName(table), ...Object.values(getTableColumns(table)).map((column) => column.name)])
  )
  return ownNames
}

/** Why `locator` cannot name a container, or null. `inUse` holds the names this deployment took for itself. */
export function locatorRefusal(locator: string, inUse: readonly string[] = []): string | null {
  if (TAKEN.has(locator) || inUse.includes(locator) || locator.startsWith('pg_') || locator.startsWith(SCRATCH_PREFIX)) {
    return `'${locator}' is a name the platform keeps for itself`
  }
  if (RESERVED_WORDS.has(locator)) return `'${locator}' is a reserved word of SQL`
  if (frameworkNames().has(locator)) return `'${locator}' is the name of a table or of a column`
  return null
}
