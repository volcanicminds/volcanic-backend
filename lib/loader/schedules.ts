/* eslint-disable @typescript-eslint/no-explicit-any */
import _ from 'lodash'
import type { DataHandle, DataProvider, JobFunction, JobRun, JobSchedule, Tenant, TenantManagement } from '../../types/global.js'
import { normalizePatterns } from '../util/path.js'
import { CronJob, SimpleIntervalJob, AsyncTask } from 'toad-scheduler'
import { Cron } from 'croner'
import { globSync } from 'glob'
import path from 'path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'url'
import { isTenancyEnabled } from '../util/tenancy.js'
import { activeTenant, lendTenant } from '../util/withTenant.js'

//
// Scheduled jobs, and where they run.
//
// A job DECLARES its plane and RECEIVES its handle. It never looks one up, so there is
// no path where the answer is "whatever was lying around":
//
//   scope: 'control'       the platform. The default, because a job that says nothing must
//                          not end up inside a customer's data
//   scope: 'tenant'        one named container, `tenant: '<slug>'`
//   scope: 'every-tenant'  once per active tenant, with the right handle each time
//
// The fan-out has the risk profile of the fleet migrator: it is bounded in
// concurrency, it stops when the server closes, and one tenant's failure does not cancel the
// others. It reports them all at the end instead, because a run that half worked and said
// nothing is worse than a run that failed.
//
// Every instance carries every job, and one instance runs each tick: the run takes an advisory
// lock of the control database, and an instance that finds it taken skips. A job whose schedule
// says `singleton: false` runs on every instance.
//
const MAX_CONCURRENCY = 16
/** The scheduler's timers hold no longer interval. */
const MAX_INTERVAL_MS = 2 ** 31 - 1
/** How long a cron tick stays taken: the clocks of two instances are never this far apart. */
const CRON_SKEW_MS = 30_000
/** The name of one job in a file's `jobs`, which follows the file's own in `<file>:<name>`. */
const JOB_KEY = /^[A-Za-z0-9_-]+$/

// The scheduler parses an expression only when the job is added, after listen(), and a refusal
// there stops the start. Read here by the same parser with the same timezone, a wrong expression
// or zone is one more reason not to load the job. `croner` is pinned to the major toad-scheduler
// depends on, so both read the same syntax.
function cronRefusal(expression: string, timezone?: string): string | null {
  try {
    const probe = new Cron(expression, { timezone, paused: true })
    probe.nextRun()
    probe.stop()
    return null
  } catch (e) {
    return (e as Error).message
  }
}

