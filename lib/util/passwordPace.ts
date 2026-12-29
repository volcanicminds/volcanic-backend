import { createHash } from 'crypto'
import { setTimeout as sleepFor } from 'timers/promises'
import type { AuthPlane } from '../../types/global.js'
import { normalizeEmail } from './email.js'

//
// The pace of the passwords tried on one address, whoever tries them: the limit per client does not
// see a guesser with many clients.
//
// A delay and not a lock: anybody can fail on somebody else's address, so a refusal after N failures
// would hand strangers a switch on every account. The address is counted whether or not it exists, or
// the delay itself would tell the two apart.
//
// Past the free failures the attempts on one address are checked one at a time, each at the end of a
// delay counted from the end of the one before it, so many clients together go no faster than one. At
// the longest delay that is one guess every five seconds, 17,280 a day (86,400 / 5). Few of them queue,
// and the next is told to come back: a guesser would be parking requests here for free.
//
// The turn goes to the client that failed least on the address, and a full queue gives its place up
// to it: a stranger who keeps failing waits behind the owner, who has failed once or never. A stranger
// stands level with the owner once for each client that has not failed yet, so N fresh clients hold
// the owner back by N turns at the most. Hanging up in the queue counts as failing for the order of
// the turns, and for nothing else: a client that never gets to a check would stay fresh for ever, and
// a handful of them in rotation would keep every place.
//
// A browser its owner has signed in from is known by a cookie (`knownDevice.ts`). An address has two
// counts, at the same pace: the browsers it is known on share one, everybody else the other. So a
// stranger who fails on it does not slow its owner's browser down, and whoever collects the cookies
// of many logins has the guesses of one.
//
// The count lives in this process: N instances give N times the guesses. The wait comes before any
// row is read, so it holds no connection and no lock.
//

const FREE_FAILURES = 5
const FIRST_WAIT_MS = 250
const MAX_WAIT_MS = 5000
const MAX_QUEUED = 5
/** Past it the address untouched for longest is forgotten: the map cannot be grown by inventing addresses. */
const MAX_ADDRESSES = 10_000
/**
 * The clients whose failures on one address are told apart; past it the one that failed longest ago is
 * forgotten, and counts as fresh. Each one costs a short key and a number.
 */
const MAX_CLIENTS = 1000
/** 96 bits of a digest: every client takes the same little room, whatever names it. */
const CLIENT_KEY_LENGTH = 16

export interface PacedAddress {
  plane: AuthPlane
  tenantId: string | null
  email: string
  /** Who is trying (`clientKey`): it decides the order of the queue, never the pace. */
  client?: string | null
  /** Whether the address is known on the browser that tries (`isKnownDevice`). */
  device?: boolean
  /** Aborted when the client goes away (`clientGone`): it leaves its place in the queue. */
  gone?: AbortSignal
}

export type PacedAnswer<T> = { paced: false; result: T } | { paced: true; retryAt: Date }

interface Waiting {
  client: string
  /** True at its turn, false when its place went to a client that failed less, or it went away. */
  settle: (admitted: boolean) => void
}

interface Entry {
  /** Wrong passwords in a row. */
  failures: number
  /** The same failures by client, and the times it hung up in the queue. */
  failedBy: Map<string, number>
  /** Admitted, and not answered yet. */
  checking: number
  queue: Waiting[]
  /** The delay of the next turn is running. */
  delaying: boolean
}

/** The wait of an attempt that comes after `failures` in a row. */
export const waitAfter = (failures: number): number =>
  failures < FREE_FAILURES ? 0 : Math.min(FIRST_WAIT_MS * 2 ** (failures - FREE_FAILURES), MAX_WAIT_MS)

/** The value of `Retry-After` for a moment to come: whole seconds, never zero. */
export const retryAfterSeconds = (at: Date): string => String(Math.max(1, Math.ceil((at.getTime() - Date.now()) / 1000)))

// Hashed, so an entry has one size and the map holds nobody's address in clear.
const keyOf = ({ plane, tenantId, email, device }: PacedAddress) =>
  createHash('sha256')
    .update(JSON.stringify([plane, tenantId, normalizeEmail(email), device === true]))
    .digest('base64url')

