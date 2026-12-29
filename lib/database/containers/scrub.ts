import { getTableColumns, getTableName, sql, type Column } from 'drizzle-orm'
import { escapeIdentifier, type PostgresHandle } from '../adapters/postgres/index.js'
import { appTables, type AppTables } from '../schema/pg.js'
import { declaredFields } from '../schema/sensitive.js'

//
// What a container's package must not carry, and what it counts.
//
// The credentials are emptied, the columns stay: the dump keeps the shape of the live schema, and
// a user who comes back sets a password and a second factor on the same row through the flows that
// already exist. Nothing encrypted leaves, so no package depends on the key of the machine that
// made it. Run on a copy before a package is written, and again on the container a package was
// restored into: a package written by hand would otherwise bring its secrets in.
//

/**
 * The `password` of a user restored from a package. Not a bcrypt hash, so no password matches
 * it, and the column stays `NOT NULL`.
 */
export const RESTORED_PASSWORD = '!package: no password, reset it'

// A user's `external_id` stays: external identities and the access log point at it. An integration
// token's is renewed by the restore, through the same operation as a reissue.
//
// For each field its table declares sensitive, the columns a package carries in its place: the
// field itself, and those that mean nothing without it. `rows deleted` is a table whose rows are
// live credentials and nothing else.
const TREATMENT: { [T in keyof AppTables]?: 'rows deleted' | Record<string, { [C in keyof AppTables[T]['_']['columns']]?: string }> } = {
  user: {
    password: { password: `'${RESTORED_PASSWORD}'` },
    mfaSecret: { mfaSecret: 'null', mfaEnabled: 'false', mfaType: 'null', mfaLastUsedCounter: 'null' },
    mfaEnrolment: { mfaEnrolment: 'null' },
    resetPasswordToken: { resetPasswordToken: 'null', resetPasswordTokenAt: 'null' },
    confirmationToken: { confirmationToken: 'null' }
  },
  token: {
    pairingCodeHash: { pairingCodeHash: 'null', pairingCodeExpiresAt: 'null' }
  },
  session: 'rows deleted',
  authFlow: 'rows deleted'
}

/**
 * What the scrub does to each table of the framework, in the database's own names: the columns it
 * writes, or `null` when it deletes the rows. Throws on a sensitive field without a treatment, so
 * no package is written before somebody decides what it carries.
 */
export function scrubPlan(tables: AppTables = appTables('public')): Map<string, Record<string, string> | null> {
  const plan = new Map<string, Record<string, string> | null>()
  for (const [key, table] of Object.entries(tables)) {
    const name = getTableName(table)
    const treatment = TREATMENT[key as keyof AppTables]
    if (treatment === 'rows deleted') {
      plan.set(name, null)
      continue
    }
    for (const field of declaredFields(table)) {
      if (!treatment?.[field]) throw new Error(`'${name}.${field}' is sensitive and the scrub of a tenant's package does not say what to do with it`)
    }
    if (!treatment) continue
    const columns = getTableColumns(table) as Record<string, Column>
    const written = Object.values(treatment).flatMap((values) => Object.entries(values))
    plan.set(name, Object.fromEntries(written.map(([field, value]) => [columns[field].name, value as string])))
  }
  return plan
}

/**
 * Empties the credentials of the container `handle` opens, whose tables sit in `schema`. Only the
 * tables and columns that are there: a container at an older version may lack some.
 *
 * The application's triggers are off while it writes, in every table of the schema because a delete
 * cascades: one that names the container it was made in fails on a renamed copy, and one that writes
 * an audit row changes the counts a package is checked against. One transaction, so a failure leaves
 * them as they were.
 */
export async function scrubCredentials(handle: PostgresHandle, schema: string): Promise<void> {
  const plan = scrubPlan()
  await handle.transaction(async (tx) => {
    const present = await tx.execute<{ table_name: string; column_name: string }>(
      sql`select table_name, column_name from information_schema.columns where table_schema = ${schema}`
    )
    const triggers = await enabledTriggers(tx, schema)
    for (const { table, trigger } of triggers) await tx.execute(sql.raw(`alter table ${table} disable trigger ${trigger}`))

    for (const [table, columns] of plan) {
      const there = new Set((present.rows ?? []).filter((r) => r.table_name === table).map((r) => r.column_name))
      if (!there.size) continue
      if (!columns) {
        await tx.execute(sql.raw(`delete from ${escapeIdentifier(table)}`))
        continue
      }
      const set = Object.entries(columns)
        .filter(([name]) => there.has(name))
        .map(([name, value]) => `${escapeIdentifier(name)} = ${value}`)
      if (set.length) await tx.execute(sql.raw(`update ${escapeIdentifier(table)} set ${set.join(', ')}`))
    }

    for (const { table, trigger, enable } of triggers) await tx.execute(sql.raw(`alter table ${table} ${enable} trigger ${trigger}`))
  })
}

/** How `alter table` gives back each state of `pg_trigger.tgenabled`. */
const ENABLE: Record<string, string> = { O: 'enable', A: 'enable always', R: 'enable replica' }

/**
 * The triggers of `schema` that are on, foreign keys excluded, each with the words that turn it on
 * again as it was. A partitioned table comes before its partitions, which follow what is done to it.
 */
async function enabledTriggers(
  tx: Parameters<Parameters<PostgresHandle['transaction']>[0]>[0],
  schema: string
): Promise<{ table: string; trigger: string; enable: string }[]> {
  // Quoted by the server: the application names its tables and triggers as it likes.
  const found = await tx.execute<{ table: string; trigger: string; state: string }>(
    sql`select format('%I.%I', n.nspname, c.relname) as "table", quote_ident(t.tgname) as "trigger", t.tgenabled::text as state
        from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = ${schema} and not t.tgisinternal and t.tgenabled <> 'D'
        order by t.oid`
  )
  return (found.rows ?? []).map(({ table, trigger, state }) => ({ table: String(table), trigger: String(trigger), enable: ENABLE[String(state)] }))
}

/**
 * Exact row counts of every base table in `schema`. Exact, not planner estimates: the preview of a
 * destruction shows them to an operator about to type a slug, and a package is checked against them.
 */
export async function countRows(handle: PostgresHandle, schema: string): Promise<Record<string, number>> {
  const tables = await handle.execute<{ table_name: string; quoted: string }>(
    sql`select table_name, quote_ident(table_name) as quoted from information_schema.tables
        where table_schema = ${schema} and table_type = 'BASE TABLE' order by table_name`
  )
  const rowCounts: Record<string, number> = {}
  for (const row of tables.rows ?? []) {
    const counted = await handle.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${row.quoted}`))
    rowCounts[row.table_name] = Number(counted.rows?.[0]?.n ?? 0)
  }
  return rowCounts
}

/** The first difference between two sets of counts, or null when they are the same tables with the same rows. */
export function countsDiffer(expected: Record<string, number>, actual: Record<string, number>): string | null {
  for (const table of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (expected[table] !== actual[table]) return `${table}: ${expected[table] ?? 'absent'} expected, ${actual[table] ?? 'absent'} found`
  }
  return null
}
