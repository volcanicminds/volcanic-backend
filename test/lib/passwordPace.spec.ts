//
// The delay on the passwords tried on one address. Unit first, with a clock the test holds, then
// through the `password` method, where the order matters: the wait comes before any row is read. The
// HTTP answer is in `authFlowRoutes.spec.ts`.
//
import { expect } from 'expect'
import { createPasswordPace, waitAfter } from '../../lib/util/passwordPace.js'
import { passwordAuthenticator } from '../../lib/auth/authenticators/password.js'

;(global as any).log = {}

const ANNA = { plane: 'tenant' as const, tenantId: 't-1', email: 'anna@x.test' }
const wrong = async () => 'wrong'
const right = async () => 'right'
const isWrong = (answer: string) => answer === 'wrong'

/** A pace whose waits are written down, and end when the test says so (at once by default). */
function paced(options: { maxAddresses?: number; hold?: boolean } = {}) {
  const waits: number[] = []
  const release: Array<() => void> = []
  const pace = createPasswordPace({
    maxAddresses: options.maxAddresses,
    sleep: (ms) => {
      waits.push(ms)
      return options.hold ? new Promise<void>((resolve) => release.push(resolve)) : Promise.resolve()
    }
  })
  return { pace, waits, release }
}

/** Everything that can go on without a timer has gone on. */
const settled = () => new Promise((resolve) => setImmediate(resolve))

/** A clock that jumps to the next wait to end whenever nothing else is left to do. */
function simulated() {
  let time = 0
  const timers: Array<{ at: number; go: () => void }> = []
  return {
    now: () => time,
    sleep: (ms: number) => (ms ? new Promise<void>((go) => timers.push({ at: time + ms, go })) : Promise.resolve()),
    async play(work: Promise<unknown>) {
      let over = false
      void work.finally(() => (over = true))
      for (await settled(); !over; await settled()) {
        timers.sort((a, b) => a.at - b.at)
        const next = timers.shift()
        if (!next) throw new Error('Nobody is waiting, and the work is not over')
        time = next.at
        next.go()
      }
    }
  }
}

