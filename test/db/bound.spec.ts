/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The containers open at once, one database each: never more than the bound, never one closed under
// whoever holds it. No server is needed for this: a pool connects at its first query, and these
// tests send none.
//
import { expect } from 'expect'
import { createPostgresProvider, PostgresProvider, type PostgresProviderOptions } from '../../lib/database/adapters/postgres/index.js'
import { ContainersBusyError } from '../../lib/database/leases.js'

const SECRET = 'n0t-in-any-error'
const URL = `postgres://u:${SECRET}@127.0.0.1:1/control`
const rowOf = (name: string): any => ({ id: `id-${name}`, slug: name, locator: name, status: 'active' })

describe('database · the bound on open containers', () => {
  const opened: PostgresProvider[] = []
  const providerOf = (options: Partial<PostgresProviderOptions> = {}) => {
    const provider = new PostgresProvider({ url: URL, strategy: 'container', maxOpenContainers: 2, containerWaitMs: 40, ...options })
    opened.push(provider)
    return provider
  }
  const live = (provider: PostgresProvider): string[] => [...(provider as any).openContainers.keys()]
  const poolOf = (handle: any) => handle.db.$client
  const scope = (requestId: string) => ({ requestId })

  afterEach(async () => {
    for (const provider of opened.splice(0)) await provider.shutdown()
  })

  it('refuses a container asked for without a scope to hold it', async () => {
    const provider = providerOf() as any
    await expect(provider.forLocator('t_a', 'id-a')).rejects.toThrow('without a scope')
    await expect(provider.tenant(rowOf('t_a'))).rejects.toThrow('without a scope')
    expect(live(provider)).toEqual([])
  })

  it('never closes the container it is returning, nor one somebody holds', async () => {
    const provider = providerOf({ maxOpenContainers: 1, containerIdleMs: 0 })
    const held = scope('r1')
    const a = await provider.tenant(rowOf('t_a'), held)
    expect(poolOf(a).ended).toBe(false)
    expect(await provider.closeIdleContainers(Date.now() + 1000)).toEqual([])
    await expect(provider.tenant(rowOf('t_b'), scope('r2'))).rejects.toBeInstanceOf(ContainersBusyError)
    expect(poolOf(a).ended).toBe(false)

    await provider.releaseRequestScope(held)
    const b = await provider.tenant(rowOf('t_b'), scope('r3'))
    expect(live(provider)).toEqual(['t_b'])
    expect([poolOf(a).ended, poolOf(b).ended]).toEqual([true, false])
  })

  it('stays within the bound under any load, and says so with a 503 once the wait is over', async () => {
    const provider = providerOf()
    const asked = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => provider.tenant(rowOf(`t_${i}`), scope(`r${i}`))))
    expect(live(provider).length).toBe(2)
    const refused = asked.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason)
    expect(refused.length).toBe(28)
    for (const reason of refused) expect(reason).toMatchObject({ statusCode: 503, code: 'TENANT_CONTAINERS_BUSY' })
  })

  describe('the queue for a place', () => {
    /** A tenant asked for, what became of the request, and the way to give the container back. */
    const ask = (provider: PostgresProvider, name: string, served: string[]) => {
      const held = scope(`${name}-${served.length}-${Math.random()}`)
      const outcome = provider.tenant(rowOf(name), held).then(
        (handle) => (served.push(name), handle as any),
        (error) => (served.push(`${name}:${error.code ?? error.message}`), null)
      )
      return { outcome, release: () => provider.releaseRequestScope(held) }
    }
    const soon = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

    it('is served in order of arrival, and who comes last waits behind the others', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 5000 })
      const served: string[] = []
      const first = ask(provider, 't_a', served)
      await first.outcome
      const waiting = ['t_b', 't_c'].map((name) => ask(provider, name, served))
      await first.release()
      // Asked for in the instant between the place given back and the first of the queue taking it.
      waiting.push(ask(provider, 't_new', served))
      for (const one of waiting) {
        await one.outcome
        expect(live(provider).length).toBe(1)
        await one.release()
      }
      expect(served).toEqual(['t_a', 't_b', 't_c', 't_new'])
    })

    it('is not for a container that is already open', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 5000 })
      const served: string[] = []
      const first = ask(provider, 't_a', served)
      await first.outcome
      const waiting = ask(provider, 't_b', served)
      const again = ask(provider, 't_a', served)
      await again.outcome
      expect(served).toEqual(['t_a', 't_a'])
      await first.release()
      await again.release()
      await waiting.outcome
    })

    it('opens one container for all those who wait for the same', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 5000 })
      const served: string[] = []
      const first = ask(provider, 't_a', served)
      await first.outcome
      const [one, other] = [ask(provider, 't_b', served), ask(provider, 't_b', served)]
      await first.release()
      expect(poolOf(await one.outcome)).toBe(poolOf(await other.outcome))
    })

    it('loses no place to who gave up', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 60 })
      const served: string[] = []
      const first = ask(provider, 't_a', served)
      await first.outcome
      const gaveUp = ask(provider, 't_b', served)
      await soon(40)
      const next = ask(provider, 't_c', served)
      await gaveUp.outcome
      expect(served).toEqual(['t_a', 't_b:TENANT_CONTAINERS_BUSY'])
      await first.release()
      await next.outcome
      expect(served).toEqual(['t_a', 't_b:TENANT_CONTAINERS_BUSY', 't_c'])
      expect((provider as any).waitingForRoom.size).toBe(0)
    })

    it('counts a pool that is closing, until it has ended', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 20 })
      const served: string[] = []
      const first = ask(provider, 't_a', served)
      const pool = poolOf(await first.outcome)
      const end = pool.end.bind(pool)
      let ended = false
      pool.end = async () => {
        await soon(100)
        ended = true
        await end()
      }
      await first.release()
      // Past its own time, and served all the same: the place it was promised is being made.
      const waiting = ask(provider, 't_b', served)
      await soon()
      // Asked for while the pool is closing: neither of the two may find the place free.
      const late = ask(provider, 't_c', served)
      await soon(50)
      expect([ended, live(provider)]).toEqual([false, []])
      await Promise.all([waiting.outcome, late.outcome])
      expect([ended, served]).toEqual([true, ['t_a', 't_c:TENANT_CONTAINERS_BUSY', 't_b']])
    })

    it('does not wait for ever for a pool that never ends', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 5000 })
      const served: string[] = []
      const first = ask(provider, 't_a', served)
      const pool = poolOf(await first.outcome)
      let end!: () => void
      pool.end = () => new Promise<void>((resolve) => (end = resolve))
      await first.release()
      const since = Date.now()
      await ask(provider, 't_b', served).outcome
      expect(served).toEqual(['t_a', 't_b'])
      expect(Date.now() - since).toBeLessThan(3000)
      end()
    })

    it('is refused at once by a shutdown', async () => {
      const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 60_000 })
      const served: string[] = []
      await ask(provider, 't_a', served).outcome
      const waiting = ask(provider, 't_b', served)
      await provider.shutdown()
      await waiting.outcome
      expect(served).toEqual(['t_a', 't_b:The data layer is closed: no container can be opened'])
      expect(live(provider)).toEqual([])
    })

    it('says in the log that the bound is too low, once a minute', async () => {
      const said: string[] = []
      const before = (globalThis as any).log
      ;(globalThis as any).log = { w: true, warn: (line: string) => said.push(line) }
      try {
        const provider = providerOf({ maxOpenContainers: 1, containerWaitMs: 1 })
        const served: string[] = []
        await ask(provider, 't_a', served).outcome
        for (const name of ['t_b', 't_c']) await ask(provider, name, served).outcome
        expect(said).toEqual([expect.stringMatching(/all the 1 tenant containers .*TENANT_CONTAINERS_MAX_OPEN/)])
        ;(provider as any).warnedBusyAt = Date.now() - 60_001
        await ask(provider, 't_d', served).outcome
        expect(said.length).toBe(2)
      } finally {
        ;(globalThis as any).log = before
      }
    })
  })

  it('keeps the container of `withContainer` for as long as the work lasts', async () => {
    const provider = providerOf({ maxOpenContainers: 1 })
    await provider.withContainer('t_a', 'id-a', async (handle) => {
      await expect(provider.tenant(rowOf('t_b'), scope('r1'))).rejects.toBeInstanceOf(ContainersBusyError)
      expect(poolOf(handle).ended).toBe(false)
    })
    expect(await provider.tenant(rowOf('t_b'), scope('r2'))).toBeTruthy()
    // Given back when the work fails too.
    await provider.releaseRequestScope(scope('nobody'))
    await expect(provider.withContainer('t_b', 'id-b', async () => Promise.reject(new Error('the work failed')))).rejects.toThrow('the work failed')
  })

  it('keeps the container of `openContainer` until its handle is closed', async () => {
    const provider = providerOf({ maxOpenContainers: 1 }) as any
    // The registry is on a server that is not there: the row is all this test needs of it.
    provider.db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [rowOf('t_a')] }) }) }) }
    const handles = [await provider.tenant(rowOf('t_a'), scope('r0'))]
    expect(handles.length).toBe(1)
    const lease = scope('open')
    provider.handedOut.set(handles[0], lease)
    provider.leases.take(lease, 't_a')
    await provider.closeContainer(handles[0])
    await provider.closeContainer(handles[0])
    expect(provider.leases.inUse('t_a')).toBe(true)
  })

  it('counts the idle time from the moment a container is given back', async () => {
    const provider = providerOf({ containerIdleMs: 1000 })
    const held = scope('r1')
    await provider.tenant(rowOf('t_a'), held)
    ;(provider as any).openContainers.get('t_a').usedAt = Date.now() - 60_000
    await provider.releaseRequestScope(held)
    expect(await provider.closeIdleContainers(Date.now())).toEqual([])
    expect(await provider.closeIdleContainers(Date.now() + 2000)).toEqual(['t_a'])
  })

  it('refuses, by its name, an option that is not a whole number it can work with', () => {
    const wrong: [keyof PostgresProviderOptions, string, unknown[]][] = [
      ['maxOpenContainers', 'tenants.containers.maxOpen must be a whole number from 1', [0, -1, 2.5, NaN, Infinity, '3']],
      ['containerPoolMax', 'tenants.containers.poolMax must be a whole number from 1', [0, 1.5, NaN, '2']],
      ['containerWaitMs', 'tenants.containers.waitTimeoutMs must be a whole number from 0', [-1, 0.5, NaN, '10']],
      ['poolMax', 'control.pool.max must be a whole number from 1', [0, -1, 2.5, NaN, '10']]
    ]
    for (const [option, message, values] of wrong) {
      for (const value of values) expect(() => providerOf({ [option]: value } as any)).toThrow(message)
    }
    expect(() => providerOf({ containerWaitMs: 0 })).not.toThrow()
  })

  describe('the limits of every connection', () => {
    const limitsOf = (pool: any) => {
      const { connectionTimeoutMillis, statement_timeout, idle_in_transaction_session_timeout } = pool.options
      return [connectionTimeoutMillis, statement_timeout, idle_in_transaction_session_timeout]
    }

    it('are on the control pool and on the pool of each tenant', async () => {
      const provider = providerOf()
      const tenant = await provider.tenant(rowOf('t_a'), scope('r1'))
      expect(limitsOf((provider as any).pool)).toEqual([5000, 60000, 60000])
      expect(limitsOf(poolOf(tenant))).toEqual([5000, 60000, 60000])
    })

    it('are longer for the work of `maintain`, on connections of its own that end with it', async () => {
      const provider = providerOf()
      for (const tenant of [null, rowOf('t_a')]) {
        const pool = await provider.maintain(tenant, async (handle) => {
          expect(limitsOf(poolOf(handle))).toEqual([5000, 1800000, 1800000])
          if (tenant) expect((provider as any).leases.inUse('t_a')).toBe(true)
          return poolOf(handle)
        })
        expect(pool.ended).toBe(true)
      }
      expect((provider as any).leases.inUse('t_a')).toBe(false)
      expect(live(provider)).toEqual([])
    })

    it('are read from their variables, and from the options before them', async () => {
      const names = ['DB_CONNECTION_TIMEOUT_MS', 'DB_STATEMENT_TIMEOUT_MS', 'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS'] as const
      const before = names.map((name) => process.env[name])
      try {
        names.forEach((name, i) => (process.env[name] = String(1000 + i)))
        const build = (pool: object) => createPostgresProvider({ control: { engine: 'postgres', url: URL, pool } } as any) as any
        const [fromEnvironment, fromOptions] = [await build({}), await build({ statementTimeoutMs: 0 })]
        opened.push(fromEnvironment, fromOptions)
        expect(limitsOf(fromEnvironment.pool)).toEqual([1000, 1001, 1002])
        expect(limitsOf(fromOptions.pool)).toEqual([1000, 0, 1002])
      } finally {
        names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])))
      }
    })
  })

  describe('the connection string', () => {
    const NAMES = ['DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD', 'DB_NAME'] as const
    const before = NAMES.map((name) => process.env[name])
    const from = (values: Partial<Record<(typeof NAMES)[number], string>>) => {
      for (const name of NAMES) delete process.env[name]
      Object.assign(process.env, values)
      const provider = new PostgresProvider({})
      opened.push(provider)
      // What the driver reads in it, which is what the server is asked for.
      return (provider as any).pool
    }

    afterEach(() => NAMES.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i]))))

    it('takes every part as it is written, whatever signs it holds', async () => {
      const { default: pg } = await import('pg')
      const signs = 'p#a/s?s%4:w@r d&=+'
      const name = 'n/s%4%23:w@r d&=+'
      const pool = from({ DB_HOST: 'db.test', DB_PORT: '6543', DB_USERNAME: `u${signs}`, DB_PASSWORD: signs, DB_NAME: name })
      const client: any = new pg.Client(pool.options)
      expect([client.host, client.port, client.user, client.password, client.database]).toEqual(['db.test', 6543, `u${signs}`, signs, name])
    })

    it('refuses a database name it cannot carry, instead of reaching another one', () => {
      for (const name of ['a#b', 'a?b', 'a/../b']) expect(() => from({ DB_NAME: name, DB_PASSWORD: SECRET })).toThrow('cannot carry')
    })

    it('never shows in an error, whichever part is wrong', () => {
      const wrong = [`postgres://u:${SECRET}@[::1/db`, `postgres://u:${SECRET}@h:99999999/db`, `${SECRET}://u@h/db`]
      for (const url of wrong) {
        let message = ''
        try {
          opened.push(new PostgresProvider({ url }))
        } catch (error) {
          message = String((error as Error).stack) + JSON.stringify(error)
        }
        expect([url, message.length > 0]).toEqual([url, true])
        expect(message).not.toContain(SECRET)
      }
      let message = ''
      try {
        from({ DB_PORT: SECRET })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toBe('The port of the database is not a number')
    })
  })
})
