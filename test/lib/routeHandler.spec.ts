/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'expect'
import Fastify from 'fastify'
import fs from 'fs'
import { registerHooks } from 'module'
import os from 'os'
import path from 'path'
import { Writable } from 'stream'
import { pathToFileURL } from 'url'
import { controllerHandler } from '../../lib/loader/router.js'

//
// Every route handler is wrapped in an async function, which reads the controller off its module
// at each call. A sync controller that answers through `reply.send()` returns
// undefined, and an async wrapper resolving undefined tells Fastify to send again. The second
// send happens while async `preSerialization` hooks are still running (the framework's tracking
// hook plus any project hook), so it wins the race: the client gets its 200, and the log gets
// ERR_HTTP_HEADERS_SENT and a phantom 500 on every request. The defect is only in the log, so
// that is what these assertions read.
//
;(global as any).log = {} // all log.x flags falsy -> silent

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volcanic-route-handler-'))
const controller = path.join(dir, 'probe')
fs.writeFileSync(
  controller + '.js',
  [
    'export function syncSend(_req, reply) { reply.send({ ok: true }) }',
    'export async function asyncReturnSend(_req, reply) { return reply.send({ ok: true }) }',
    'export async function asyncReturnValue() { return { ok: true } }',
    'export function syncReturnValue() { return { ok: true } }'
  ].join('\n')
)

const tick = () => new Promise((resolve) => setImmediate(resolve))

async function serve(func: string) {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(chunk.toString())
      done()
    }
  })
  const server = Fastify({ logger: { level: 'warn', stream } })
  // Two async hooks, as the sample has: each adds microtask turns before the payload is
  // serialized, which is what lets a second send overtake the first.
  server.addHook('preSerialization', async (_req, _reply, payload) => {
    await tick()
    return payload
  })
  server.addHook('preSerialization', async () => {
    await tick()
  })
  server.get('/probe', await controllerHandler(controller, func))
  await server.ready()
  const res = await server.inject({ method: 'GET', url: '/probe' })
  await tick()
  await server.close()
  return { res, log: lines.join('') }
}

describe('loader/router: controllerHandler', () => {
  after(() => fs.rmSync(dir, { recursive: true, force: true }))

  for (const func of ['syncSend', 'asyncReturnSend', 'asyncReturnValue', 'syncReturnValue']) {
    it(`answers once when the controller is ${func}`, async () => {
      const { res, log } = await serve(func)
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ ok: true })
      expect(log).not.toContain('ERR_HTTP_HEADERS_SENT')
      expect(log).not.toContain('already sent')
    })
  }

  it('refuses a function or a file that does not exist before there is a route', async () => {
    await expect(controllerHandler(controller, 'missing')).rejects.toThrow("the controller exports no function 'missing'")
    await expect(controllerHandler(path.join(dir, 'nowhere'), 'find')).rejects.toThrow(/no such file: .*nowhere\.\{ts,js\}/)
  })

  // Node caches the module anyway, so the only trace of a per-request import() is the loader
  // resolving the specifier again: the resolve hook sees every call.
  it('imports the controller module once, at the start and not on a request', async () => {
    const target = pathToFileURL(controller + '.js').href
    let resolves = 0
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === target) resolves++
        return next(specifier, context)
      }
    })
    try {
      const server = Fastify()
      server.get('/probe', await controllerHandler(controller, 'syncReturnValue'))
      await server.ready()
      expect(resolves).toBe(1)
      for (let i = 0; i < 3; i++) {
        expect((await server.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(200)
      }
      await server.close()
    } finally {
      hooks.deregister()
    }
    expect(resolves).toBe(1)
  })
})
