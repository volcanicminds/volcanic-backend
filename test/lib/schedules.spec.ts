/* eslint-disable @typescript-eslint/no-explicit-any */
//
// A job declares where it runs, and receives the handle.
//
// A job called with no arguments, reading everything through a global, has no way to ask for
// the right connection. So these tests assert on WHAT EACH INVOCATION RECEIVED, which is the
// only observable that distinguishes the rule from a comment.
//
import { expect } from 'expect'
import fastify from 'fastify'
import { fastifySchedule } from '@fastify/schedule'
import { CronJob, Task } from 'toad-scheduler'
import path from 'path'
import { fileURLToPath } from 'url'
import { jobRuns, load, runnerFor, start } from '../../lib/loader/schedules.js'
import { stopJobsFirst } from '../../lib/loader/shutdown.js'
import { jobs } from '../../lib/schedules/retention.job.js'
import { currentTenantId } from '../../lib/util/requestContext.js'

;(global as any).log = {}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, './fixtures/schedules')

const CONTROL: any = { kind: 'control' }

const REGISTRY: any[] = [
  { id: 'id-acme', slug: 'acme', status: 'active', locator: 'tenant_acme' },
  { id: 'id-globex', slug: 'globex', status: 'active', locator: 'tenant_globex' },
  { id: 'id-dormant', slug: 'dormant', status: 'suspended', locator: 'tenant_dormant' }
]

function fakeServer(over: any = {}) {
  const released: string[] = []
  const provider = {
    released,
    control: async () => CONTROL,
    tenant: async (row: any, scope?: any) => ({ kind: 'tenant', tenantId: row.id, scope }) as any,
    releaseRequestScope: async (scope: any) => {
      released.push(scope.requestId)
    },
    shutdown: async () => {}
  }
  const tenantManager = {
    isImplemented: () => true,
    getTenant: async (_ctx: any, id: string) => REGISTRY.find((t) => t.id === id) ?? null,
    getTenantBySlug: async (_ctx: any, slug: string) => REGISTRY.find((t) => t.slug === slug) ?? null,
    listActiveTenants: async () => REGISTRY.filter((t) => t.status === 'active')
  }
  return { provider, tenantManager, ...over } as any
}

/** Records the handle and the run info of every invocation. */
function recorder() {
  const seen: any[] = []
  const fn = async (ctx: any, run: any) => {
    seen.push({ ctx, tenant: run.tenant?.slug, jobName: run.jobName, aborted: run.signal.aborted })
  }
  return { seen, fn }
}

const never = new AbortController().signal

