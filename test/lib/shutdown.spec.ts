//
// How an instance stops, seen from outside: a whole application in a process of its own
// (fixtures/stopping), a request in flight, a job at work, and a signal.
//
import { expect } from 'expect'
import { setTimeout as delay } from 'node:timers/promises'
import { killProjects, runProject, type Child } from './fixtures/child.js'

/** The application with a slow request and a job at work, and the answer that request will get. */
async function working(env: Record<string, string> = {}) {
  const app = runProject('stopping', 'stopping/app.ts', env)
  const port = await app.said('port')
  const answer = fetch(`http://127.0.0.1:${port}/slow`).then(
    async (res) => ({ status: res.status, body: await res.json() }),
    () => 'cut' as const
  )
  await app.said('request begins')
  await app.said('job begins')
  // Wrapped: a promise returned bare from an async function would be waited for here.
  return { app, answered: () => answer }
}

describe('loader/shutdown · stopping an instance', () => {
  afterEach(killProjects)

  const ORDER = ['request ends', 'job ends', 'hook', 'data layer closed']
  const order = (app: Child) => app.events().filter((event) => ORDER.includes(event))

  it('SIGTERM answers the requests in flight, waits for the jobs, runs the hooks, closes the data layer and leaves with 0', async () => {
    const { app, answered } = await working()
    app.child.kill('SIGTERM')
    expect(await answered()).toEqual({ status: 200, body: { ok: true } })
    expect(await app.exit).toEqual([0, null])
    expect(order(app)).toEqual(ORDER)
  })

  it('closes in the same order through server.close(), and leaves no listener where the host owns the signals', async () => {
    const { app, answered } = await working({ HOST_SIGNALS: '1' })
    app.child.stdin.write('close\n')
    expect(await answered()).toEqual({ status: 200, body: { ok: true } })
    expect(await app.exit).toEqual([0, null])
    expect(order(app)).toEqual(ORDER)
    expect(app.events()).toContain('listeners 0')
  })

  it('with `handleSignals: false` leaves a signal to the host: here nobody listens, and Node ends the process', async () => {
    const { app, answered } = await working({ HOST_SIGNALS: '1' })
    app.child.kill('SIGTERM')
    expect(await app.exit).toEqual([null, 'SIGTERM'])
    expect(await answered()).toBe('cut')
    expect(order(app)).toEqual([])
  })

  it('leaves with 1 past SHUTDOWN_TIMEOUT_MS, whatever is still at work', async () => {
    const { app, answered } = await working({ STUCK: '1', SHUTDOWN_TIMEOUT_MS: '300' })
    app.child.kill('SIGTERM')
    expect(await app.exit).toEqual([1, null])
    expect(await answered()).toBe('cut')
  })

  it('leaves with 1 at once on a second signal', async () => {
    const { app, answered } = await working({ STUCK: '1' })
    app.child.kill('SIGTERM')
    await delay(100)
    expect(app.child.exitCode).toBe(null)
    app.child.kill('SIGINT')
    expect(await app.exit).toEqual([1, null])
    expect(await answered()).toBe('cut')
  })

  it('closes the data layer even when a hook fails', async () => {
    const { app } = await working({ HOOK_FAILS: '1' })
    app.child.kill('SIGTERM')
    await app.exit
    expect(order(app)).toEqual(ORDER)
  })
})
