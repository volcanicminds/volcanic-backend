/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The two texts the framework writes by itself: the mark at the start and the line of a response.
//
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect } from 'expect'
import onResponse from '../../lib/hooks/onResponse.js'
import { print } from '../../lib/util/mark.js'

/** A logger at `trace` that keeps what it is given. */
const recorder = () => {
  const lines: string[] = []
  const write = (line: string) => lines.push(line)
  return { lines, log: { t: true, d: true, i: true, w: true, trace: write, debug: write, info: write, warn: write, error: write } }
}

describe('the mark at the start', () => {
  const cwd = process.cwd()
  let folder: string

  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'vb-mark-'))
    process.chdir(folder)
  })

  afterEach(() => {
    process.chdir(cwd)
    rmSync(folder, { recursive: true, force: true })
  })

  it('names the project the process runs in', () => {
    writeFileSync('package.json', JSON.stringify({ name: 'shop', version: '3.2.1' }))
    const { lines, log } = recorder()
    print(log)
    expect(lines).toEqual(expect.arrayContaining(['Package shop', 'Version 3.2.1']))
    expect(lines.join('\n')).not.toContain('undefined')
  })

  for (const [what, text] of [
    ['has no package.json', undefined],
    ['has one that is not JSON', '{'],
    ['has one that says null', 'null']
  ] as const)
    it(`is printed where the folder ${what}`, () => {
      if (text !== undefined) writeFileSync('package.json', text)
      const { lines, log } = recorder()
      print(log)
      expect(lines).toContain('Ciao')
      expect(lines.some((line) => line.startsWith('Version '))).toBe(false)
    })
})

describe('the line of a response', () => {
  let savedLog: any
  before(() => (savedLog = (global as any).log))
  after(() => ((global as any).log = savedLog))

  const lineOf = async (asked: any, sent: any) => {
    const { lines, log } = recorder()
    ;(global as any).log = log
    const reply = { statusCode: 200, getHeader: () => sent }
    await onResponse({ method: 'POST', url: '/orders?secret=1', headers: { 'content-length': asked } } as any, reply as any)
    return lines[0]
  }

  it('tells the bytes the two sides declare', async () => {
    expect(await lineOf('12', 34)).toBe('POST /orders 200 [req 12 res 34 bytes]')
  })

  it('tells no length of an answer that declares none, and none that is not a number', async () => {
    expect(await lineOf(undefined, undefined)).toBe('POST /orders 200 [req 0 bytes]')
    expect(await lineOf('12abc', undefined)).toBe('POST /orders 200 [req 0 bytes]')
  })
})