describe('loader/schedules · where a job runs (T-3.4)', () => {
  it('runs on the control plane when the schedule declares nothing', async () => {
    const server = fakeServer()
    const { seen, fn } = recorder()
    await runnerFor(server, 'plain', {} as any, fn, never)()

    expect(seen.length).toBe(1)
    expect(seen[0].ctx).toBe(CONTROL)
    expect(seen[0].tenant).toBe(undefined)
  })

  it('runs inside the named container, and gives it back', async () => {
    const server = fakeServer()
    const { seen, fn } = recorder()
    await runnerFor(server, 'nightly', { scope: 'tenant', tenant: 'acme' } as any, fn, never)()

    expect(seen[0].ctx.kind).toBe('tenant')
    expect(seen[0].ctx.tenantId).toBe('id-acme')
    expect(seen[0].tenant).toBe('acme')
    // The lease is released whether the job succeeded or not: a job is not a request, but
    // it borrows a container the same way.
    expect(server.provider.released.length).toBe(1)
  })

  it('refuses a tenant that is not active instead of falling back', async () => {
    const server = fakeServer()
    const { seen, fn } = recorder()
    await expect(runnerFor(server, 'nightly', { scope: 'tenant', tenant: 'dormant' } as any, fn, never)()).rejects.toThrow(
      /is suspended/
    )
    expect(seen.length).toBe(0)
  })

  it('refuses an unknown tenant', async () => {
    const server = fakeServer()
    const { fn } = recorder()
    await expect(runnerFor(server, 'nightly', { scope: 'tenant', tenant: 'nowhere' } as any, fn, never)()).rejects.toThrow(
      /not in the registry/
    )
  })

  it('runs once per active tenant, each with its own container', async () => {
    const server = fakeServer()
    const { seen, fn } = recorder()
    await runnerFor(server, 'sweep', { scope: 'every-tenant', concurrency: 2 } as any, fn, never)()

    expect(seen.map((s) => s.tenant).sort()).toEqual(['acme', 'globex'])
    expect(seen.every((s) => s.ctx.kind === 'tenant')).toBe(true)
    expect(new Set(seen.map((s) => s.ctx.tenantId)).size).toBe(2)
    // Suspended tenants are not part of the fleet a job walks.
    expect(seen.some((s) => s.tenant === 'dormant')).toBe(false)
    expect(server.provider.released.length).toBe(2)
  })

  it('runs each tenant’s job inside that tenant, so its log lines and spans name it (F75)', async () => {
    const server = fakeServer()
    const seen: [string, string | undefined][] = []
    const fn = async (_ctx: any, run: any) => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      seen.push([run.tenant.id, currentTenantId()])
    }
    await runnerFor(server, 'sweep', { scope: 'every-tenant', concurrency: 2 } as any, fn, never)()
    expect(seen.sort()).toEqual([
      ['id-acme', 'id-acme'],
      ['id-globex', 'id-globex']
    ])

    const control: (string | undefined)[] = []
    await runnerFor(server, 'nightly', {} as any, async () => void control.push(currentTenantId()), never)()
    expect(control).toEqual([undefined])
  })

  it('does not let one tenant cancel the others, and reports them all', async () => {
    const server = fakeServer()
    const visited: string[] = []
    const fn = async (_ctx: any, run: any) => {
      visited.push(run.tenant.slug)
      if (run.tenant.slug === 'acme') throw new Error('disk full')
    }

    await expect(runnerFor(server, 'sweep', { scope: 'every-tenant' } as any, fn, never)()).rejects.toThrow(
      /failed on 1 of 2 tenants[\s\S]*acme: disk full/
    )
    // globex ran anyway: a fan-out that stops halfway is the hardest kind to notice.
    expect(visited.sort()).toEqual(['acme', 'globex'])
    expect(server.provider.released.length).toBe(2)
  })

  it('refuses a tenant suspended after the fan-out read the fleet (T-14.4)', async () => {
    // The provider does not read the registry: the fan-out reads each row again right
    // before its job, so a list that is minutes old cannot run a job in a suspended tenant.
    const server = fakeServer()
    server.tenantManager.getTenant = async (_ctx: any, id: string) => {
      const row = REGISTRY.find((t) => t.id === id)
      return row?.slug === 'globex' ? { ...row, status: 'suspended' } : row
    }
    const { seen, fn } = recorder()

    await expect(runnerFor(server, 'sweep', { scope: 'every-tenant' } as any, fn, never)()).rejects.toThrow(
      /failed on 1 of 2 tenants[\s\S]*globex: Tenant 'globex' is suspended/
    )
    expect(seen.map((s) => s.tenant)).toEqual(['acme'])
  })

  it('stops the fan-out when the server closes', async () => {
    const server = fakeServer()
    const closing = new AbortController()
    closing.abort()
    const { seen, fn } = recorder()

    await runnerFor(server, 'sweep', { scope: 'every-tenant' } as any, fn, closing.signal)()
    expect(seen.length).toBe(0)
  })

  it('without a data layer runs a control job with no handle, and refuses one that names a tenant', async () => {
    const received: unknown[] = []
    await runnerFor({} as any, 'plain', {} as any, async (ctx) => void received.push(ctx), never)()
    expect(received).toEqual([undefined])

    const { fn } = recorder()
    const nightly = runnerFor({} as any, 'nightly', { scope: 'tenant', tenant: 'acme' } as any, fn, never)
    await expect(nightly()).rejects.toThrow(/no data layer is loaded/)
  })
})