export async function load(): Promise<any[]> {
  const patterns = normalizePatterns(['..', 'schedules', '*.job.{ts,js}'], ['src', 'schedules', '*.job.{ts,js}'])
  const jobs: any = []

  const jobScheduleDefaults: JobSchedule = {
    active: false,
    type: 'interval',
    preventOverrun: true,
    singleton: true,
    scope: 'control',
    concurrency: 1,

    cron: {},

    interval: {
      days: 0,
      hours: 0,
      minutes: 0,
      seconds: 0,
      milliseconds: 0,
      runImmediately: false
    }
  }

  // A file carries one job, `job` with `schedule`, or several, `jobs` keyed by a name of their
  // own: work that needs more than one plane ships in one file, and a project mounting that file
  // cannot leave a part out. A file exporting both is refused, since which one runs would be a guess.
  // Imported as the routes are, never with `require`: under tsx a required file and what it imports
  // are a second copy of those modules, and state a job writes would not reach the requests.
  for (const pattern of patterns) {
    if (log.t) log.trace('Looking for ' + pattern)
    for (const f of globSync(pattern, { windowsPathsNoEscape: true })) {
      if (log.t) log.trace(`* Add job schedule from ${f}`)

      const fileName = path.basename(f, path.extname(f))
      const { job, schedule, jobs: several } = await import(pathToFileURL(path.resolve(f)).href)
      if (several === undefined) {
        admit(fileName, job, schedule)
        continue
      }

      const refuse = (why: string) => {
        if (log.e) log.error(`* Job ${fileName}: ${why}`)
      }
      if (job !== undefined || schedule !== undefined) {
        refuse('exports `jobs` next to `job` or `schedule`')
        continue
      }
      if (!_.isPlainObject(several)) {
        refuse('`jobs` must be an object of `{ job, schedule }` by name')
        continue
      }
      for (const [key, entry] of Object.entries(several as Record<string, any>)) {
        if (!JOB_KEY.test(key)) refuse(`'${key}' in \`jobs\` is not a name: letters, digits, '-' and '_'`)
        else admit(`${fileName}:${key}`, entry?.job, entry?.schedule)
      }
    }
  }

  function admit(jobName: string, job: any, s: any) {
    let isLoadedAndEnabled = false
    if (s && s.active) {
      isLoadedAndEnabled = true

      let schedule = _.cloneDeep(jobScheduleDefaults)
      schedule = _.merge(schedule, s)

      // Reported at error level, not trace: a job that silently does not exist is the
      // same operational surprise as a job that runs in the wrong place.
      const reject = (why: string) => {
        if (log.e) log.error(`* Job ${jobName}: ${why}`)
        isLoadedAndEnabled = false
      }

      // Without the option the scheduler plugin is never registered, and the first job added
      // to it would stop the start after listen().
      if (!global.config?.options?.scheduler) reject('the scheduler is off: set `scheduler: true` in config/general.ts')

      if (!job || typeof job !== 'function') reject('no exported `job` function')

      if (!schedule.type || !['cron', 'interval'].includes(schedule.type)) {
        reject('schedule.type must be cron or interval')
      }

      if (schedule.type === 'cron') {
        const { expression, timezone } = schedule.cron || {}
        const unreadable = expression ? cronRefusal(expression, timezone) : null
        if (!expression) reject('schedule.cron.expression not defined')
        else if (unreadable) reject(`schedule.cron is not readable: ${unreadable}`)
      }

      if (schedule.type === 'interval') {
        const totalIntervalMs = intervalMs(schedule)
        if (!(totalIntervalMs >= 1000)) {
          reject('schedule.interval must have a total greater or equal to 1s')
        } else if (totalIntervalMs >= MAX_INTERVAL_MS) {
          reject("schedule.interval must be shorter than 24 days: use `type: 'cron'`")
        }
      }

      // Where it runs is checked here, at load, and not at the first tick: a job that
      // names a plane the deployment does not have is a configuration mistake, and the
      // moment to say so is before it has run once.
      const scope = schedule.scope || 'control'
      if (!['control', 'tenant', 'every-tenant'].includes(scope)) {
        reject(`unknown scope '${scope}'. Use 'control', 'tenant' or 'every-tenant'`)
      }
      if (scope === 'tenant' && !schedule.tenant) {
        reject("scope 'tenant' needs `tenant: '<slug>'`: it says which container, and there is no default")
      }
      if (scope !== 'control' && !isTenancyEnabled()) {
        reject(`scope '${scope}' needs a \`tenants\` block: this deployment has none`)
      }

      if (isLoadedAndEnabled) {
        jobs.push({ jobName, schedule, job })
      }
    }

    if (log.d) log.debug(`* Job schedule ${jobName} ${isLoadedAndEnabled ? 'enabled' : 'disabled'}`)
  }

  if (log.i) log.info(`Scheduled Jobs loaded: ${jobs?.length || 0}`)
  return jobs
}

function intervalMs(schedule: JobSchedule): number {
  const { days = 0, hours = 0, minutes = 0, seconds = 0, milliseconds = 0 } = schedule.interval || {}
  return milliseconds + 1000 * (seconds + 60 * (minutes + 60 * (hours + 24 * days)))
}

/**
 * Until when the tick that began at `began` stays taken, once its work is done.
 *
 * The lock alone excludes two runs at the same moment, not two runs of the same tick: a job that
 * takes a second has let go before an instance started later, or whose clock is behind, gets to
 * it. An interval counts from each instance's own start, so its tick lasts the whole interval, less
 * the margin in which the holder lets go before its next one. A cron tick is the same moment
 * everywhere, so it lasts the skew of the clocks, never past half the way to the next.
 */
