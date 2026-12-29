/* eslint-disable @typescript-eslint/no-explicit-any */
import { start } from './index.js'

// internal debug purpose
;(global as any).npmDebugServerStarted = true

start().catch((err) => {
  // Every refusal of the boot ends here but a few that call process.exit(1) themselves
  // (weak secrets, unsafe CORS): it must not become an unhandled rejection.
  console.error('Fatal: server failed to start', err)
  process.exit(1)
})
