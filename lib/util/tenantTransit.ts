import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ControlHandle, Tenant, TenantManagement } from '../../types/global.js'
import { envInt } from './env.js'
import { failWith, failureOf, intendWith, settle, type GovernanceEvent } from './governance.js'
import { httpError } from './httpError.js'

//
// Taking a tenant out of service for the work that is the last to read its container: the export
// of a destruction and the export of a move (docs/API_V5.md §6.2, §6.5). A write accepted while
// either dump is being taken would be confirmed to its user and be in no copy of the data.
//
// The order is the whole of it:
//
//   1. the lifecycle lock of the tenant, across processes, held to the end: `restore` takes it
//      too, so a row whose lock is free is one whose operation is gone;
//   2. the row turns `destroying` or `moving`, in the transaction that writes the intent. From
//      there resolution, `withTenant`, the schedules and the uploads refuse it as they refuse a
//      suspended one;
//   3. the requests already on the container are waited for, within TENANT_DRAIN_TIMEOUT. Past it
//      the work does not start;
//   4. the work. A failure gives the row the status it had, in the transaction that writes the
//      failure, as long as the container is known to be there. A destruction that started the drop,
//      or that cannot tell, leaves the row `destroying`: a new destruction completes it.
//
// A row already in transit, left there by an operation that is gone, goes through the same steps and
// nothing is written on it, on the way in or on the way out. Its `updatedAt` keeps saying when the
// tenant left service, so the package an earlier export made stays the one `move` accepts.
//
// A process that dies in between leaves the row in transit with an intent that has no outcome:
// `POST /tenants/:id/restore` makes the tenant active again while its container is there, and a new
// destruction completes one whose container is gone. The leases are this process's own, so what
// another instance is still running is not waited for: with several, suspend the tenant first.
//

type TransitStatus = 'moving' | 'destroying'

export const inTransit = (tenant: Tenant): boolean => tenant.status === 'moving' || tenant.status === 'destroying'

/** The lock of everything that takes a tenant out of service or brings it back. */
export const lifecycleLock = (tenantId: string): string => `lifecycle:${tenantId}`

/** Seconds the requests already on a container are waited for; zero waits for none. */
const drainSeconds = (): number => envInt('TENANT_DRAIN_TIMEOUT', 30, { min: 0, max: 3600 })

/** What the data layer needs for this: a lock across processes, and the leases of this one. */
export interface AloneProvider {
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T | null>
  /** No work on the container may outlive `fn`. */
  whenIdle<T>(locator: string, timeoutMs: number, fn: () => Promise<T>): Promise<T | null>
}

export const canWorkAlone = <P extends Partial<AloneProvider>>(provider: P | undefined): provider is P & AloneProvider =>
  !!(provider?.withLock && provider.whenIdle)

/** The 409 of a tenant that another operation holds. */
export function refuseBusy(reply: FastifyReply, message: string) {
  return reply.status(409).send(httpError(409, message, 'TENANT_BUSY'))
}

/** A row in transit belongs to the operation that put it there, and no other change reaches it. */
export function refuseInTransit(reply: FastifyReply, tenant: Tenant | null) {
  if (!tenant || !inTransit(tenant)) return null
  return refuseBusy(
    reply,
    `This tenant is ${tenant.status}: wait for that operation to end. If it stopped halfway, restore the tenant or start the operation again`
  )
}

/** A tenant out of service, as the work on it sees it. Each way of closing the intent acts once. */
export interface Held {
  readonly intent: string
  /** The row as it left service: what a package made from here carries. */
  readonly tenant: Tenant
  /** The status it had: the one it leaves service with when an earlier operation left it in transit. */
  readonly from: Tenant['status']
  /** The failure of the intent, with the status the tenant had given back. */
  giveBack(detail: Record<string, unknown>): Promise<void>
  /** The failure of the intent on a tenant that must not come back: its container is gone, or may be. */
  stayOut(detail: Record<string, unknown>): Promise<void>
}

/**
 * Runs `work` alone on the container of a tenant that left service, or says who else is on it.
 * `recorded` tells whether that refusal closed an intent; without one the caller writes it, where
 * its refusals leave a record.
 */
export async function outOfService<T>(
  req: FastifyRequest,
  provider: AloneProvider,
  tenant: Tenant,
  leaving: { to: TransitStatus; event: GovernanceEvent },
  work: (held: Held) => Promise<T>
): Promise<{ done: T } | { busy: string; recorded: boolean }> {
  const { to, event } = leaving
  const from = tenant.status
  const tenants: TenantManagement = req.server['tenantManager']
  const leave = async (tx: ControlHandle): Promise<Tenant | null> => {
    if (from !== to) return await tenants.changeTenantStatus(tx, tenant.id, { from, to })
    const row = await tenants.getTenant(tx, tenant.id)
    return row?.status === to ? row : null
  }

  const alone = await provider.withLock(lifecycleLock(tenant.id), async () => {
    const left = await intendWith(req, leave, (row) => row && { ...event, detail: { ...event.detail, from } })
    if (!left?.result) return { busy: 'The tenant changed while this request was being checked: read it again', recorded: false }

    const { intent, result: row } = left
    let closed = false
    const stayOut = async (detail: Record<string, unknown>) => {
      if (closed) return
      closed = true
      await settle(req, intent, 'failure', { ...event, detail })
    }
    const giveBack = async (detail: Record<string, unknown>) => {
      if (from === to) return await stayOut(detail)
      if (closed) return
      closed = true
      const undone = await failWith(
        req,
        intent,
        (tx) => tenants.changeTenantStatus(tx, tenant.id, { from: to, to: from }),
        () => ({ ...event, detail })
      )
      if (!undone && log.e) log.error(`Tenant ${tenant.slug} is left ${to}: POST /tenants/${tenant.id}/restore makes it active again`)
    }

    try {
      const seconds = drainSeconds()
      const ran = await provider.whenIdle(tenant.locator, seconds * 1000, async () => ({
        done: await work({ intent, tenant: row, from, giveBack, stayOut })
      }))
      if (ran) return ran
      await giveBack({ ...event.detail, reason: 'TENANT_BUSY' })
      return {
        busy: `Requests are still running on this tenant after ${seconds} seconds: suspend it, wait for them to end and ask again`,
        recorded: true
      }
    } catch (error) {
      await giveBack({ ...event.detail, reason: failureOf(error) })
      throw error
    }
  })
  return alone ?? { busy: 'Another operation on this tenant is running: wait for it to end', recorded: false }
}
