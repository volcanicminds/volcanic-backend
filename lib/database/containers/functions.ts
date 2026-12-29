import { sql } from 'drizzle-orm'
import type { PostgresHandle } from '../adapters/postgres/index.js'

//
// The functions of a container that are tied to its name.
//
// `ALTER SCHEMA … RENAME` moves everything the catalog knows by reference, and a function's text is
// not among it: written `insert into acme.audit …`, or with `set search_path = acme`, the function
// of a container restored as `acme_2` still writes into `acme`, which belongs to another tenant.
// Only the text of the function says so, and nobody can rewrite it safely, so the package names
// these functions and an import under another name is refused.
//

/**
 * The names of the functions of `locator` whose text, or whose `SET` clauses, hold the locator as
 * an identifier, quoted or not. `acme_2` does not hold `acme`; a comment, a string or `acme$x`
 * does, since telling them apart takes a parser of every language a function is written in: one
 * reported for nothing refuses a restore, one missed writes into another tenant.
 *
 * A name put together at run time (`'ac' || 'me'`) is not found, and neither is the text a
 * function reads from a table. A body in standard SQL (`begin atomic`) has no text and follows the
 * rename.
 */
export async function functionsNaming(handle: Pick<PostgresHandle, 'execute'>, locator: string): Promise<string[]> {
  // A locator is letters, digits and `_` (`assertLocator`), so nothing in it means anything to the pattern.
  const pattern = `(^|[^a-z0-9_])${locator}($|[^a-z0-9_])`
  const found = await handle.execute<{ name: string }>(sql`
    select distinct p.proname as name
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = ${locator}
       and (p.prosrc ~* ${pattern} or array_to_string(p.proconfig, E'\n') ~* ${pattern})
     order by 1`)
  return (found.rows ?? []).map((row) => row.name)
}