describe('util/passwordPace · failures in a row slow an address down', () => {
  it('waits from the sixth attempt, doubling up to five seconds', async () => {
    expect([0, 4, 5, 6, 7, 8, 9, 10, 50].map(waitAfter)).toEqual([0, 0, 250, 500, 1000, 2000, 4000, 5000, 5000])
    const { pace, waits } = paced()
    for (let i = 0; i < 8; i++) await pace.run(ANNA, wrong, isWrong)
    expect(waits).toEqual([250, 500, 1000])
  })

  it('starts again after a right password, which waits its turn too', async () => {
    const { pace, waits } = paced()
    for (let i = 0; i < 5; i++) await pace.run(ANNA, wrong, isWrong)
    expect(await pace.run(ANNA, right, isWrong)).toEqual({ paced: false, result: 'right' })
    expect(waits).toEqual([250])
    for (let i = 0; i < 5; i++) await pace.run(ANNA, wrong, isWrong)
    expect(waits).toEqual([250])
  })

  it('counts one address however it is written, and apart per plane and tenant', async () => {
    const { pace, waits } = paced()
    for (let i = 0; i < 5; i++) await pace.run({ ...ANNA, email: i % 2 ? ' ANNA@x.test ' : ANNA.email }, wrong, isWrong)
    await pace.run({ ...ANNA, tenantId: 't-2' }, wrong, isWrong)
    await pace.run({ plane: 'control', tenantId: null, email: ANNA.email }, wrong, isWrong)
    expect(waits).toEqual([])
    await pace.run(ANNA, wrong, isWrong)
    expect(waits).toEqual([250])
  })

  it('queues five, tells the sixth when to come back, and checks the queue one at a time', async () => {
    const { pace, waits, release } = paced({ hold: true })
    let checked = 0
    const guess = async () => (checked++, 'wrong')
    const burst = Array.from({ length: 11 }, () => pace.run(ANNA, guess, isWrong))
    const sixth = (await burst[10]) as { paced: boolean; retryAt: Date }
    expect(sixth.paced).toBe(true)
    expect(sixth.retryAt.getTime()).toBeGreaterThan(Date.now())
    // Five were free. Of the queue, only the head is counting its delay.
    for (const [i, wait] of [250, 500, 1000, 2000, 4000].entries()) {
      await settled()
      expect([checked, waits.length, waits.at(-1)]).toEqual([5 + i, i + 1, wait])
      release[i]()
    }
    expect((await Promise.all(burst.slice(0, 10))).every((answer) => !answer.paced)).toBe(true)
    // The places are free again.
    const next = pace.run(ANNA, right, isWrong)
    await settled()
    release.at(-1)!()
    expect(await next).toMatchObject({ paced: false })
  })

  it('checks as many guesses in a minute for fifty guessers together as for one', async () => {
    const inAMinute = async (guessers: number) => {
      const clock = simulated()
      const pace = createPasswordPace({ sleep: clock.sleep })
      let checked = 0
      const guesser = async (client: string) => {
        while (clock.now() < 60_000) {
          const answer = await pace.run({ ...ANNA, client }, async () => (clock.now() < 60_000 && checked++, 'wrong'), isWrong)
          if (answer.paced) await clock.sleep(100)
        }
      }
      await clock.play(Promise.all(Array.from({ length: guessers }, (_, i) => guesser(`client-${i}`))))
      return checked
    }
    // Five free, five while the delay grows (7.75 s), then one every five seconds.
    expect(await inAMinute(50)).toBe(20)
    expect(await inAMinute(1)).toBe(20)
  })

  describe('the order of the queue', () => {
    /** Attempts by name: who got an answer, in order, and who was told to come back. */
    function clients(options: Parameters<typeof paced>[0] = { hold: true }) {
      const { pace, waits, release } = paced(options)
      const checked: string[] = []
      const attempt = (client: string, name = client, answer = 'wrong') =>
        pace.run({ ...ANNA, client }, async () => (checked.push(name), answer), isWrong)
      /** The delay in progress ends. */
      const turn = async () => {
        await settled()
        release.shift()!()
        await settled()
      }
      return { checked, waits, attempt, turn }
    }

    it('checks the owner next while a stranger keeps the queue full, and again after a slip', async () => {
      const { checked, waits, attempt, turn } = clients()
      for (let i = 0; i < 5; i++) await attempt('stranger')
      const parked = Array.from({ length: 5 }, (_, i) => attempt('stranger', `parked ${i}`))
      expect(await attempt('stranger')).toMatchObject({ paced: true })
      checked.length = 0

      const slip = attempt('owner', 'slip')
      expect(await parked[4]).toMatchObject({ paced: true, retryAt: expect.any(Date) })
      await turn()
      expect(await slip).toEqual({ paced: false, result: 'wrong' })
      // One place is free, and the stranger takes it back.
      parked[4] = attempt('stranger', 'parked again')
      const right = attempt('owner', 'owner', 'right')
      expect(await parked[4]).toMatchObject({ paced: true })
      await turn()
      expect(await right).toEqual({ paced: false, result: 'right' })
      expect(checked).toEqual(['slip', 'owner'])

      // The right password starts the count over, and the ones still there go one after the other.
      for (let i = 0; i < 4; i++) await turn()
      expect(checked).toEqual(['slip', 'owner', 'parked 0', 'parked 1', 'parked 2', 'parked 3'])
      expect(waits).toEqual([250, 500, 0, 0, 0, 0])
    })

    it('gives the turn in order of arrival among clients that failed as often, and no place to one more of them', async () => {
      const { checked, attempt, turn } = clients()
      for (const client of ['a', 'b', 'c', 'd', 'e']) await attempt(client)
      const waiting = ['c', 'a', 'e', 'b', 'd'].map((client) => attempt(client, `${client} again`))
      expect(await attempt('d')).toMatchObject({ paced: true })
      checked.length = 0
      for (let i = 0; i < 5; i++) await turn()
      await Promise.all(waiting)
      expect(checked).toEqual(['c again', 'a again', 'e again', 'b again', 'd again'])
    })

    it('forgets who failed at a right password, also when others are still waiting', async () => {
      const { checked, attempt, turn } = clients()
      for (const client of ['stranger', 'stranger', 'stranger', 'owner', 'owner']) await attempt(client)
      const parked = attempt('stranger', 'parked')
      const right = attempt('owner', 'owner', 'right')
      await turn()
      expect(await right).toEqual({ paced: false, result: 'right' })

      for (const client of ['a', 'b', 'c', 'd']) await attempt(client)
      checked.length = 0
      const waiting = [parked, attempt('a', 'a again'), attempt('owner', 'slip')]
      for (let i = 0; i < 3; i++) await turn()
      await Promise.all(waiting)
      expect(checked).toEqual(['parked', 'slip', 'a again'])
    })

    it('tells a thousand clients apart, and takes the one that failed longest ago for a new one', async function () {
      this.timeout(20000)
      const orderAfter = async (others: number) => {
        const { checked, attempt, turn } = clients()
        const failing = async (client: string) => {
          const answer = attempt(client)
          await settled()
          if (checked.at(-1) !== client) await turn()
          await answer
        }
        for (let i = 0; i < 3; i++) await failing('stranger')
        for (let i = 0; i < others; i++) await failing(`other ${i}`)
        checked.length = 0
        const both = [attempt('stranger'), attempt('newcomer')]
        await turn()
        await turn()
        await Promise.all(both)
        return checked
      }
      expect(await orderAfter(999)).toEqual(['newcomer', 'stranger'])
      expect(await orderAfter(1000)).toEqual(['stranger', 'newcomer'])
    })

    it('frees the place of a client that hangs up while it waits, and checks nothing for it', async () => {
      const { pace, waits, release } = paced({ hold: true })
      for (let i = 0; i < 5; i++) await pace.run(ANNA, wrong, isWrong)
      const checked: string[] = []
      const attempt = (client: string, gone?: AbortSignal) =>
        pace.run({ ...ANNA, client, gone }, async () => (checked.push(client), 'wrong'), isWrong)
      const hangingUp = Array.from({ length: 5 }, () => new AbortController())
      const lost = hangingUp.map((up, i) => attempt(`lost ${i}`, up.signal))
      await settled()
      expect(await attempt('early')).toMatchObject({ paced: true })
      hangingUp.forEach((up) => up.abort())
      expect(await Promise.all(lost)).toEqual(Array(5).fill(expect.objectContaining({ paced: true })))
      expect(await attempt('closed already', hangingUp[0].signal)).toMatchObject({ paced: true })

      // The delay in progress ends with nobody left, and the next attempt gets a turn of its own.
      release.shift()!()
      await settled()
      const next = attempt('owner')
      await settled()
      expect(waits).toHaveLength(2)
      release.shift()!()
      expect(await next).toEqual({ paced: false, result: 'wrong' })
      expect(checked).toEqual(['owner'])
    })

    it('puts the clients that hang up behind the owner: a few in rotation do not keep every place', async () => {
      const { pace, waits, release } = paced({ hold: true })
      for (let i = 0; i < 5; i++) await pace.run(ANNA, wrong, isWrong)
      const checked: string[] = []
      const attempt = (client: string, answer = 'wrong', gone?: AbortSignal) =>
        pace.run({ ...ANNA, client, gone }, async () => (checked.push(client), answer), isWrong)
      const wave = (up?: AbortController) => Array.from({ length: 5 }, (_, i) => attempt(`stranger ${i}`, 'wrong', up?.signal))
      const up = new AbortController()
      const hungUp = wave(up)
      await settled()
      up.abort()
      await Promise.all(hungUp)
      release.shift()!()
      await settled()

      const parked = wave()
      const owner = attempt('owner', 'right')
      await settled()
      release.shift()!()
      expect(await owner).toEqual({ paced: false, result: 'right' })
      expect(checked).toEqual(['owner'])
      // It counts for the order alone: the delay is the one of the five wrong passwords.
      expect(waits.slice(0, 2)).toEqual([250, 250])
      const drain = setInterval(() => release.splice(0).forEach((go) => go()), 1)
      await Promise.all(parked)
      clearInterval(drain)
    })
  })

  it('lets the known devices try at one pace of their own, whatever strangers do on the address', async () => {
    const { pace, waits, release } = paced({ hold: true })
    const strangers = Array.from({ length: 10 }, () => pace.run(ANNA, wrong, isWrong))
    const laptop = { ...ANNA, device: true }
    expect(await pace.run(ANNA, right, isWrong)).toMatchObject({ paced: true })
    expect(await pace.run(laptop, right, isWrong)).toEqual({ paced: false, result: 'right' })
    // Its right password starts nobody else's count over, and its wrong ones are slowed like any other.
    expect(await pace.run(ANNA, right, isWrong)).toMatchObject({ paced: true })
    for (let i = 0; i < 5; i++) await pace.run(laptop, wrong, isWrong)
    await settled()
    const before = waits.length
    const slowed = pace.run(laptop, wrong, isWrong)
    await settled()
    expect(waits.slice(before)).toEqual([250])
    // One count for all of them: a browser of the owner's more is not five free guesses more.
    const phone = pace.run({ ...ANNA, device: true, client: 'phone' }, right, isWrong)
    await settled()
    expect(waits.slice(before)).toEqual([250])
    const drain = setInterval(() => release.forEach((go) => go()), 1)
    await Promise.all([...strangers, slowed, phone])
    clearInterval(drain)
  })

  it('does not count an attempt nobody could verify', async () => {
    const { pace, waits } = paced()
    for (let i = 0; i < 10; i++) {
      await expect(pace.run(ANNA, () => Promise.reject(new Error('no database')), isWrong)).rejects.toThrow('no database')
    }
    expect(waits).toEqual([])
  })

  it('forgets the address untouched for longest once the map is full', async () => {
    const { pace, waits } = paced({ maxAddresses: 2 })
    const at = (email: string) => pace.run({ ...ANNA, email }, wrong, isWrong)
    for (let i = 0; i < 5; i++) await at('a@x.test')
    await at('b@x.test')
    await at('a@x.test')
    expect(waits).toEqual([250])
    await at('c@x.test')
    expect(pace.size()).toBe(2)
    // `b` was the oldest: `a`, touched after it, keeps its count.
    await at('a@x.test')
    expect(waits).toEqual([250, 500])
  })
})