describe('loader/schedules · what loads and what does not (T-3.4)', () => {
  const cwd = process.cwd()

  before(() => {
    ;(global as any).config = { options: { scheduler: true, tenants: { strategy: 'schema', engine: 'postgres' } } }
    process.chdir(FIXTURES)
  })

  after(() => {
    process.chdir(cwd)
    ;(global as any).config = undefined
  })

  it('loads a job that names a plane, and refuses the ones that do not', async () => {
    const jobs = await load()
    const names = jobs.map((j: any) => j.jobName).sort()

    // `plain` declares nothing and is kept: its plane is the control plane, by default.
    expect(names).toEqual(['cron.job', 'good.job', 'pair.job:corpus', 'pair.job:shared', 'plain.job', 'retention.job:control', 'retention.job:tenants', 'shared.job'])
    expect(jobs.find((j: any) => j.jobName === 'good.job').schedule.concurrency).toBe(2)
    expect(jobs.find((j: any) => j.jobName === 'plain.job').schedule.scope).toBe('control')
  })

  it('refuses at load a cron expression, a timezone or an interval the scheduler would refuse, naming the job', async () => {
    // Left to the scheduler, the refusal comes after listen() and stops the start.
    const previousLog = (global as any).log
    const errors: string[] = []
    ;(global as any).log = { e: true, error: (m: string) => errors.push(m) }
    try {
      await load()
    } finally {
      ;(global as any).log = previousLog
    }

    expect(errors.find((m) => m.startsWith('* Job stepped.job: schedule.cron is not readable'))).toMatch(/0\/10/)
    expect(errors.find((m) => m.startsWith('* Job zoned.job: schedule.cron is not readable'))).toMatch(/Mars\/Olympus/)
    expect(errors.some((m) => m.startsWith('* Job cron.job'))).toBe(false)
    expect(errors.find((m) => m.startsWith('* Job interval.job:short:'))).toMatch(/greater or equal to 1s/)
    expect(errors.find((m) => m.startsWith('* Job interval.job:long:'))).toMatch(/shorter than 24 days/)
  })

  it("loads each job of a file's `jobs` under its own name, checks each alone, and refuses a file exporting both forms", async () => {
    const previousLog = (global as any).log
    const errors: string[] = []
    ;(global as any).log = { e: true, error: (m: string) => errors.push(m) }
    let jobs: any[] = []
    try {
      jobs = await load()
    } finally {
      ;(global as any).log = previousLog
    }

    const pair = jobs.filter((j: any) => j.jobName.startsWith('pair.job'))
    expect(pair.map((j: any) => [j.jobName, j.schedule.scope])).toEqual([
      ['pair.job:corpus', 'every-tenant'],
      ['pair.job:shared', 'control']
    ])
    expect(errors).toContain("* Job pair.job:lost: unknown scope 'somewhere-else'. Use 'control', 'tenant' or 'every-tenant'")
    expect(errors).toContain("* Job pair.job: 'not a name' in `jobs` is not a name: letters, digits, '-' and '_'")
    expect(errors.some((m) => m.startsWith('* Job pair.job:idle'))).toBe(false)
    expect(errors).toContain('* Job both.job: exports `jobs` next to `job` or `schedule`')
    expect(jobs.some((j: any) => j.jobName.startsWith('both.job'))).toBe(false)
  })

  it('loads no job while the scheduler is off, and says how to turn it on', async () => {
    // Left to the start, the first job is added to a scheduler that was never registered.
    const previousLog = (global as any).log
    const previousConfig = (global as any).config
    const errors: string[] = []
    ;(global as any).log = { e: true, error: (m: string) => errors.push(m) }
    ;(global as any).config = { options: { ...previousConfig.options, scheduler: false } }
    let jobs: any[] = []
    try {
      jobs = await load()
    } finally {
      ;(global as any).log = previousLog
      ;(global as any).config = previousConfig
    }

    expect(jobs).toEqual([])
    expect(errors).toContain('* Job plain.job: the scheduler is off: set `scheduler: true` in config/general.ts')
  })

  it('loads a job file as the routes load theirs: one instance of the modules it shares with the process', async () => {
    // Loaded with `require` under tsx, the job file and what it imports would be a second copy: state
    // a job writes (a tenant's model marked unavailable) would never reach the requests reading the first.
    const jobs = await load()
    const { state } = await import(path.join(FIXTURES, 'src', 'state.ts'))
    const before = state.runs
    await jobs.find((j: any) => j.jobName === 'shared.job').job()
    expect(state.runs).toBe(before + 1)
  })
})

