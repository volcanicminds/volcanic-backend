//
// Uploads from a page on another origin, and the time a client has to send a request: over a real
// connection, to an application in a process of its own (fixtures/uploads).
//
import { expect } from 'expect'
import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { killProjects, runProject, type Child } from './fixtures/child.js'

const PAGE = 'https://app.example'
const LIMIT_MS = 600
/** What tus sends its chunks as. */
const CHUNK = 'application/offset+octet-stream'

describe('uploads · from a page on another origin, and on a slow line', () => {
  let app: Child
  let port: number

  before(async () => {
    app = runProject('uploads', 'uploads/app.ts', { CORS_ORIGINS: PAGE, HTTP_REQUEST_TIMEOUT_MS: String(LIMIT_MS) })
    port = Number(await app.said('port'))
  })
  after(killProjects)

  const listed = (value: string | null) => (value ?? '').toLowerCase().split(/\s*,\s*/)

  it('lets the preflight of a tus client through, from the origins of the application alone', async () => {
    const preflight = (origin: string) =>
      fetch(`http://127.0.0.1:${port}/files`, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,tus-resumable,upload-length,upload-metadata'
        }
      })
    const allowed = await preflight(PAGE)
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get('access-control-allow-origin')).toBe(PAGE)
    expect(listed(allowed.headers.get('access-control-allow-headers'))).toEqual(
      expect.arrayContaining(['authorization', 'tus-resumable', 'upload-length', 'upload-metadata', 'upload-offset', 'content-type'])
    )
    expect((await preflight('https://elsewhere.example')).headers.get('access-control-allow-origin')).toBe(null)
  })

  it('answers an upload with the headers of the application, and tells the manager the policy is taken', async () => {
    const upload = (origin: string) => fetch(`http://127.0.0.1:${port}/files`, { method: 'POST', headers: { origin, 'content-type': CHUNK }, body: 'hello' })
    const allowed = await upload(PAGE)
    expect(allowed.status).toBe(201)
    expect(allowed.headers.get('location')).toBe('/files/5')
    expect(allowed.headers.get('access-control-allow-origin')).toBe(PAGE)
    expect(listed(allowed.headers.get('access-control-expose-headers'))).toEqual(
      expect.arrayContaining(['location', 'upload-offset', 'tus-resumable'])
    )
    // Put there by helmet.
    expect(allowed.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await upload('https://elsewhere.example')).headers.get('access-control-allow-origin')).toBe(null)
    expect(await app.said('cors')).toBe('host')
  })

  /** Sends the head of a request and then `chunks`, one every `every` ms; answers what came back and after how long. */
  async function slowly(url: string, chunks: string[], every: number, length = chunks.join('').length) {
    const begin = Date.now()
    const socket = connect(port, '127.0.0.1')
    let answer = ''
    let closed = false
    socket.on('data', (chunk) => (answer += chunk))
    socket.on('error', () => {})
    const end = new Promise<void>((resolve) => socket.once('close', () => ((closed = true), resolve())))
    const type = url === '/files' ? CHUNK : 'text/plain'
    socket.write(`POST ${url} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${type}\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`)
    for (const chunk of chunks) {
      await delay(every)
      if (closed) break
      socket.write(chunk)
    }
    await Promise.race([end, delay(5000, undefined, { ref: false })])
    socket.destroy()
    return { status: answer.split(' ')[1], closed, elapsed: Date.now() - begin }
  }

  it('closes on a request that does not come whole in time', async () => {
    const { status, closed } = await slowly('/echo', [], 0, 10)
    expect({ status, closed }).toEqual({ status: '408', closed: true })
  })

  it('takes an upload that is slow and alive, far past that time', async () => {
    const { status, elapsed } = await slowly('/files', Array(8).fill('0123456789'), LIMIT_MS / 3)
    expect(status).toBe('201')
    expect(elapsed).toBeGreaterThan(LIMIT_MS * 2)
  })

  it('closes on an upload that sends nothing for that time', async () => {
    const { status, closed } = await slowly('/files', ['begin'], 0, 100)
    expect({ status, closed }).toEqual({ status: undefined, closed: true })
  })
})
