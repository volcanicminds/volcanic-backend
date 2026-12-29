/* eslint-disable @typescript-eslint/no-explicit-any */
import { sql } from 'drizzle-orm'
import type { AppliedMigration, ContainerRef, Migration, MigrationRunner } from '../ports.js'
import { readMigrations, statementsOf, type MigrationFile } from './files.js'
import { envInt } from '../env.js'
import { LOCK_NOT_AVAILABLE, sqlStateOf } from '../sqlState.js'
import { readSql, transactionControl } from '../sqlText.js'
import { uuidv7 } from '../uuid.js'

//
// The migration engine.
//
// Why the framework applies the SQL itself instead of calling `drizzle-kit`'s runtime
// migrator: that migrator applies the statements of a file as they are written, into
// whatever the connection resolves. Our
// tables are built by a factory over a schema chosen at runtime, so the generated SQL is
// deliberately UNQUALIFIED and the same file has to land in `tenant_acme` one minute and in
// `tenant_globex` the next. There is no argument for that, so the engine is here.
//
// This is also the one place the session-state rule allows a `search_path`: inside a
// transaction, with `SET LOCAL`, which the commit or the rollback undoes by definition. The
// rule is not "never name a schema", it is "never leave one on a pooled connection".
//
// Four properties, and each of them is a decision:
//
//   - **the order is the folder, then the name**. Every file of the framework runs before the first
//     one of the project, whatever the two are called: a generated name decides nothing across
//     folders. So a container is current when it has applied every file of its set, and comparing
//     the newest names says nothing about that.
//   - **one transaction per migration**, not one for the whole set. A set that fails halfway
//     leaves the migrations that succeeded applied and recorded, so the next run resumes
//     instead of starting over. On a fleet of a thousand containers, "start over" means
//     "never finish".
//   - **the record is written in the same transaction as the change**. A migration that
//     applied but was not recorded would be applied twice, and the second time it fails.
//   - **an edited migration is a failure, not a skip**. The hash is compared: a file that
//     changed after it ran means the container's schema and the repository disagree about
//     what happened, and the answer to that is to stop.
//
export interface MigrationSet {
  /** `control` or `tenant`: which set this is, recorded next to each applied name. */
  readonly name: string
  /**
   * Folders read in order, framework first, consumer second. The framework
   * owns the migrations of its own tables; a consumer's entities are the consumer's to move.
   */
  readonly folders: readonly string[]
}

export interface MigrationTarget {
  /** The handle of the container to migrate. */
  handle: any
  /** The schema to run inside. */
  locator: string
  /** Gives the container back. Called once, after the last query of the run. */
  release?(): void | Promise<void>
}

export class MigrationMismatchError extends Error {
  readonly code = 'MIGRATION_CHANGED'
  constructor(name: string, container: string) {
    super(
      `Migration '${name}' was applied to '${container}' with a different content. ` +
        'A migration is immutable once it has run: add a new one instead of editing it.'
    )
    this.name = 'MigrationMismatchError'
  }
}

/** A file that already ran under another name, which the set does not have: run again, it would change the data twice. */
export class MigrationRenamedError extends Error {
  readonly code = 'MIGRATION_RENAMED'
  constructor(name: string, appliedAs: string, container: string) {
    super(
      `Migration '${name}' has the content of '${appliedAs}', which '${container}' has applied and this set does not have. ` +
        'The name of a migration is its identity: give the file its name back instead of running it again.'
    )
    this.name = 'MigrationRenamedError'
  }
}

/** A file that opens or ends a transaction would end the one it runs in, and its changes would land outside its container. */
export class MigrationTransactionError extends Error {
  readonly code = 'MIGRATION_TRANSACTION'
  constructor(name: string, folder: string, words: string) {
    super(
      `Migration '${name}' in ${folder} holds a \`${words}\`: each migration runs in a transaction of its own, opened and ` +
        'closed by the runner, and a file may not open, end or prepare one. Take the statement out; a savepoint is allowed.'
    )
    this.name = 'MigrationTransactionError'
  }
}

/** Not a broken migration: somebody was using the table for longer than the migration may wait. */
export class MigrationBlockedError extends Error {
  readonly code = 'MIGRATION_BLOCKED'
  constructor(name: string, container: string, waitedMs: number, cause: unknown) {
    super(
      `Migration '${name}' waited ${waitedMs} ms for a lock on a table of '${container}' and gave up. ` +
        'Nothing of it was applied: run the migrations again, when the container is less busy.',
      { cause }
    )
    this.name = 'MigrationBlockedError'
  }
}