describe('loader/schedules · the cron timezone reaches the scheduler (D-24)', () => {
  //
  // The refuso was `schedule.cron.tomezone`. Nothing failed: the property was undefined, the
  // scheduler fell back to the host timezone, and a job declared for 03:00 Europe/Rome ran at
  // 03:00 UTC on a UTC container — an hour or two off, twice a year in a different direction,
  // and never with a message. The only way to catch that class of typo is to assert on what
  // the scheduler was actually handed.
  //
  const previousLog = (global as any).log

  before(() => {
    ;(global as any).log = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  })

  after(() => {
    ;(global as any).log = previousLog
  })

  function capture(cron: any) {
    const added: any[] = []
    const server: any = {
      scheduler: {
        addCronJob: (job: any) => added.push(job),
        addSimpleIntervalJob: (job: any) => added.push(job)
      }
    }
    start(server, [
      {
        jobName: 'tz.job',
        schedule: { active: true, type: 'cron', cron },
        job: () => {}
      }
    ], jobRuns())
    return added[0]
  }

  it('hands the declared timezone to the cron job', () => {
    const job = capture({ expression: '0 3 * * *', timezone: 'Europe/Rome' })
    expect(job.schedule.timezone).toBe('Europe/Rome')
    expect(job.schedule.cronExpression).toBe('0 3 * * *')
  })

  it('leaves it undefined when nothing is declared, so the host timezone stays the default', () => {
    const job = capture({ expression: '0 3 * * *' })
    expect(job.schedule.timezone).toBeUndefined()
  })
})

describe('loader/schedules · the cron syntax the scheduler reads', () => {
  //
  // The scheduler parses the expression again when the job is added. Strict ranges are the
  // documented syntax (docs/MIGRATION_V4_V5.md §20): a step needs a wildcard or a range
  // before it, and `?` is a wildcard, not the minute the process started in.
  //
  async function scheduler() {
    const server = fastify()
    await server.register(fastifySchedule)
    await server.ready()
    return server
  }

  function add(server: any, cronExpression: string) {
    server.scheduler.addCronJob(new CronJob({ cronExpression }, new Task('probe', () => {}), { id: cronExpression }))
  }

  it('reads a step after a wildcard or a range, and refuses one after a number', async () => {
    const server = await scheduler()
    add(server, '*/10 * * * * *')
    add(server, '0-30/10 * * * * *')
    expect(() => add(server, '0/10 * * * * *')).toThrow(/0\/10/)
    await server.close()
  })
})

describe('loader/schedules · a real server boots with an active job', () => {
  //
  // The fake servers above accepted `addHook` at any time, so a hook registered after
  // `listen()` passed every test while every project with `scheduler: true` and one active
  // job failed to boot with "Fastify instance is already listening". Only a real Fastify
  // refuses that, so this test drives one through the order `index.ts` uses.
  //
  const previousLog = (global as any).log

  before(() => {
    ;(global as any).log = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  })

  after(() => {
    ;(global as any).log = previousLog
  })

  it('attaches the jobs after listen(), and closing the server aborts their signal', async () => {
    const server = fastify()
    server.decorate('provider', fakeServer().provider)
    await server.register(fastifySchedule)
    const runs = jobRuns()
    stopJobsFirst(server, runs)
    await server.listen({ port: 0, host: '127.0.0.1' })

    const { seen, fn } = recorder()
    const interval = { hours: 1, runImmediately: true }
    start(server, [{ jobName: 'tick.job', schedule: { active: true, type: 'interval', interval }, job: fn }], runs)
    for (let i = 0; i < 50 && !seen.length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen.map((s) => s.jobName)).toEqual(['tick.job'])

    await server.close()
    expect(runs.signal.aborted).toBe(true)
  })

  it('never starts a second run of a job while the first is going, and closing waits for it', async () => {
    const server = fastify()
    await server.register(fastifySchedule)
    const runs = jobRuns()
    stopJobsFirst(server, runs)
    await server.listen({ port: 0, host: '127.0.0.1' })

    let begun = 0
    let ended = 0
    const job = async () => {
      begun++
      await new Promise((resolve) => setTimeout(resolve, 1500))
      ended++
    }
    const schedule = { active: true, type: 'interval', preventOverrun: true, interval: { seconds: 1, runImmediately: true } }
    start(server, [{ jobName: 'slow.job', schedule, job }], runs)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect({ begun, ended }).toEqual({ begun: 1, ended: 0 })

    await server.close()
    expect({ begun, ended }).toEqual({ begun: 1, ended: 1 })
  })
})

