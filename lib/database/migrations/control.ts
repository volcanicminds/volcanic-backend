import type { ContainerRef, MigrationRunner } from '../ports.js'
import { wholeNumber } from '../env.js'

//
// Bringing the CONTROL plane to the current schema version: `npx volcanic migrate --control`, and
// the only way there is.
//
// A command of its own beside the fleet's: one database that either worked or did not needs no
// snapshot reference, no resuming and no concurrency. It takes the same lock as the fleet, because
// two deploys that start together find the same list to apply: the second waits, reads the list
// again and finds it empty. Reading it before the lock would make the second fail on the first
// `CREATE TABLE`, in a deploy where nothing is wrong.
//
export interface ControlDeps {
  migrations: Pick<MigrationRunner, 'pending' | 'apply' | 'version'>
  /** The control plane, by the schema it lives in. */
  container: ContainerRef
  /** Runs under the advisory lock of the container, or answers null when somebody else has it. */
  withContainerLock<T>(locator: string, fn: () => Promise<T>): Promise<T | null>
}

export interface ControlOptions {
  /** Lists what would be applied and touches nothing. Takes no lock. */
  dryRun?: boolean
  /** How long another run on the same control plane is waited for, a whole number from 0. */
  waitMs?: number
}

export interface ControlResult {
  dryRun: boolean
  /** What was applied, or with `dryRun` what would be. */
  migrations: string[]
  version: string | null
}

export class ControlLockedError extends Error {
  readonly code = 'MIGRATION_LOCKED'
  constructor(locator: string, seconds: number) {
    super(`Another run is still migrating the control plane '${locator}' after ${seconds} seconds: wait for it to end, then run this again`)
    this.name = 'ControlLockedError'
  }
}

const WAIT_MS = 10 * 60_000
const RETRY_MS = 500

export async function migrateControl(deps: ControlDeps, options: ControlOptions = {}): Promise<ControlResult> {
  const { migrations, container } = deps
  const names = async () => (await migrations.pending(container)).map((m) => m.name)

  if (options.dryRun) return { dryRun: true, migrations: await names(), version: await migrations.version(container) }

  const waitMs = wholeNumber('waitMs', options.waitMs ?? WAIT_MS, 0)
  const deadline = Date.now() + waitMs
  for (;;) {
    const done = await deps.withContainerLock(container.locator, async () => {
      const applied = await names()
      return { dryRun: false, migrations: applied, version: (await migrations.apply(container)) || null }
    })
    if (done) return done
    if (Date.now() >= deadline) throw new ControlLockedError(container.locator, Math.round(waitMs / 1000))
    await new Promise((resolve) => setTimeout(resolve, Math.min(RETRY_MS, waitMs)))
  }
}