/** A run was asked to stop at a migration the set does not have. */
export class MigrationUnknownError extends Error {
  readonly code = 'MIGRATION_UNKNOWN'
  constructor(name: string, set: string) {
    super(`No migration '${name}' in the '${set}' set: name one of its files, without the extension`)
    this.name = 'MigrationUnknownError'
  }
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/i

function assertLocator(locator: string): string {
  if (!IDENTIFIER.test(locator)) throw new Error(`Invalid container '${locator}'`)
  return `"${locator}"`
}

/** Every migration of a set in the order it runs: folder after folder, each sorted by name. */
export function loadSet(set: MigrationSet): MigrationFile[] {
  const seen = new Set<string>()
  const all: MigrationFile[] = []
  for (const folder of set.folders) {
    for (const file of readMigrations(folder)) {
      // A consumer cannot shadow a framework migration by reusing its name: the collision
      // would be silent, and one of the two would never run.
      if (seen.has(file.name)) throw new Error(`Duplicate migration name '${file.name}' in ${folder}`)
      seen.add(file.name)
      // Here, before any container is opened: found halfway, the files before it would have run.
      for (const statement of statementsOf(file).flatMap((text) => readSql(text))) {
        const words = transactionControl(statement)
        if (words) throw new MigrationTransactionError(file.name, folder, words)
      }
      all.push(file)
    }
  }
  return all
}

/** The files up to `name`, the whole set without one. */
function upTo(files: MigrationFile[], name: string | undefined, set: string): MigrationFile[] {
  if (!name) return files
  const last = files.findIndex((f) => f.name === name)
  if (last < 0) throw new MigrationUnknownError(name, set)
  return files.slice(0, last + 1)
}

/** What was applied, in the order of the set. A name the set does not have goes last: newer code put it there. */
function inSetOrder(rows: AppliedMigration[], files: MigrationFile[]): AppliedMigration[] {
  const place = new Map(files.map((f, i) => [f.name, i]))
  const at = (name: string) => place.get(name) ?? files.length
  return [...rows].sort((a, b) => at(a.name) - at(b.name) || (a.name < b.name ? -1 : 1))
}

/**
 * Whether a failure means "this container has no migration table yet".
 *
 * Postgres says `42P01`, and says so in words. **Only that is an answer**: every other failure
 * is rethrown, because a database that cannot be reached is not a database with nothing
 * applied. Swallowing the difference makes `pending()` list the whole set against an
 * unreachable server and `version()` report null, which is the most dangerous shape a
 * migration tool can take: it says "you have not migrated yet" to a system that has.
 */
function isMissingTable(error: unknown): boolean {
  const e = error as { code?: string; message?: string }
  if (e?.code === '42P01') return true
  return /relation .* does not exist/i.test(String(e?.message ?? ''))
}

/** What a container has already applied, of one set, in no particular order. */
async function readApplied(target: MigrationTarget, set: string): Promise<AppliedMigration[]> {
  const table = `${assertLocator(target.locator)}.migration`
  try {
    const rows: any = await target.handle.execute(
      sql.raw(`select name, hash from ${table} where "set" = '${set.replace(/'/g, "''")}'`)
    )
    return (rows?.rows ?? rows ?? []) as AppliedMigration[]
  } catch (error) {
    // An empty container has applied nothing, and the first migration of the set is what
    // creates the table this query just failed to read.
    if (isMissingTable(error) || isMissingTable((error as { cause?: unknown })?.cause)) return []
    throw error
  }
}

/**
 * Applies one migration, and records it, in a single transaction.
 *
 * The `SET LOCAL search_path` is what lets one unqualified file land in any container. It is
 * scoped to this transaction by definition of the statement, so the connection goes back to
 * the pool exactly as it came out.
 */
async function applyOne(target: MigrationTarget, set: string, file: MigrationFile): Promise<void> {
  const lockMs = envInt('MIGRATION_LOCK_TIMEOUT_MS', 10_000, { min: 100, max: 3_600_000 })
  await target.handle.transaction(async (tx: any) => {
    await tx.execute(sql.raw(`set local search_path to ${assertLocator(target.locator)}`))
    // As long as it takes to build an index, and no longer than this to get at a table in use: every
    // query that arrives after an `ALTER TABLE` waits behind it, for as long as it waits.
    await tx.execute(sql.raw(`set local statement_timeout = 0`))
    await tx.execute(sql.raw(`set local lock_timeout = ${lockMs}`))
    for (const statement of statementsOf(file)) {
      await tx.execute(sql.raw(statement))
    }
    await tx.execute(
      sql.raw(
        // Named with its schema, unlike the statements of the file: a file may move the search_path.
        `insert into ${assertLocator(target.locator)}.migration ("id", "set", "name", "hash") values ` +
          `('${uuidv7()}', '${set.replace(/'/g, "''")}', '${file.name.replace(/'/g, "''")}', '${file.hash}')`
      )
    )
  }).catch((error: unknown) => {
    if (sqlStateOf(error) === LOCK_NOT_AVAILABLE) throw new MigrationBlockedError(file.name, target.locator, lockMs, error)
    throw error
  })
}

export function createMigrationRunner(
  open: (container: ContainerRef) => Promise<MigrationTarget>,
  sets: Record<string, MigrationSet>
): MigrationRunner {
  /**
   * Which set applies: `tenant` to a container, `control` to the control plane.
   *
   * A missing set is fatal, never an empty one. "This container has nothing pending" and "no
   * migrations exist" are different facts, and answering the second with the first reports
   * success to a deployment whose tables were never created, which then fails on the first
   * query, somewhere else, saying something unrelated.
   */
  const setFor = (container: ContainerRef): MigrationSet => {
    const name = container.tenantId ? 'tenant' : 'control'
    const set = sets[name]
    if (!set) {
      throw new Error(
        `No '${name}' migrations exist. ` +
          `Generate them (\`npm run db:generate${name === 'tenant' ? ':tenant' : ''}\`) rather than starting without a schema.`
      )
    }
    return set
  }

  // Read and hashed once: the files of a running process do not change under it, and the question
  // is asked for every tenant a process serves.
  const loaded = new Map<string, MigrationFile[]>()
  const filesOf = (set: MigrationSet): MigrationFile[] => {
    const known = loaded.get(set.name)
    if (known) return known
    const files = loadSet(set)
    loaded.set(set.name, files)
    return files
  }

  /** Opens the container for `work`, and gives it back after the last query of it. */
  const on = async <T>(container: ContainerRef, work: (target: MigrationTarget) => Promise<T>): Promise<T> => {
    const target = await open(container)
    try {
      return await work(target)
    } finally {
      await target.release?.()
    }
  }

  const outstanding = async (target: MigrationTarget, container: ContainerRef, last?: string) => {
    const set = setFor(container)
    const files = filesOf(set)
    const wanted = upTo(files, last, set.name)
    const done = await readApplied(target, set.name)
    const hashes = new Map(done.map((r) => [r.name, r.hash]))
    for (const file of files) {
      const hash = hashes.get(file.name)
      if (hash !== undefined && hash !== file.hash) {
        throw new MigrationMismatchError(file.name, container.locator)
      }
    }
    // Two files with one content are two migrations as long as the set has both.
    const names = new Set(files.map((f) => f.name))
    const left = new Map(done.filter((r) => !names.has(r.name)).map((r) => [r.hash, r.name]))
    for (const file of files) {
      const appliedAs = hashes.has(file.name) ? undefined : left.get(file.hash)
      if (appliedAs !== undefined) throw new MigrationRenamedError(file.name, appliedAs, container.locator)
    }
    return { set, files, done, run: wanted.filter((f) => !hashes.has(f.name)) }
  }

  /** Before the container is opened: a missing set, or a name that is not in it, is wrong for all of them. */
  const check = (container: ContainerRef, last?: string): void => {
    const set = setFor(container)
    upTo(filesOf(set), last, set.name)
  }

  const applied = async (container: ContainerRef): Promise<AppliedMigration[]> => {
    const set = setFor(container)
    return inSetOrder(await on(container, (target) => readApplied(target, set.name)), filesOf(set))
  }

  return {
    async pending(container: ContainerRef, last?: string): Promise<Migration[]> {
      check(container, last)
      const { run } = await on(container, (target) => outstanding(target, container, last))
      return run.map((f) => ({ id: f.hash, name: f.name }))
    },

    async apply(container: ContainerRef, last?: string): Promise<string> {
      check(container, last)
      return await on(container, async (target) => {
        const { set, files, done, run } = await outstanding(target, container, last)
        for (const file of run) {
          if (globalThis.log?.i) globalThis.log.info(`Migration ${set.name}/${file.name}: applying to ${container.locator}`)
          await applyOne(target, set.name, file)
        }
        return inSetOrder([...done, ...run], files).at(-1)?.name ?? ''
      })
    },

    applied,

    unknown(container: ContainerRef, migrations: readonly AppliedMigration[]): string[] {
      const hashes = new Map(filesOf(setFor(container)).map((f) => [f.name, f.hash]))
      return migrations.filter((m) => hashes.get(m.name) !== m.hash).map((m) => m.name)
    },

    expected(container: ContainerRef): string | null {
      return filesOf(setFor(container)).at(-1)?.name ?? null
    },

    async version(container: ContainerRef): Promise<string | null> {
      return (await applied(container)).at(-1)?.name ?? null
    }
  }
}