describe('loader/schedules · one instance runs a tick', () => {
  /** What the instances share: the locks of one database, as `withLock` hands them out. */
  function cluster() {
    const held = new Set<string>()
    const instance = () => ({
      provider: {
        control: async () => CONTROL,
        async withLock(name: string, body: () => Promise<unknown>) {
          if (held.has(name)) return null
          held.add(name)
          try {
            return await body()
          } finally {
            held.delete(name)
          }
        }
      }
    })
    return { instance, held }
  }
  const HOURLY = { type: 'interval', interval: { hours: 1 } }

  it('leaves the tick to the instance that has it, even once its work is done', async () => {
    const { instance, held } = cluster()
    const ran: string[] = []
    const runs = jobRuns()
    const on = (name: string) => runnerFor(instance(), 'nightly', HOURLY as any, async () => void ran.push(name), runs.signal, runs.track)
    await on('first')()
    await on('second')()
    expect(ran).toEqual(['first'])
    expect([...held]).toEqual(['job:public:nightly'])

    // An instance that closes hands its ticks over.
    await runs.stop()
    expect(held.size).toBe(0)
    await on('third')()
    expect(ran).toEqual(['first', 'third'])
  })

  it('runs on every instance with `singleton: false`', async () => {
    const { instance } = cluster()
    let ran = 0
    const schedule: any = { ...HOURLY, singleton: false }
    await Promise.all([1, 2].map(() => runnerFor(instance(), 'local', schedule, async () => void ran++, never)()))
    expect(ran).toBe(2)
  })

  it('reports the failure of the work, and not a lock that was taken', async () => {
    const { instance } = cluster()
    const runs = jobRuns()
    const failing = async () => {
      throw new Error('no space left')
    }
    await expect(runnerFor(instance(), 'nightly', HOURLY as any, failing, runs.signal, runs.track)()).rejects.toThrow('no space left')
    await runs.stop()
  })
})

describe('schedules · the configured retention', () => {
  const saved: Record<string, any> = {}
  const KEYS = ['config', 'server', 'log']

  beforeEach(() => {
    for (const key of KEYS) saved[key] = (global as any)[key]
    ;(global as any).log = {}
  })
  afterEach(() => {
    for (const key of KEYS) (global as any)[key] = saved[key]
    delete process.env.RETENTION_PURGE
  })

  const active = () => ({ control: jobs.control.schedule.active, tenants: jobs.tenants.schedule.active })

  it('is on where the scheduler is, over the tenants where there are, and RETENTION_PURGE=false turns it off', () => {
    ;(global as any).config = { options: { scheduler: true, tenants: null } }
    expect(active()).toEqual({ control: true, tenants: false })
    ;(global as any).config = { options: { scheduler: true, tenants: { strategy: 'schema' } } }
    expect(active()).toEqual({ control: true, tenants: true })
    process.env.RETENTION_PURGE = 'false'
    expect(active()).toEqual({ control: false, tenants: false })
    delete process.env.RETENTION_PURGE
    ;(global as any).config = { options: { scheduler: false, tenants: { strategy: 'schema' } } }
    expect(active()).toEqual({ control: false, tenants: false })
  })

  it('purges the access log, the sessions and the login flows, and one that fails stops none of the others', async () => {
    const purged: string[] = []
    const keeping = (name: string, error?: string) => ({
      isImplemented: () => true,
      purgeExpired: async (ctx: any) => {
        expect(ctx).toBe(CONTROL)
        if (error) throw new Error(error)
        purged.push(name)
        return 1
      }
    })
    ;(global as any).server = {
      accessLogManager: keeping('access', 'relation is locked'),
      sessionManager: keeping('sessions'),
      authFlowManager: keeping('flows')
    }
    const run = jobs.control.job(CONTROL, { jobName: 'retention.job:control', signal: never })
    await expect(run).rejects.toThrow('accessLogManager: relation is locked')
    expect(purged).toEqual(['sessions', 'flows'])
  })

  it('purges on connections apart from the ones requests use, where the data layer lends them', async () => {
    const APART = { kind: 'control', apart: true }
    const lent: unknown[] = []
    const purged: unknown[] = []
    ;(global as any).server = {
      provider: { maintain: async (tenant: unknown, fn: (ctx: any) => Promise<unknown>) => (lent.push(tenant), await fn(APART)) },
      sessionManager: { isImplemented: () => true, purgeExpired: async (ctx: unknown) => (purged.push(ctx), 0) }
    }
    const tenant: any = { id: 'id-acme', slug: 'acme' }
    await jobs.control.job(CONTROL, { jobName: 'retention.job:control', signal: never })
    await jobs.tenants.job(CONTROL, { jobName: 'retention.job:tenants', signal: never, tenant } as any)
    expect(lent).toEqual([null, tenant])
    expect(purged).toEqual([APART, APART])
  })
})
