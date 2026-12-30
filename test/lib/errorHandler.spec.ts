/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What a request that threw answers, what it leaves in the log, and who else hears of it. The
// hooks are the ones the loader registers, the framework's and a project's, because a framework
// hook that answers silences every hook after it.
//
import path from 'path'
import { fileURLToPath } from 'url'
import { expect } from 'expect'
import fastify from 'fastify'
import * as loaderHooks from '../../lib/loader/hooks.js'
import { errorHandler } from '../../lib/util/errorHandler.js'
import { levelOf } from '../../lib/util/logger.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(__dirname, './fixtures/errors')

const thrown = (message: string, over: any = {}) => Object.assign(new Error(message), over)

describe('util/errorHandler · one place answers an error', () => {
  const cwd = process.cwd()
  const saved: any = {}
  let lines: Array<{ level: string; line: any }>

  before(() => process.chdir(PROJECT))
  after(() => process.chdir(cwd))

  beforeEach(() => {
    saved.log = (global as any).log
    saved.hide = process.env.HIDE_ERROR_DETAILS
    lines = []
    const at = (level: string) => (line: any) => lines.push({ level, line })
    ;(global as any).log = { e: true, w: true, i: true, error: at('error'), warn: at('warn'), info: at('info') }
  })
  afterEach(() => {
    ;(global as any).log = saved.log
    if (saved.hide === undefined) delete process.env.HIDE_ERROR_DETAILS
    else process.env.HIDE_ERROR_DETAILS = saved.hide
    delete (global as any).onErrorSaw
  })

  /** One request to a route that throws `error`, behind every hook of that name the loader registers. */
  async function answer(error: unknown, hide: boolean, hooks: string[] = []) {
    process.env.HIDE_ERROR_DETAILS = String(hide)
    const server = fastify()
    await loaderHooks.apply({
      addHook: (name: string, fn: any) => (hooks.includes(name) ? server.addHook(name as any, fn) : undefined)
    })
    server.setErrorHandler(errorHandler)
    server.get('/boom', async () => {
      throw error
    })
    server.get('/status', async (_req, reply) => reply.status(403).send(new Error('not yours')))
    const res = await server.inject({ method: 'GET', url: error === undefined ? '/status' : '/boom?code=in-the-url' })
    await server.close()
    return { status: res.statusCode, headers: res.headers, body: res.json(), lines: lines.filter(({ line }) => !/^(Hooks loaded|Looking|\*)/.test(String(line))) }
  }

  it("runs a project's onError hook, and answers once", async () => {
    const saw: string[] = ((global as any).onErrorSaw = [])
    const { status, body, lines: logged } = await answer(thrown('boom', { statusCode: 409, code: 'TAKEN' }), false, ['onError'])
    expect(saw).toEqual(['boom'])
    expect(status).toBe(409)
    expect(body).toEqual({ statusCode: 409, error: 'TAKEN', code: 'TAKEN', message: 'boom' })
    expect(logged.length).toBe(1)
  })

  it('says INTERNAL_ERROR and nothing of the driver on a hidden 5xx', async () => {
    for (const error of [
      thrown('invalid input syntax for type uuid', { code: '22P02' }),
      thrown('connect ECONNREFUSED 10.0.0.7:5432', { code: 'ECONNREFUSED', name: 'AggregateError' }),
      thrown('boom', { error: 'relation "secret"' }),
      'a bare string'
    ]) {
      const { status, body } = await answer(error, true)
      expect(status).toBe(500)
      expect(body).toEqual({ statusCode: 500, error: 'Internal Server Error', code: 'INTERNAL_ERROR' })
    }
    const { status, body } = await answer(thrown('down', { statusCode: 503, code: 'ETIMEDOUT' }), true)
    expect(status).toBe(503)
    expect(body).toEqual({ statusCode: 503, error: 'Service Unavailable', code: 'INTERNAL_ERROR' })
  })

  it('answers 503, a code and when to try again to a failure that passes by itself, hidden or not', async () => {
    const inside = (cause: unknown) => thrown('Failed query: select 1', { cause })
    const cases: [unknown, string][] = [
      [thrown('all 20 in use', { statusCode: 503, code: 'TENANT_CONTAINERS_BUSY' }), 'TENANT_CONTAINERS_BUSY'],
      [thrown('connect 10.0.0.7', { statusCode: 503, code: 'DATABASE_UNAVAILABLE' }), 'DATABASE_UNAVAILABLE'],
      [inside(thrown('canceling statement due to statement timeout', { code: '57014' })), 'DATABASE_UNAVAILABLE'],
      [inside(inside(thrown('sorry, too many clients already', { code: '53300' }))), 'DATABASE_UNAVAILABLE']
    ]
    for (const [error, code] of cases) {
      for (const hide of [true, false]) {
        const { status, headers, body, lines: logged } = await answer(error, hide)
        expect([status, headers['retry-after'], body.code]).toEqual([503, '5', code])
        expect(JSON.stringify(body)).not.toMatch(/10\.0\.0\.7|select 1|all 20/)
        expect(logged.at(-1)).toEqual({ level: 'error', line: error })
      }
    }
  })

  it('shows what failed when details are allowed', async () => {
    expect((await answer(thrown('no such row', { code: '22P02' }), false)).body).toEqual({
      statusCode: 500,
      error: '22P02',
      code: '22P02',
      message: 'no such row'
    })
    expect((await answer('a bare string', false)).body).toMatchObject({ statusCode: 500, message: 'a bare string' })
  })

  it('never shows a statement nor its values, details allowed or not', async () => {
    const query = 'update "user" set "reset_password_tokens" = $1'
    const failed = () => thrown(`Failed query: ${query}\nparams: s3cret-token`, { query, params: ['s3cret-token'] })
    for (const hidden of [false, true]) {
      const { body } = await answer(failed(), hidden)
      expect(body.statusCode).toBe(500)
      expect(JSON.stringify(body)).not.toMatch(/s3cret-token|reset_password_token/)
    }
  })

  it('withholds the message of a hidden 4xx, and never its code', async () => {
    const refused = thrown('acme is not yours', { statusCode: 409, code: 'TENANT_MISMATCH' })
    expect((await answer(refused, true)).body).toEqual({ statusCode: 409, error: 'TENANT_MISMATCH', code: 'TENANT_MISMATCH' })
  })

  it('keeps the status a controller set before sending an Error', async () => {
    const { status, body } = await answer(undefined, false)
    expect(status).toBe(403)
    expect(body.message).toBe('not yours')
  })

  it('logs each error once: a failure as an error with its stack, a refusal below it', async () => {
    const failure = thrown('boom')
    expect((await answer(failure, true)).lines).toEqual([{ level: 'error', line: failure }])
    for (const [statusCode, level] of [[400, 'info'], [404, 'info'], [401, 'warn'], [409, 'warn']] as const) {
      lines = []
      const { lines: logged } = await answer(thrown('no', { statusCode, code: 'NOPE' }), true)
      expect(logged).toEqual([{ level, line: 'GET /boom refused with NOPE: no' }])
    }
  })

  it('logs an answer below 500 at warn or lower', async () => {
    expect([200, 204, 304, 400, 401, 403, 404, 409, 422, 429, 500, 503].map((s) => [s, levelOf(s)])).toEqual([
      [200, 'info'], [204, 'info'], [304, 'warn'], [400, 'info'], [401, 'warn'], [403, 'warn'], [404, 'info'],
      [409, 'warn'], [422, 'info'], [429, 'warn'], [500, 'error'], [503, 'error']
    ])
    const { default: onResponse } = await import('../../lib/hooks/onResponse.js')
    for (const statusCode of [404, 401, 500]) await onResponse({ method: 'GET', url: '/x?token=1' } as any, { statusCode } as any)
    expect(lines).toEqual([
      { level: 'info', line: 'GET /x 404' },
      { level: 'warn', line: 'GET /x 401' },
      { level: 'error', line: 'GET /x 500' }
    ])
  })
})
