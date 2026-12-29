import type { FastifyInstance } from 'fastify'
import type { ToadScheduler } from 'toad-scheduler'
import type { JobRuns } from './schedules.js'
import { envInt } from '../util/env.js'

//
// How an instance stops, in one order, whoever asks for it: a signal, or `server.close()`.
//
//   1. no new connection is accepted, and the requests in flight are answered (Fastify)
//   2. the scheduler stops, and the jobs running are told to stop and waited for
//   3. the `onClose` hooks, the project's and the plugins'
//   4. the data layer closes its pools
//
// Fastify drains before any `onClose` hook, and runs those from the last registered to the first.
// So `start()` calls `closeDataLayerLast` before it loads anything that may add a hook, and
// `stopJobsFirst` once everything has.
//

/** How often the connections a drained response leaves idle are looked for. */
const IDLE_SWEEP_MS = 100

const closing = new WeakSet<FastifyInstance>()

/** True from the moment the server starts closing. */
export const isClosing = (server: FastifyInstance): boolean => closing.has(server)

/** Step 4. `shutdown` is the one the data layer's `start()` returned. */
export function closeDataLayerLast(server: FastifyInstance, shutdown: (() => Promise<void>) | undefined): void {
  if (shutdown) server.addHook('onClose', () => shutdown())
}

/** Step 2, and what step 1 leaves to do: see `sweep`. */
export function stopJobsFirst(server: FastifyInstance, runs: JobRuns): void {
  let sweep: ReturnType<typeof setInterval> | undefined

  server.addHook('preClose', async () => {
    closing.add(server)
    // Node closes the idle connections once, when the server closes. One that is still answering
    // goes idle later, and a client that keeps it open would hold the drain for as long as
    // `keepAliveTimeout`.
    sweep = setInterval(() => server.server.closeIdleConnections?.(), IDLE_SWEEP_MS)
  })

  server.addHook('onClose', async () => {
    clearInterval(sweep)
    const { scheduler } = server as unknown as { scheduler?: ToadScheduler }
    scheduler?.stop()
    await runs.stop()
  })
}

const SIGNALS = ['SIGTERM', 'SIGINT'] as const

/** The servers a signal closes: one listener for the process, however many servers it starts. */
const listening = new Set<FastifyInstance>()
let stopping = false

function onSignal(signal: NodeJS.Signals): void {
  if (stopping) {
    if (log.w) log.warn(`${signal} received again: leaving without waiting`)
    process.exit(1)
  }
  stopping = true

  const limit = envInt('SHUTDOWN_TIMEOUT_MS', 30_000)
  if (log.i) log.info(`${signal} received: closing, within ${limit} ms`)
  // Never cleared: the process ends on one side or the other.
  setTimeout(() => {
    if (log.f) log.fatal(`Not closed within ${limit} ms (SHUTDOWN_TIMEOUT_MS): leaving with work in progress`)
    process.exit(1)
  }, limit)

  Promise.all([...listening].map((server) => server.close())).then(
    () => {
      if (log.i) log.info('Closed')
      process.exit(0)
    },
    (err) => {
      if (log.f) log.fatal({ err }, 'Closing failed')
      process.exit(1)
    }
  )
}

/**
 * Makes `SIGTERM` and `SIGINT` close `server` and end the process: with 0 when it closed, with 1
 * on a second signal, a failure, or after `SHUTDOWN_TIMEOUT_MS`. Until the server closes: a
 * process that closed its own servers gets Node's default behaviour back.
 */
export function handleSignals(server: FastifyInstance): void {
  if (!listening.size) for (const signal of SIGNALS) process.on(signal, onSignal)
  listening.add(server)
  server.server.once('close', () => {
    listening.delete(server)
    // While stopping the listener stays, for the second signal.
    if (!listening.size && !stopping) for (const signal of SIGNALS) process.off(signal, onSignal)
  })
}