describe('auth · the password method keeps the pace', () => {
  /** A user manager that counts its reads, for an address of its own in every test. */
  function world(known: boolean) {
    const email = `p${Math.random().toString(36).slice(2)}@x.test`
    let reads = 0
    const user = { id: 'row-1', externalId: 'x-1', email, password: 'hash', roles: [], blocked: false }
    const userManager = {
      retrieveUserByPassword: async (_c: unknown, _e: string, password: string) => (reads++, known && password === 'Right1!x' ? user : null),
      retrieveUserByEmail: async () => (known ? user : null),
      isValidUser: async () => true,
      isPasswordToBeChanged: () => false
    }
    const ctx = { plane: 'tenant', handle: {}, tenant: null, managers: { userManager } } as any
    return { email, login: (password: string) => passwordAuthenticator.verify(ctx, { email, password }), reads: () => reads }
  }

  // People type a password in the wrong box, and the log outlives the account.
  it('writes in the log the account that was refused, and never the address that was typed', async () => {
    const saved = (global as any).log
    const lines: string[] = []
    const write = (...args: unknown[]) => lines.push(JSON.stringify(args))
    ;(global as any).log = new Proxy({}, { get: () => write })
    try {
      for (const known of [true, false]) {
        const { email, login } = world(known)
        lines.length = 0
        await login('Wrong1!x')
        expect(lines).toHaveLength(1)
        expect(lines[0]).not.toContain(email)
        expect(lines[0]).not.toContain('Wrong1!x')
        expect(lines[0].includes('row-1')).toBe(known)
      }
    } finally {
      ;(global as any).log = saved
    }
  })

  for (const known of [true, false]) {
    it(`waits before it reads any row, for an address that ${known ? 'exists' : 'does not exist'}`, async () => {
      const { login, reads } = world(known)
      for (let i = 0; i < 5; i++) await login('Wrong1!x')
      expect(reads()).toBe(5)
      const sixth = login('Wrong1!x')
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(reads()).toBe(5)
      expect(await sixth).toEqual({ outcome: 'fail', reason: 'AUTH_INVALID_CREDENTIALS' })
      expect(reads()).toBe(6)
    })
  }

  it('answers AUTH_TOO_MANY_ATTEMPTS with the time to try again when too many wait', async () => {
    const { login } = world(true)
    const burst = Array.from({ length: 11 }, () => login('Wrong1!x'))
    const last = (await burst[10]) as any
    expect(last).toMatchObject({ outcome: 'fail', reason: 'AUTH_TOO_MANY_ATTEMPTS' })
    expect(new Date(last.retryAt).getTime()).toBeGreaterThan(Date.now())
    await Promise.all(burst)
  }).timeout(15_000)
})
