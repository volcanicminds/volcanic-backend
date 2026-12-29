//
// A whole application in its own process, for test/lib/shutdown.spec.ts: a slow route, a slow job, an
// `onClose` hook and a data layer, each saying on stdout when it starts and when it is over.
//
//   STUCK=1         the slow route never answers
//   HOOK_FAILS=1    the `onClose` hook throws
//   HOST_SIGNALS=1  the host keeps its signals, and closes the server when stdin says so
//
import type { FastifyInstance } from 'fastify'
import { start } from '../../../../index.js'
import { say } from './src/say.js'

const hostSignals = Boolean(process.env.HOST_SIGNALS)
const server: FastifyInstance = await start({
  handleSignals: !hostSignals,
  shutdown: async () => {
    say('data layer closed')
  }
})

if (hostSignals) {
  process.stdin.once('data', async () => {
    await server.close().catch((e: Error) => say(`close failed: ${e.message}`))
    say(`listeners ${process.listenerCount('SIGTERM') + process.listenerCount('SIGINT')}`)
    process.exit(0)
  })
}
const address = server.server.address()
say(`port ${typeof address === 'object' ? address?.port : address}`)
