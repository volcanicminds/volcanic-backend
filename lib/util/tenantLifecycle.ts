import fs from 'fs'
import type { ExportedArtifact, PackageProfile, Tenant, TenantHandle, TenantLifecycle, TenantPlace } from '../../types/global.js'

//
// The packages that follow a tenant's life (`TenantLifecycle`).
//
// Each runs inside the route that drives the moment, in the order given to `start()`, and its
// failure is the route's failure, named with the package: an export that left a package's data
// out, or a destruction that left it behind, would report a success that is not one. `destroy` is
// the one whose failure does not stop the others: they all run, and the route reports what is left.
//

const NAME = /^[A-Za-z0-9_-]+$/

/**
 * Checked at boot: the name ends up in the export's file names, so one that is not a file name,
 * or two packages with the same one, is an export overwriting itself.
 */
export function tenantLifecyclesOf(given: readonly TenantLifecycle[] | undefined): readonly TenantLifecycle[] {
  const lifecycles = [...(given ?? [])]
  const seen = new Set<string>()
  for (const lifecycle of lifecycles) {
    const name = String(lifecycle?.name ?? '')
    if (!NAME.test(name)) throw new Error(`tenantLifecycles: '${name}' is not a valid name (letters, digits, '-' and '_')`)
    if (seen.has(name)) throw new Error(`tenantLifecycles: '${name}' is given twice`)
    seen.add(name)
  }
  return Object.freeze(lifecycles)
}

async function named<T>(lifecycle: TenantLifecycle, moment: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new Error(`Tenant lifecycle '${lifecycle.name}' failed to ${moment}: ${(error as Error)?.message}`, { cause: error })
  }
}

/**
 * Runs every `create`. Each package is pushed on `started` BEFORE it runs, so the one that fails
 * is undone with the others: it may have written half of what it meant to.
 */
export async function createInPackages(
  lifecycles: readonly TenantLifecycle[],
  place: TenantPlace,
  handle: TenantHandle,
  started: TenantLifecycle[]
): Promise<void> {
  for (const lifecycle of lifecycles) {
    if (!lifecycle.create) continue
    started.push(lifecycle)
    await named(lifecycle, 'create', () => lifecycle.create!(place, handle))
  }
}

/**
 * Runs every `export`, each writing next to the dump at `<dump without extension>.<name>`. On a
 * failure the dump and what the packages wrote are removed before the error goes on: an export
 * missing part of the tenant must not sit in the directory looking like a whole one.
 */
export async function exportFromPackages(lifecycles: readonly TenantLifecycle[], tenant: Tenant, dump: string): Promise<ExportedArtifact[]> {
  const stem = dump.replace(/\.[^./]+$/, '')
  const artifacts: ExportedArtifact[] = []
  try {
    for (const lifecycle of lifecycles) {
      if (!lifecycle.export) continue
      // Listed before it runs, so a package that fails halfway is cleaned up with the rest.
      const artifact: ExportedArtifact = { name: lifecycle.name, path: `${stem}.${lifecycle.name}`, bytes: 0 }
      artifacts.push(artifact)
      artifact.bytes = await named(lifecycle, 'export', () => lifecycle.export!(tenant, artifact.path))
    }
    return artifacts
  } catch (error) {
    for (const written of [dump, ...artifacts.map((a) => a.path)]) fs.rmSync(written, { recursive: true, force: true })
    throw error
  }
}

/** What each package says of itself for the manifest; null for one without `describe`. */
export async function describePackages(
  lifecycles: readonly TenantLifecycle[],
  tenant: Tenant
): Promise<Map<string, Record<string, unknown> | null>> {
  const described = new Map<string, Record<string, unknown> | null>()
  for (const lifecycle of lifecycles) {
    described.set(lifecycle.name, lifecycle.describe ? await named(lifecycle, 'describe', () => lifecycle.describe!(tenant)) : null)
  }
  return described
}

/**
 * Runs every `pack` on the scratch copy of an export, in order, and answers the names of the
 * packages that wrote values to encrypt again: the manifest records them for the restore.
 */
export async function packInPackages(
  lifecycles: readonly TenantLifecycle[],
  tenant: Tenant,
  handle: TenantHandle,
  profile: PackageProfile
): Promise<Set<string>> {
  const unpack = new Set<string>()
  for (const lifecycle of lifecycles) {
    if (!lifecycle.pack) continue
    if ((await named(lifecycle, 'pack', () => lifecycle.pack!(tenant, handle, profile))) === true) unpack.add(lifecycle.name)
  }
  return unpack
}

/**
 * The packages a restore cannot rebuild, given the parts the export holds and the packages whose
 * values wait to be encrypted again: a package not in this build, a part without `restore`, a
 * value in clear without `unpack`. Checked before anything is built.
 */
export function unrestorable(lifecycles: readonly TenantLifecycle[], parts: readonly string[], unpack: readonly string[] = []): string[] {
  const of = (name: string) => lifecycles.find((l) => l.name === name)
  const missing = [...parts.filter((name) => !of(name)?.restore), ...unpack.filter((name) => !of(name)?.unpack)]
  return [...new Set(missing)]
}

/**
 * Runs `unpack` for the packages the manifest names, in the order of `start()`: before `restore`
 * and `create`, which then find their data as the live container had it.
 */
export async function unpackInPackages(
  lifecycles: readonly TenantLifecycle[],
  place: TenantPlace,
  handle: TenantHandle,
  unpack: readonly string[]
): Promise<void> {
  for (const lifecycle of lifecycles) {
    if (unpack.includes(lifecycle.name)) await named(lifecycle, 'unpack', () => lifecycle.unpack!(place, handle))
  }
}

/**
 * The creation's step for a restored tenant: `restore` from its part for a package the export holds
 * one for, `create` for the others. Pushed on `started` before each runs, as on a creation.
 */
export async function restoreInPackages(
  lifecycles: readonly TenantLifecycle[],
  place: TenantPlace,
  handle: TenantHandle,
  parts: ReadonlyMap<string, string>,
  started: TenantLifecycle[]
): Promise<void> {
  for (const lifecycle of lifecycles) {
    const source = parts.get(lifecycle.name)
    if (source) {
      started.push(lifecycle)
      await named(lifecycle, 'restore', () => lifecycle.restore!(place, handle, source))
    } else if (lifecycle.create) {
      started.push(lifecycle)
      await named(lifecycle, 'create', () => lifecycle.create!(place, handle))
    }
  }
}

/**
 * Runs every `destroy`, in order, whatever the others did. Never throws: the container is gone by
 * then, or a failure that is the one to report is on its way out. Returns the messages of what
 * could not be removed, for the caller to say out loud; `destroy` is idempotent, so running all of
 * them again completes it.
 */
export async function destroyInPackages(lifecycles: readonly TenantLifecycle[], place: TenantPlace): Promise<string[]> {
  const failures: string[] = []
  for (const lifecycle of lifecycles) {
    if (!lifecycle.destroy) continue
    try {
      await named(lifecycle, 'destroy', () => lifecycle.destroy!(place))
    } catch (error) {
      failures.push((error as Error).message)
    }
  }
  return failures
}

/** Undoes a creation or a restore that failed: every package that started, last first. */
export const undoPackages = (started: readonly TenantLifecycle[], place: TenantPlace): Promise<string[]> =>
  destroyInPackages([...started].reverse(), place)