const clientKeyOf = (client: string) => createHash('sha256').update(client).digest('base64url').slice(0, CLIENT_KEY_LENGTH)

/** Sets `key` at the young end of a map of at most `max` keys; the old end makes room. */
function setYoungest<V>(map: Map<string, V>, key: string, value: V, max: number): V {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value as string)
  return value
}

export function createPasswordPace(options: { maxAddresses?: number; sleep?: (ms: number) => Promise<unknown> } = {}) {
  const { maxAddresses = MAX_ADDRESSES, sleep = (ms: number) => sleepFor(ms) } = options
  const entries = new Map<string, Entry>()

  const failuresOf = (entry: Entry, client: string) => entry.failedBy.get(client) ?? 0
  const countAgainst = (entry: Entry, client: string) =>
    setYoungest(entry.failedBy, client, failuresOf(entry, client) + 1, MAX_CLIENTS)

  // The ones ahead count as failures until they are checked, or a parallel burst would be free.
  const waitNow = (entry: Entry) => waitAfter(entry.failures + entry.checking + entry.queue.length)

  const leave = (entry: Entry, waiting: Waiting, admitted: boolean) => {
    entry.queue.splice(entry.queue.indexOf(waiting), 1)
    waiting.settle(admitted)
  }

  /** Gives the next turn at the end of its delay, once every attempt admitted before it has its answer. */
  async function next(entry: Entry): Promise<void> {
    if (entry.delaying || entry.checking || !entry.queue.length) return
    entry.delaying = true
    await sleep(waitAfter(entry.failures))
    entry.delaying = false
    // Everybody who waited may have gone away in the meantime.
    if (!entry.queue.length) return
    // Chosen now and not before the delay: whoever arrived during it has the same right to the turn.
    const least = entry.queue.reduce((a, b) => (failuresOf(entry, b.client) < failuresOf(entry, a.client) ? b : a))
    entry.checking++
    leave(entry, least, true)
  }

  /** Waits for a turn. False when the queue has no place for this client, or no longer has it. */
  function turn(entry: Entry, client: string, gone?: AbortSignal): Promise<boolean> {
    if (gone?.aborted) return Promise.resolve(false)
    if (entry.queue.length >= MAX_QUEUED) {
      const most = entry.queue.reduce((a, b) => (failuresOf(entry, b.client) >= failuresOf(entry, a.client) ? b : a))
      if (failuresOf(entry, most.client) <= failuresOf(entry, client)) return Promise.resolve(false)
      leave(entry, most, false)
    }
    return new Promise((settle) => {
      const waiting: Waiting = { client, settle }
      entry.queue.push(waiting)
      const hangUp = () => {
        if (!entry.queue.includes(waiting)) return
        countAgainst(entry, client)
        leave(entry, waiting, false)
      }
      gone?.addEventListener('abort', hangUp, { once: true })
      void next(entry)
    })
  }

  return {
    /** Runs `verify` at the pace of the address. `isWrong` says whether its answer is one more failure. */
    async run<T>(address: PacedAddress, verify: () => Promise<T>, isWrong: (result: T) => boolean): Promise<PacedAnswer<T>> {
      const key = keyOf(address)
      const client = clientKeyOf(address.client ?? '')
      const fresh: Entry = { failures: 0, failedBy: new Map(), checking: 0, queue: [], delaying: false }
      const entry = setYoungest(entries, key, entries.get(key) ?? fresh, maxAddresses)

      if (!waitNow(entry)) entry.checking++
      else if (!(await turn(entry, client, address.gone))) return { paced: true, retryAt: new Date(Date.now() + waitNow(entry)) }

      try {
        const result = await verify()
        // An attempt that throws counts for nothing: the database was away, nobody's password was wrong.
        if (isWrong(result)) {
          entry.failures++
          countAgainst(entry, client)
        } else {
          entry.failures = 0
          entry.failedBy.clear()
        }
        return { paced: false, result }
      } finally {
        entry.checking--
        void next(entry)
        // Kept while somebody is in it, or a new entry would open a second queue.
        if (!entry.failures && !entry.checking && !entry.queue.length && entries.get(key) === entry) entries.delete(key)
      }
    },

    size: () => entries.size
  }
}

export const passwordPace = createPasswordPace()
