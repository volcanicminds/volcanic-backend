/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The control plane's own migration run, on the layer a project starts: two deploys at once, a list
// that touches nothing, and a run that finds the lock taken for too long.
//
import { expect } from 'expect'
import { start } from '../../db.js'
import { migrateControl } from '../../lib/database/migrations/control.js'

;(global as any).log = {}

describe('migrations · the control plane', function () {
  this.timeout(30000)

  let layer: any
  beforeEach(async () => {
    layer = await start({ control: { engine: 'pglite', schema: 'public' } } as never)
  })
  afterEach(async () => await layer.shutdown())

  it('lists what it would apply and touches nothing, then applies it', async () => {
    const listed = await layer.migrateControl({ dryRun: true })
    expect(listed).toMatchObject({ dryRun: true, version: null })
    expect(listed.migrations[0]).toMatch(/^0000_/)
    expect(await layer.migrations.version({ locator: 'public' })).toBe(null)

    const done = await layer.migrateControl()
    expect(done).toEqual({ dryRun: false, migrations: listed.migrations, version: listed.migrations.at(-1) })
    expect(await layer.migrations.pending({ locator: 'public' })).toEqual([])
  })

  it('lets two runs start together: one applies, the other waits and finds nothing to do', async () => {
    const runs = await Promise.all([layer.migrateControl(), layer.migrateControl()])
    expect(runs.map((r) => r.migrations.length > 0).sort()).toEqual([false, true])
    expect(runs[0].version).toBe(runs[1].version)
  })

  it('gives up on a lock nobody releases, with its own code', async () => {
    const migrations = { pending: async () => [], apply: async () => '', version: async () => null }
    const taken = migrateControl({ migrations, container: { locator: 'public' }, withContainerLock: async () => null }, { waitMs: 10 })
    await expect(taken).rejects.toMatchObject({ code: 'MIGRATION_LOCKED' })
  })

  it('refuses a wait that is not a whole number, which would never end', async () => {
    const migrations = { pending: async () => [], apply: async () => '', version: async () => null }
    for (const waitMs of [NaN, -1, 1.5, Infinity]) {
      const run = migrateControl({ migrations, container: { locator: 'public' }, withContainerLock: async () => null }, { waitMs })
      await expect(run).rejects.toThrow(/waitMs must be a whole number from 0/)
    }
  })
})