function tickEnds(schedule: JobSchedule, began: number): number {
  if (schedule.type === 'cron') {
    const probe = new Cron(String(schedule.cron?.expression), { timezone: schedule.cron?.timezone, paused: true })
    const next = probe.nextRun(new Date(began))?.getTime() ?? Infinity
    probe.stop()
    return began + Math.min(CRON_SKEW_MS, (next - began) / 2)
  }
  const period = intervalMs(schedule)
  return began + period - Math.min(1000, period / 10)
}

/**
 * Runs `body` as the only instance on this tick, or not at all. Settles with `body`; the lock
 * outlives it to the end of the tick, or to the server's closing. A lock on Postgres is one
 * connection of its own (`withLock`), so an interval job keeps one open in the whole cluster.
 */
function onOneInstance(
  provider: DataProvider,
  name: string,
  schedule: JobSchedule,
  signal: AbortSignal,
  track: JobRuns['track'],
  body: () => Promise<void>
): Promise<void> {
  const began = Date.now()
  return new Promise<void>((resolve, reject) => {
    const held = provider.withLock!(name, async () => {
      try {
        await body()
        resolve()
      } catch (e) {
        reject(e)
      }
      const left = tickEnds(schedule, began) - Date.now()
      if (left > 0 && !signal.aborted) await delay(left, undefined, { signal, ref: false }).catch(() => undefined)
      return true
    }).then((ran) => {
      if (ran === null && log.d) log.debug(`Job ${name} runs on another instance: skipped here`)
      resolve()
    }, reject)
    track(held)
  })
}

/** What one server has running for its jobs. */
export interface JobRuns {
  /** Aborted when the server closes: a fan-out in progress stops rather than walking the rest of the fleet. */
  readonly signal: AbortSignal
  track(run: Promise<unknown>): void
  /** Aborts the signal, and resolves when no run is left. */
  stop(): Promise<void>
}

export function jobRuns(): JobRuns {
  const closing = new AbortController()
  const running = new Set<Promise<unknown>>()
  return {
    signal: closing.signal,
    track(run) {
      const settled = run.catch(() => undefined).finally(() => running.delete(settled))
      running.add(settled)
    },
    async stop() {
      closing.abort()
      while (running.size) await Promise.all(running)
    }
  }
}

/**
 * Wraps a job into the function the scheduler calls, which is where the handle is chosen.
 *
 * Exported so the decision can be tested without a scheduler and without a clock: what
 * matters is which container each invocation received, not when it fired.
 *
 * Without a data layer there is no lock and no handle: a job of the control scope runs on every
 * instance with `ctx` undefined, and one that names a tenant is refused.
 */
export function runnerFor(
  server: any,
  jobName: string,
  schedule: JobSchedule,
  fn: JobFunction,
  signal: AbortSignal,
  track: JobRuns['track'] = () => {}
) {
  const scope = schedule.scope || 'control'

  return async function run(): Promise<void> {
    const provider = server?.['provider'] as DataProvider | undefined
    if (!provider) {
      if (scope !== 'control') throw new Error(`Job ${jobName}: no data layer is loaded, so there is no tenant to run on`)
      await fn(undefined as never, { jobName, signal })
      return
    }

    const control = (await provider.control()) as DataHandle
    if (schedule.singleton === false || !provider.withLock) return work(provider, control)
    // An advisory lock belongs to the database, which may carry one control plane per schema.
    const name = `job:${(control as { locator?: string }).locator ?? 'public'}:${jobName}`
    await onOneInstance(provider, name, schedule, signal, track, () => work(provider, control))
  }

  async function work(provider: DataProvider, control: DataHandle): Promise<void> {
    if (scope === 'control') {
      await fn(control, { jobName, signal })
      return
    }

    const tm = server['tenantManager'] as TenantManagement
    if (!tm?.isImplemented?.())
      throw new Error(`Job ${jobName}: tenancy is declared but no tenant manager can resolve it`)

    if (scope === 'tenant') {
      const tenant = await activeTenant(tm, control as never, String(schedule.tenant))
      await inTenant(provider, jobName, tenant, fn, signal)
      return
    }

    await everyTenant(provider, tm, control, jobName, schedule, fn, signal)
  }
}

/**
 * One tenant, one lease. The container is borrowed and given back around the call, exactly
 * as a request does, so a long fan-out cannot pin every container it has visited.
 */
