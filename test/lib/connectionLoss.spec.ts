/* eslint-disable @typescript-eslint/no-explicit-any */
//
// A connection that breaks under a statement: the caller reads a database that is not there, never
// a wrong credential and never a statement that failed.
//
// The driver is the real one, on a socket: what a cut looks like is decided by `pg` and `pg-pool`,
// and a double would only repeat what this suite believes about them.
//
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { expect } from 'expect'
import { sql } from 'drizzle-orm'
import fastify from 'fastify'
import jwt from '@fastify/jwt'
import { start } from '../../db.js'
import onRequest from '../../lib/hooks/onRequest.js'
import { errorHandler } from '../../lib/util/errorHandler.js'
import { unavailable } from '../../lib/util/unavailable.js'
import { DatabaseUnavailableError, namingLoss } from '../../lib/database/adapters/postgres/connectionLoss.js'
import { guardPool } from '../../lib/database/adapters/postgres/guard.js'
import { pgServer, type Answer, type PgServer } from './fixtures/pgServer.js'

const ON_USERS = /from\s+(?:"public"\.)?"user"/i
const CUTS: Record<string, (answer: Answer) => void> = {
  'ended by the server': (answer) => answer.finish(),
  'broken on the way': (answer) => answer.break()
}

describe('a connection lost under a statement', () => {
  const globals = globalThis as any
  let saved: Record<string, unknown>
  let server: PgServer
  let layer: any

  const open = async (cut: (answer: Answer) => void) => {
    server = await pgServer((statement, answer) => (ON_USERS.test(statement) ? cut(answer) : answer.ok()))
    layer = await start({ control: { url: server.url } } as any)
  }

  before(() => {
    // Read here and not above: the specs loaded later set theirs while they load.
    saved = { roles: globals.roles, config: globals.config, log: globals.log }
    globals.roles = { public: { code: 'public' }, admin: { code: 'admin' } }
    globals.config = { options: {} }
    globals.log = { warn: () => undefined, error: () => undefined }
  })
  after(() => Object.assign(globals, saved))
  afterEach(async () => {
    await layer?.shutdown()
    await server?.close()
    layer = undefined
  })

  for (const [how, cut] of Object.entries(CUTS)) {
    it(`${how}, answers 503 through the authentication of a protected and of a public route`, async () => {
      await open(cut)
      const app: any = fastify()
      await app.register(jwt, { secret: 'x'.repeat(40) })
      app.setErrorHandler(errorHandler)
      app.decorate('provider', layer.provider)
      app.decorate('userManager', layer.userManager)
      app.decorate('tokenManager', { isImplemented: () => false })
      app.addHook('onRequest', async (req: any) => {
        req.control = layer.provider.control()
      })
      app.addHook('onRequest', onRequest)
      const answering = (code: string) => ({ config: { requiredRoles: [{ code }] } }) as any
      app.get('/protected', answering('admin'), async () => ({ ok: true }))
      app.get('/public', answering('public'), async () => ({ ok: true }))
      await app.ready()

      try {
        const authorization = `Bearer ${app.jwt.sign({ sub: 'ext-1' })}`
        for (const url of ['/protected', '/public']) {
          const response = await app.inject({ url, headers: { authorization } })
          expect([url, response.statusCode, response.json().code]).toEqual([url, 503, 'DATABASE_UNAVAILABLE'])
          expect(Number(response.headers['retry-after'])).toBeGreaterThan(0)
          expect(response.body).not.toMatch(/select/i)
        }
        // A token that is not ours is still a wrong credential.
        const foreign = await app.inject({ url: '/protected', headers: { authorization: 'Bearer abc' } })
        expect(foreign.statusCode).toBe(401)
      } finally {
        await app.close()
      }
    })

    it(`${how}, has one name in every way of sending a statement`, async () => {
      await open(cut)
      const control: any = layer.provider.control()
      const users = control.tables.user
      const ways: Record<string, () => Promise<unknown>> = {
        builder: () => control.db.select().from(users),
        'builder in a transaction': () => control.transaction((tx: any) => tx.select().from(users)),
        execute: () => control.execute(sql`select 1 from "user"`),
        raw: () => control.raw.query('select 1 from "user"')
      }
      for (const [way, run] of Object.entries(ways)) {
        const error = await run().catch((e: unknown) => e)
        expect([way, unavailable(error)?.code]).toEqual([way, 'DATABASE_UNAVAILABLE'])
      }
    })
  }

  it('is named for a callback too, in both places the driver takes one', async () => {
    server = await pgServer((_statement, answer) => answer.break())
    const { default: pg } = await import('pg')
    const pool: any = guardPool(new pg.Pool({ connectionString: server.url }))
    pool.on('error', () => undefined)
    const second = await new Promise((resolve) => pool.query('select 1', (error: unknown) => resolve(error)))
    const third = await new Promise((resolve) => pool.query('select $1', ['1'], (error: unknown) => resolve(error)))
    expect(second).toBeInstanceOf(DatabaseUnavailableError)
    expect(third).toBeInstanceOf(DatabaseUnavailableError)
    expect((second as Error).cause).toBeInstanceOf(Error)
    await pool.end()
  })

  it('is named whatever broke the line, from a route that is gone to a record that cannot be decrypted', async () => {
    server = await pgServer(() => undefined)
    const { default: pg } = await import('pg')
    const pool: any = guardPool(new pg.Pool({ connectionString: server.url, max: 1 }))
    pool.on('error', () => undefined)
    let stream: any
    pool.on('acquire', (client: any) => (stream = client.connection.stream))
    try {
      for (const code of ['ECONNRESET', 'EHOSTUNREACH', 'ENETDOWN', 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC', undefined]) {
        const broken = Object.assign(new Error(`the line broke: ${code}`), code && { code })
        const arrived = server.statements.length
        const answer = pool.query('select 1').catch((e: unknown) => e)
        while (server.statements.length === arrived) await new Promise((resolve) => setImmediate(resolve))
        stream.destroy(broken)
        expect([code, await answer]).toEqual([code, expect.objectContaining({ code: 'DATABASE_UNAVAILABLE', cause: broken })])
      }
    } finally {
      await pool.end()
    }
  })

  it('leaves any other failure of a statement as it is', async () => {
    await open((answer) => answer.error('42703', 'column does not exist'))
    const control: any = layer.provider.control()
    const error = await control.db
      .select()
      .from(control.tables.user)
      .catch((e: unknown) => e)
    expect(unavailable(error)).toBeNull()
    expect(error.cause).toMatchObject({ code: '42703' })
    expect(error.cause).not.toBeInstanceOf(DatabaseUnavailableError)
  })

  it('is what the server says too: out of memory, an idle session ended, any connection exception', () => {
    for (const code of ['53200', '57P05', '08000', '08003', '08006', '08P01']) {
      expect([code, unavailable({ code })?.code]).toEqual([code, 'DATABASE_UNAVAILABLE'])
    }
  })

  it('is not what an HTTP call of the application fails with, though the code is the same', () => {
    for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED']) expect(unavailable({ code })).toBeNull()
  })

  it('knows every message with which the installed driver says it', () => {
    const require = createRequire(import.meta.url)
    const sources = ['pg/lib/client.js', 'pg-pool'].map((file) => readFileSync(require.resolve(file), 'utf8')).join('\n')
    const messages = [...sources.matchAll(/new Error\(\s*'([^']+)'/g)].map(([, message]) => message)
    const ofTheConnection = messages.filter((message) => /terminated|not queryable|timeout e/i.test(message))
    expect(ofTheConnection.length).toBeGreaterThanOrEqual(5)
    for (const message of ofTheConnection) {
      expect([message, namingLoss(new Error(message))]).toEqual([message, expect.any(DatabaseUnavailableError)])
    }
  })
})
