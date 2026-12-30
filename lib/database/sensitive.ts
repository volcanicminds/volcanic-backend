import type { Table } from 'drizzle-orm'
import { appTables } from './schema/pg.js'
import { declaredFields, fieldsDeclaredAnywhere } from './schema/sensitive.js'

/**
 * The credentials of a `user`, protected by name in every table, whether it declares them or not.
 * `confirmationToken` is no column: a created account is answered with the token it is mailed, in clear.
 */
export const DEFAULT_SENSITIVE_FIELDS: readonly string[] = [...declaredFields(appTables('public').user), 'confirmationToken']

/**
 * The fields of `table` that never leave the data layer: the default ones, those the table
 * declares, and `added`, which can only add.
 *
 * With `null`, for a table known only by the name somebody gave it, the answer is every field
 * declared by any table: a secret is not missed because its table could not be found.
 */
export const sensitiveFieldsOf = (table: Table | null, added: readonly string[] = []): Set<string> =>
  new Set([...DEFAULT_SENSITIVE_FIELDS, ...(table ? declaredFields(table) : fieldsDeclaredAnywhere()), ...added])
