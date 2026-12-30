//
// What refuses to start, and what does not: a whole application in a process of its own, read from the
// project it is run in (fixtures/broken, fixtures/disabled, fixtures/unlimited).
//
import { expect } from 'expect'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { killProjects, runProject } from './fixtures/child.js'

describe('start() · what refuses the boot', () => {
  let dir: string
  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'volcanic-boot-'))
  })
  after(() => rmSync(dir, { recursive: true, force: true }))
  afterEach(killProjects)

  it('names every broken file of the application and its cause, in one message', async () => {
    const app = runProject('broken', 'start.ts')
    expect(await app.exit).toEqual([3, null])
    const message: string = JSON.parse(await app.said('refused'))
    for (const [file, cause] of [
      ['src/hooks/onRequests.ts', "'onRequests' is not a Fastify hook"],
      ['src/hooks/onSend.ts', 'the hook file throws'],
      ['src/schemas/thing.ts', 'the schema file throws'],
      ['src/api/unreadable/routes.ts', 'the routes file throws'],
      ['things', 'duplicated path [GET /]'],
      ['things', "the controller exports no function 'missing'"],
      ['things', 'the controller file throws'],
      ['things', 'no such file']
    ]) {
      const lines = message.split('\n').filter((line) => line.includes(cause))
      expect({ cause, found: lines.length }).toEqual({ cause, found: 1 })
      expect(lines[0]).toContain(file)
    }
    expect(message).toContain('8 problems')
    expect(message).not.toContain('/off')
  })

  it('takes a route switched off on purpose, whatever it points to', async () => {
    const app = runProject('disabled', 'start.ts')
    expect(await app.exit).toEqual([0, null])
    expect(app.events()).toEqual(['started'])
  })

  it('refuses a policy it does not know before it listens', async () => {
    const app = runProject('disabled', 'start.ts', { MFA_POLICY: 'SOMETIMES' })
    expect(await app.exit).toEqual([3, null])
    expect(await app.said('refused')).toContain('SOMETIMES')
    expect(app.events()).not.toContain('started')
  })

  it('names, once, the routes whose limit nobody applies while the plugin is off', async () => {
    const off = runProject('unlimited', 'start.ts', { LOG_LEVEL: 'warn' })
    expect(await off.exit).toEqual([0, null])
    const lines = off.output().split('\n').filter((line) => line.includes('rateLimit plugin is off'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('POST /auth/flow/start')

    const on = runProject('unlimited', 'start.ts', { LOG_LEVEL: 'warn', LIMITED: 'true' })
    expect(await on.exit).toEqual([0, null])
    expect(on.output()).not.toContain('rateLimit plugin')
  })

  it('a manifest dump that fails ends with 1, one that is written with 0', async () => {
    const written = path.join(dir, 'manifest.json')
    const dumps = [path.join(dir, 'nowhere', 'manifest.json'), written].map(
      (file) => runProject('disabled', 'start.ts', { MANIFEST_DUMP: file, MANIFEST_DUMP_EXIT: 'true' }).exit
    )
    expect(await Promise.all(dumps)).toEqual([
      [1, null],
      [0, null]
    ])
    expect(JSON.parse(readFileSync(written, 'utf8')).version).toBe(2)
  })
})
