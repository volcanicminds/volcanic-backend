/* eslint-disable @typescript-eslint/no-explicit-any */
//
// A value of the query string never reaches a write (docs/API_V5.md §2.1). `req.data()` is the query
// merged under the body, and the body schema closes the body alone: a writer that took it would
// store a key nobody checked, a reset code chosen by the caller among them.
//
// Read from the route tables, so a new route is held to the rule without being added to a list.
//
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect } from 'expect'

;(global as any).log = (global as any).log ?? {}

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../lib')
const MERGED = /\.data\(\)/

const resources = fs.readdirSync(path.join(LIB, 'api')).filter((name) => fs.existsSync(path.join(LIB, 'api', name, 'routes.ts')))
const load = async (...file: string[]) => await import(pathToFileURL(path.join(LIB, 'api', ...file)).href)

/** `resource/file.function` of every handler bound to a route that reads, or that writes, with its function. */
async function handlers(kind: 'reads' | 'writes') {
  const found = new Map<string, unknown>()
  for (const resource of resources) {
    for (const route of (await load(resource, 'routes.ts')).default.routes) {
      if ((route.method === 'GET') !== (kind === 'reads')) continue
      const [file, name] = String(route.handler).split('.')
      found.set(`${resource}/${file}.${name}`, (await load(resource, 'controller', `${file}.ts`))[name])
    }
  }
  return found
}

describe('routes · a write reads the body and never the query string', () => {
  it('holds on the handler of every writing route', async () => {
    const all = await handlers('writes')
    expect(all.size).toBeGreaterThan(50)
    expect([...all].filter(([, handler]) => typeof handler !== 'function').map(([name]) => name)).toEqual([])
    expect([...all].filter(([, handler]) => MERGED.test(String(handler))).map(([name]) => name)).toEqual([])
  })

  it('holds on what the handlers share: no function reads both but the handler of a GET', async () => {
    const reads = new Set([...(await handlers('reads')).keys()].map((name) => name.split('/')[1]))
    const readers: string[] = []
    for (const entry of fs.readdirSync(LIB, { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.ts') || entry.includes('migrations')) continue
      let inside = 'the module'
      for (const line of fs.readFileSync(path.join(LIB, entry), 'utf8').split('\n')) {
        inside = /^(?:export )?(?:default )?(?:async )?function (\w+)/.exec(line)?.[1] ?? /^(?:export )?const (\w+)/.exec(line)?.[1] ?? inside
        if (MERGED.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line)) readers.push(`${path.basename(entry, '.ts')}.${inside}`)
      }
    }
    expect(readers.length).toBeGreaterThan(0)
    expect(readers.filter((name) => !reads.has(name))).toEqual([])
  })
})