async function inTenant(
  provider: DataProvider,
  jobName: string,
  tenant: Tenant,
  fn: JobFunction,
  signal: AbortSignal
): Promise<void> {
  await lendTenant(provider, tenant, `job:${jobName}`, (handle) => fn(handle, { jobName, tenant, signal }))
}

async function everyTenant(
  provider: DataProvider,
  tm: TenantManagement,
  control: DataHandle,
  jobName: string,
  schedule: JobSchedule,
  fn: JobFunction,
  signal: AbortSignal
): Promise<void> {
  const tenants = await tm.listActiveTenants(control as never)
  if (tenants.length === 0) {
    if (log.d) log.debug(`Job ${jobName}: no active tenant to run on`)
    return
  }

  const width = Math.min(Math.max(1, Math.trunc(Number(schedule.concurrency) || 1)), MAX_CONCURRENCY)
  const failures: string[] = []
  let next = 0
  let stopped = false

  const worker = async () => {
    for (;;) {
      if (signal.aborted) {
        stopped = true
        return
      }
      const index = next++
      if (index >= tenants.length) return

      const tenant = tenants[index]
      try {
        // The list was read when the fan-out began, and a fleet can take minutes: the row is
        // read again right before its job, so a tenant suspended meanwhile is refused.
        const row = await tm.getTenant(control as never, tenant.id)
        if (!row) throw new Error(`Tenant '${tenant.slug}' is not in the registry`)
        if (row.status !== 'active') throw new Error(`Tenant '${row.slug}' is ${row.status}`)
        await inTenant(provider, jobName, row, fn, signal)
      } catch (e) {
        // Collected, not rethrown: one customer's failure is not a reason to skip the
        // others, and a fan-out that stops halfway is the hardest kind to notice.
        const message = e instanceof Error ? e.message : String(e)
        failures.push(`${tenant.slug}: ${message}`)
        if (log.e) log.error(`Job ${jobName} failed on tenant ${tenant.slug}: ${message}`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(width, tenants.length) }, worker))

  const ran = Math.min(next, tenants.length) - failures.length
  if (log.i) log.info(`Job ${jobName}: ${ran}/${tenants.length} tenants ok${stopped ? ', interrupted' : ''}`)

  if (failures.length) {
    throw new Error(
      `Job ${jobName} failed on ${failures.length} of ${tenants.length} tenants:\n  - ${failures.join('\n  - ')}`
    )
  }
}

/**
 * Attaches the jobs to the scheduler, after `listen()`: a failed listen must not leave timers
 * behind. `runs` is stopped by the server's closing (lib/loader/shutdown.ts).
 */
export function start(server: any, jobs: any[], runs: JobRuns) {
  if (!jobs || jobs.length === 0) return

  log.trace('* Job schedule attach all tasks')

  jobs.forEach((job) => {
    const { schedule, job: fn, jobName } = job
    const run = runnerFor(server, jobName, schedule, fn, runs.signal, runs.track)
    const tracked = () => {
      const running = run()
      runs.track(running)
      return running
    }
    // Always the task the scheduler waits for: it is the only one `preventOverrun` holds for.
    const task = new AsyncTask(jobName, tracked, (err) => {
      log.error(`Job ${jobName} throws an error`)
      log.error(err)
    })

    if (schedule.type === 'cron') {
      const taskJob = new CronJob(
        {
          cronExpression: schedule.cron.expression,
          timezone: schedule.cron.timezone
        },
        task,
        {
          preventOverrun: schedule.preventOverrun
        }
      )
      server.scheduler.addCronJob(taskJob)
    } else {
      const taskJob = new SimpleIntervalJob(
        {
          days: schedule.interval.days || 0,
          hours: schedule.interval.hours || 0,
          minutes: schedule.interval.minutes || 0,
          seconds: schedule.interval.seconds || 0,
          milliseconds: schedule.interval.milliseconds || 0,
          runImmediately: schedule.interval.runImmediately
        },
        task,
        {
          preventOverrun: schedule.preventOverrun
        }
      )
      server.scheduler.addSimpleIntervalJob(taskJob)
    }
  })
}

export type { JobRun }
