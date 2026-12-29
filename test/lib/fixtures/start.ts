//
// Starts the fixture project it is run from with nothing injected, and says how it went.
//
import { start } from '../../../index.js'
import { say } from './say.js'

try {
  const server = await start()
  say('started')
  await server.close()
} catch (e) {
  say(`refused ${JSON.stringify((e as Error).message)}`)
  process.exit(3)
}
