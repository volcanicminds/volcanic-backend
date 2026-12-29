//
// An application in a process of its own, for what only a process shows: signals, exit codes, and a
// boot whose configuration is read once per process. The application says what happens on stdout, one
// event a line, with `say` (./say.ts).
//
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const FIXTURES = path.dirname(fileURLToPath(import.meta.url))

export type Child = ReturnType<typeof runProject>

const started = new Set<Child>()

/** Runs `script`, from the fixture project `project`, on the memory environment and any free port. */
export function runProject(project: string, script: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(FIXTURES, script)], {
    cwd: path.join(FIXTURES, project),
    env: {
      ...process.env,
      NODE_ENV: 'memory',
      AUTH_MODE: 'BEARER',
      JWT_SECRET: 'unit-test-secret-please-change-32-chars-long',
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      ...env
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => (err += chunk))
  // `close` and not `exit`: by then all the output is here.
  const exit = once(child, 'close') as Promise<[number | null, string | null]>
  const events = () => out.split('\n').flatMap((line) => (line.startsWith('@') ? [line.slice(1)] : []))

  const app = {
    child,
    exit,
    events,
    output: () => out + err,
    /** What follows the first event that begins with `name`; fails with the output when it does not come. */
    async said(name: string): Promise<string> {
      for (let i = 0; i < 1000; i++) {
        const found = events().find((event) => event.startsWith(name))
        if (found !== undefined) return found.slice(name.length).trim()
        if (child.exitCode !== null) break
        await delay(10)
      }
      throw new Error(`'${name}' never came: ${out}${err}`)
    }
  }
  started.add(app)
  return app
}

/** For `afterEach`: a test that failed halfway leaves nothing running. */
export function killProjects() {
  for (const { child } of started) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  started.clear()
}
