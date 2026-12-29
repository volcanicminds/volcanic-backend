import type { DataHandle, DataProvider, JobSchedule, ScheduledJob, Tenant } from '../../types/global.js'
import { isTenancyEnabled } from '../util/tenancy.js'
import yn from '../util/yn.js'

//
// The configured retention, applied: every hour, the access log rows past the days of their plane,
// the sessions no renewal can use and the login flows that are over go, from the control database
// and from every active tenant. On wherever the scheduler is; `RETENTION_PURGE=false` leaves it to
// `npx volcanic <sessions|auth-flows|access-log> --purge`. What expired means is each manager's.
//

/** What keeps rows with a deadline, by its name on the server. */
const EXPIRING = ['accessLogManager', 'sessionManager', 'authFlowManager'] as const

interface Expiring {
  isImplemented?(): boolean
  purgeExpired(ctx: DataHandle): Promise<number>
}

const enabled = (): boolean => Boolean(global.config?.options?.scheduler) && yn(process.env.RETENTION_PURGE, true)

/** Every manager gets its turn, whatever happens to the one before. */
async function purge(ctx: DataHandle): Promise<void> {
  const server = global.server as unknown as Record<string, Expiring | undefined>
  const failed: Error[] = []
  for (const name of EXPIRING) {
    const manager = server[name]
    if (!manager?.isImplemented?.()) continue
    try {
      const removed = await manager.purgeExpired(ctx)
      if (removed && log.i) log.info(`Retention: ${name} removed ${removed} expired rows`)
    } catch (cause) {
      failed.push(new Error(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }))
    }
  }
  if (failed.length) throw new AggregateError(failed, `Retention: ${failed.map((e) => e.message).join('; ')}`)
}

/** On connections of its own where the provider has them: a purge may take longer than a request. */
async function purgeApart(ctx: DataHandle, tenant?: Tenant): Promise<void> {
  const provider = (global.server as unknown as { provider?: DataProvider })?.provider
  return provider?.maintain ? await provider.maintain(tenant ?? null, purge) : await purge(ctx)
}

// The getters are read at each load, not at the first import: the module is cached, the
// configuration is not.
const control: JobSchedule = {
  get active() {
    return enabled()
  },
  scope: 'control',
  type: 'cron',
  cron: { expression: '17 * * * *' }
}

const tenants: JobSchedule = {
  get active() {
    return enabled() && isTenancyEnabled()
  },
  scope: 'every-tenant',
  type: 'cron',
  cron: { expression: '27 * * * *' }
}

export const jobs: Record<string, ScheduledJob> = {
  // Without a data layer there is no handle, and no manager with rows to remove.
  control: { schedule: control, job: async (ctx) => (ctx ? purgeApart(ctx) : undefined) },
  tenants: { schedule: tenants, job: (ctx, { tenant }) => purgeApart(ctx, tenant) }
}
