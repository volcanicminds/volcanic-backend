import { AsyncLocalStorage } from 'node:async_hooks'
import type { DataRequestScope } from '../../types/global.js'

/**
 * A request that read the registry row before the tenant left service, and asks for the container
 * after: answered as the resolution answers for a tenant that is not active.
 */
export class ContainerClosedError extends Error {
  readonly statusCode = 404
  readonly code = 'TENANT_NOT_FOUND'
  constructor() {
    super('Tenant not found')
    this.name = 'ContainerClosedError'
  }
}

/**
 * Every container this process may keep open is in use, and none was given back in time. The core
 * answers it with `Retry-After` (lib/util/unavailable.ts): the tenant is there, this instance is full.
 */
export class ContainersBusyError extends Error {
  readonly statusCode = 503
  readonly code = 'TENANT_CONTAINERS_BUSY'
  constructor(maxOpen: number, waitedMs: number) {
    super(`All the ${maxOpen} tenant containers this process may keep open are in use, and none was given back in ${waitedMs} ms`)
    this.name = 'ContainersBusyError'
  }
}

//
// Who is using which container, right now.
//
// Two things need this. The LRU that bounds live containers must not evict one a request is
// still holding: under the `container` strategy that would end the pool under a running
// query, under `schema` it would only churn the table cache, but the rule is the same and
// having it in one place is how it stays the same. And the release path needs to know what a
// request took, because "release everything this request borrowed" has to be answerable in one
// call.
//
// Deliberately not a refcount per container: the unit is the scope, so a leaked
// decrement cannot pin a container forever. The scope is released once, whole, by the
// single point that owns it.
//
// A lease belongs to the scope OBJECT. `requestId` is a name for the logs: two borrowers can carry
// the same one, and the first to finish would free the container under the other.
//
export class RequestLeases {
  private readonly byScope = new Map<DataRequestScope, Set<string>>()
  private readonly holders = new Map<string, number>()
  /** Containers no new request may take, with how many callers closed each. */
  private readonly closed = new Map<string, number>()
  private readonly waiting = new Map<string, Set<() => void>>()
  /** The containers the running work has closed for itself (`whenIdle`), and may therefore take. */
  private readonly alone = new AsyncLocalStorage<ReadonlySet<string>>()

  /**
   * Records that a request is using a container. Idempotent per scope and locator: on a closed
   * container a request that already holds it goes on, the work that closed it too, and any other is
   * refused.
   */
  take(scope: DataRequestScope, locator: string): void {
    // Without a borrower nothing keeps the container open: it is closed under whoever works on it.
    if (!scope) throw new Error(`The container '${locator}' was asked for without a scope to hold it`)
    let taken = this.byScope.get(scope)
    if (taken?.has(locator)) return
    if (this.closed.has(locator) && !this.alone.getStore()?.has(locator)) throw new ContainerClosedError()
    if (!taken) {
      taken = new Set<string>()
      this.byScope.set(scope, taken)
    }
    taken.add(locator)
    this.holders.set(locator, (this.holders.get(locator) || 0) + 1)
  }

  /**
   * Runs `fn` with no request on the container: new ones are refused from the call to the end of
   * `fn`, and those already on it are waited for. Null, with `fn` not run, when one is still there
   * after `timeoutMs`. What this process lent is all it sees: another instance keeps its own leases.
   *
   * No work on the container may outlive `fn`: what it starts and does not wait for keeps the right
   * to take the container, while the requests let back in are using it.
   */
  async whenIdle<T>(locator: string, timeoutMs: number, fn: () => Promise<T>): Promise<T | null> {
    this.closed.set(locator, (this.closed.get(locator) || 0) + 1)
    try {
      if (!(await this.idle(locator, timeoutMs))) return null
      return await this.alone.run(new Set([...(this.alone.getStore() ?? []), locator]), fn)
    } finally {
      const left = (this.closed.get(locator) || 1) - 1
      if (left > 0) this.closed.set(locator, left)
      else this.closed.delete(locator)
    }
  }

  private async idle(locator: string, timeoutMs: number): Promise<boolean> {
    if (!this.inUse(locator)) return true
    return await new Promise<boolean>((resolve) => {
      const waiters = this.waiting.get(locator) ?? new Set<() => void>()
      this.waiting.set(locator, waiters)
      const settle = (idle: boolean) => {
        clearTimeout(timer)
        waiters.delete(freed)
        if (!waiters.size) this.waiting.delete(locator)
        resolve(idle)
      }
      const freed = () => settle(true)
      const timer = setTimeout(() => settle(false), timeoutMs)
      waiters.add(freed)
    })
  }

  /**
   * Gives back everything a scope took, and answers the containers nobody holds any more. A second
   * call is a no-op, never a double free.
   */
  release(scope: DataRequestScope): string[] {
    const taken = this.byScope.get(scope)
    if (!taken) return []
    this.byScope.delete(scope)
    const free: string[] = []
    for (const locator of taken) {
      const left = (this.holders.get(locator) || 1) - 1
      if (left > 0) this.holders.set(locator, left)
      else {
        this.holders.delete(locator)
        free.push(locator)
        for (const freed of [...(this.waiting.get(locator) ?? [])]) freed()
      }
    }
    return free
  }

  /** True while at least one live request is holding this container. */
  inUse(locator: string): boolean {
    return (this.holders.get(locator) || 0) > 0
  }

  /** Live requests holding something. Exposed for tests and for a shutdown that must not hang. */
  get size(): number {
    return this.byScope.size
  }
}
