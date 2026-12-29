/* eslint-disable @typescript-eslint/no-unsafe-function-type */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { normalizePatterns } from '../util/path.js'
import { problemIn } from './problems.js'
import { globSync } from 'glob'
import path from 'path'

/** Every hook Fastify has: a file of `src/hooks` is named after one. */
const hooks = [
  'onRequest',
  'onError',
  'onSend',
  'onResponse',
  'onTimeout',
  'onRequestAbort',
  'onReady',
  'onListen',
  'preClose',
  'onClose',
  'onRoute',
  'onRegister',
  'preParsing',
  'preValidation',
  'preSerialization',
  'preHandler'
]

/** Adds the hooks of the framework and of the project; answers what is wrong with their files. */
export async function apply(server: any): Promise<string[]> {
  const patterns = normalizePatterns(['..', 'hooks', '*.{ts,js}'], ['src', 'hooks', '*.{ts,js}'])
  const allHooks: Record<string, Function[]> = Object.fromEntries(hooks.map((name) => [name, []]))
  const problems: string[] = []

  for (const pattern of patterns) {
    if (log.t) log.trace('Looking for ' + pattern)
    const files = globSync(pattern, { windowsPathsNoEscape: true })

    for (const f of files) {
      if (f.endsWith('.d.ts')) continue

      const hookName = path.basename(f, path.extname(f))
      if (!hooks.includes(hookName)) {
        problems.push(problemIn(f, `'${hookName}' is not a Fastify hook, and a file here is named after one: ${hooks.join(', ')}`))
        continue
      }
      try {
        const module = await import(f)
        const fn = module.default || module
        if (typeof fn === 'function') allHooks[hookName].push((...args: unknown[]) => fn(...args))
        else problems.push(problemIn(f, 'the hook must be the default export, a function'))
      } catch (e) {
        problems.push(problemIn(f, e))
      }
    }
  }

  let count = 0
  for (const hookName of hooks) {
    const fns = allHooks[hookName]
    if (log.d) log.debug(`* Add ${fns.length} hooks for ${hookName}`)
    for (const fn of fns) server.addHook(hookName, fn)
    count += fns.length
  }

  if (log.i) log.info(`Hooks loaded: ${count}`)
  return problems
}
