/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyInstance } from 'fastify'
import { tenantsConfig } from '../util/tenancy.js'

//
// The instance does not serve traffic on a schema its code does not match.
//
// This is fail-closed applied to the schema: a mismatch is not a warning, it is a refusal to
// start. The failure mode it removes is the quiet one. A process that boots against an older
// schema does not crash; it answers requests, writes rows into columns that mean something
// else, and is discovered later by the data.
//
// Two planes, two treatments, and the asymmetry is deliberate:
//
//   - the CONTROL plane is one database, migrated once, before the code that needs it. If it
//     is behind, nothing this process does is trustworthy, so the process does not start;
//   - a TENANT container is one of many, and they are migrated over time. One container being
//     behind must not take the other nine hundred down with it: it is refused at resolution,
//     with an explicit error and a log line, and the rest keep serving.
//
/**
 * What the two checks ask of the data layer's migrations, restated because the core may not
 * import `lib/database/ports.ts`. Absent when no data layer was injected. Both ask `pending`, and
 * `version` only names what they found: the newest name says nothing about the files before it.
 */
export interface SchemaVersionPort {
  pending(container: { tenantId?: string; locator: string }): Promise<{ name: string }[]>
  version(container: { tenantId?: string; locator: string }): Promise<string | null>
  /** Asked at boot for the control plane alone, to name what is applied and has no file here. */
  applied(container: { tenantId?: string; locator: string }): Promise<{ name: string; hash: string }[]>
  unknown(container: { tenantId?: string; locator: string }, migrations: readonly { name: string; hash: string }[]): string[]
}

/** What keeps the code off a container, or null when it has applied every migration of its set. */
export async function schemaProblem(migrations: SchemaVersionPort, container: { tenantId?: string; locator: string }): Promise<string | null> {
  const pending = await migrations.pending(container)
  if (!pending.length) return null
  const at = (await migrations.version(container)) ?? 'no migration'
  return `is at ${at} and has ${pending.length} migration(s) to apply: ${pending.map((m) => m.name).join(', ')}`
}

/** A container that ran a file whose content, or whose name, is another one: no migration brings it back in line. */
export const migrationChanged = (error: unknown): boolean =>
  ['MIGRATION_CHANGED', 'MIGRATION_RENAMED'].includes(String((error as { code?: unknown } | null)?.code))

export const migrationsOf = (server: FastifyInstance): SchemaVersionPort | undefined =>
  (server as unknown as Record<string, SchemaVersionPort | undefined>)?.['migrations']

export interface SchemaCheckOptions {
  /** Called instead of process.exit(1) on the fail-fast path (injected by tests). */
  onFatal?: (message: string) => void
}

/** `checkOnResolve` and `refuseStartIfControlBehind`, both default true. */
export function migrationChecks(): { onResolve: boolean; onBoot: boolean } {
  const declared = tenantsConfig()?.migrations ?? {}
  return {
    onResolve: declared.checkOnResolve !== false,
    onBoot: declared.refuseStartIfControlBehind !== false
  }
}

/**
 * Refuses to boot when the control plane is behind the code.
 *
 * A deployment without a `tenants` block has nowhere to declare the flag, and that is the
 * right answer rather than a gap: with one container and one schema, running the new code
 * against the old tables has no staged-rollout reading. Migrate first.
 */
export async function assertControlSchemaCurrent(server: FastifyInstance, opts: SchemaCheckOptions = {}): Promise<void> {
  const migrations = migrationsOf(server)
  if (!migrations?.pending) return // no data layer: nothing to be behind

  const onFatal =
    opts.onFatal ||
    ((message: string) => {
      if (log?.f) log.fatal(message)
      process.exit(1)
    })

  const schema = (global as any).config?.options?.control?.schema || 'public'
  const container = { locator: schema }

  let behind: string | null
  let version: string | null = null
  let missing: string[]
  try {
    behind = await schemaProblem(migrations, container)
    const applied = await migrations.applied(container)
    if (!behind) version = applied.at(-1)?.name ?? null
    missing = migrations.unknown(container, applied)
  } catch (e) {
    // The flag below does not reach this one: it lets a rollout run ahead of the schema, and here
    // the schema and the code disagree about a migration that has already run.
    if (migrationChanged(e)) return onFatal(`Startup: the control plane '${schema}' does not match this code. ${(e as Error).message}`)
    // Unreachable is not "up to date", and it is not "behind" either. It is a database this
    // process cannot serve from, and saying which of the three is the point.
    return onFatal(
      `Startup: cannot read the schema version of the control plane '${schema}': ${(e as Error)?.message}`
    )
  }

  // Not a refusal: the schema has what the code needs, and newer code may have run here before a rollback.
  if (missing.length && log?.w) {
    log.warn(
      `Schema 🧱 control plane '${schema}' has applied ${missing.length} migration(s) this installation has no file for: ` +
        `${missing.join(', ')}. Put the files back: this code cannot say what they did.`
    )
  }

  if (!behind) {
    if (log?.i) log.info(`Schema 🧱 control plane at ${version ?? 'no migration'}`)
    return
  }

  if (!migrationChecks().onBoot) {
    if (log?.w) log.warn(`Schema 🧱 control plane ${behind}. Serving anyway because refuseStartIfControlBehind is false.`)
    return
  }

  onFatal(
    `Startup: the control plane '${schema}' ${behind}. ` +
      'Run `npx volcanic migrate --control` before starting. ' +
      'To serve anyway during a staged rollout, set tenants.migrations.refuseStartIfControlBehind to false.'
  )
}
