/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The session-state guard: no `SET search_path` outside a transaction, anywhere in the data
// layer.
//
// The rule is enforced twice on purpose, at two different costs:
//
//   - `scripts/check-session-state.mjs` greps the sources in CI, so the statement cannot be
//     written by hand;
//   - this file watches the wire, so it cannot be *emitted* either: not by a helper, not
//     by a consumer's raw SQL, not by a future migration path that forgets the rule.
//
// A grep alone would be a coding convention. Watching the driver makes it a property of the
// running system: the framework imposes the isolation, it does not ask the caller to
// remember.
//
// Why the transaction is the exception and not a loophole: `SET LOCAL` is undone by the
// commit or the rollback, by definition of the statement. There is no path where it
// survives into the pool.
//
// Every spelling, including `SET LOCAL`: outside a transaction that one is a silent no-op
// in Postgres, and a statement that does nothing is a belief about the code that is wrong. So are
// `SET SCHEMA` and `set_config('search_path', ...)`, which are the same setting under two names,
// and a comment between two words changes nothing. A `set_config` that takes the name of the setting
// from a parameter or an expression is refused with them: what it sets is not known here.
//
// A text can always hide the setting better than this file can look for it, inside a function for
// one. After SQL written by hand the reset of lend.ts holds then; after a statement of the query
// builder nothing does, so a function that moves the setting has to declare its own
// `SET search_path` clause, which the server undoes when the function ends.
//
// The same choke point names the loss of a connection (connectionLoss.ts) and emits the query spans
// (queryTrace.ts): a statement the guard refuses never reaches the wire, so it has no span.
import { context } from '@opentelemetry/api'
import { readSql, transactionControl } from '../../sqlText.js'
import { DatabaseUnavailableError, sendNamingLoss, watchForLoss } from './connectionLoss.js'
import { endingCallback, settleInSpan, startQuerySpan } from './queryTrace.js'

/** The only statements read closely: what the query builder writes for ordinary tables names none of these. */
const WORTH_READING = /search_path|\bschema\b|set_config|u&"/i

/** They read and write rows, and `set` in them is a column: of what this file looks for, they can only call `set_config`. */
const OF_ROWS = new Set(['select', 'insert', 'update', 'delete', 'merge', 'with'])
/** They name functions and call none. */
const OF_NAMES = new Set(['grant', 'revoke', 'comment', 'drop'])
/** `create function ... set search_path = x` holds while the function runs: the session keeps its own. */
const ROUTINE = /^\s*(?:create\s+(?:or\s+replace\s+)?|alter\s+)(?:function|procedure|routine)\b/i

// `SET SCHEMA` takes a string; `ALTER TABLE ... SET SCHEMA` takes a name, moves a table and stays
// allowed. A name written with escapes (`U&"..."`) may be any setting, so it is taken for this one.
const SET = /(?:^|[\s(])set\s+(session\s+|local\s+)?(?:"?search_path\b|u&"|schema\s*(?:[a-z&]{0,2}'|\$\$))/gi
const CALL_OR_SIGN = /(?<![\w$])"?set_config"?\s*\(|[(),]/gi
/** The first argument of `set_config` when it is a string, as `readSql` leaves it. */
const LITERAL = /^(?:setting_name\s*(?:=>|:=)\s*)?e?'(search_path)?'(?:\s*::\s*text)?$/i
/** The third, when what the call sets ends with the transaction. */
const IS_LOCAL = /^(?:is_local\s*(?:=>|:=)\s*)?true$/i

/** How many `$tag$` inside one another are read. Hand-written code has two. */
const DEEPEST = 8

const BEGIN = /^\s*(?:begin|start\s+transaction)\b/i
const END = /^\s*(?:commit|rollback)\s*;?\s*$/i
const MAY_CONTROL = /\b(?:begin|commit|end|rollback|abort|transaction)\b/i

const QUALIFY =
  'A container is chosen by qualifying the tables (T-3.1); when raw SQL genuinely needs a ' +
  'search_path, run it inside a transaction with SET LOCAL.'
const NOT_BY_HAND =
  'A transaction is opened and closed by the `transaction()` of the handle, or of its `raw`. Closed by hand, what ' +
  'follows runs outside it and outside the schema it entered; opened by hand, it stays open on a connection that ' +
  'goes back to the pool.'
const TOO_DEEP = `It holds more than ${DEEPEST} \`$tag$\` inside one another, and what is in the last cannot be checked.`

/** Thrown before the statement reaches the connection: the guard fails closed. */
export class SessionStateError extends Error {
  readonly code = 'DB_SESSION_STATE_FORBIDDEN'
  constructor(text: string, instead = QUALIFY) {
    super(`Refused a statement that would leave state on the pooled connection: ${text.trim().slice(0, 120)}. ${instead}`)
    this.name = 'SessionStateError'
  }
}

/** The text of a `pg` query, in any of the shapes the driver accepts. Unknown shapes read as ''. */
export function queryTextOf(config: unknown): string {
  if (typeof config === 'string') return config
  const text = (config as { text?: unknown })?.text
  return typeof text === 'string' ? text : ''
}

/** Whether a `set_config` in `statement` may move the setting. The brackets are counted: an argument may be a call. */
function movesThroughCall(statement: string, undone: boolean): boolean {
  if (!/set_config/i.test(statement)) return false
  /** The brackets open at this point: null for one that is not a `set_config`. */
  const open: ({ args: string[]; from: number } | null)[] = []
  for (const sign of statement.matchAll(CALL_OR_SIGN)) {
    const end = sign.index + sign[0].length
    if (sign[0] === '(') open.push(null)
    else if (sign[0] !== ',' && sign[0] !== ')') open.push({ args: [], from: end })
    else {
      const call = open.at(-1)
      call?.args.push(statement.slice(call.from, sign.index).trim())
      if (call) call.from = end
      if (sign[0] === ',') continue
      open.pop()
      if (call && movesSetting(call.args, undone)) return true
    }
  }
  // A call that is never closed does not run: the server refuses the statement.
  return false
}

function movesSetting([name, , isLocal = '']: string[], undone: boolean): boolean {
  const literal = LITERAL.exec(name)
  if (literal && !literal[1]) return false
  return !(undone && IS_LOCAL.test(isLocal))
}

/** Whether one statement, as `readSql` leaves it, moves the setting past the transaction it runs in. */
function movesSearchPath(statement: string, undone: boolean): boolean {
  const first = firstWord(statement)
  if (OF_NAMES.has(first)) return false
  if (movesThroughCall(statement, undone)) return true
  if (OF_ROWS.has(first) || ROUTINE.test(statement)) return false
  // Past an `update` a `set` gives a value to a column: in a rule, in the code of a function.
  const update = statement.search(/\bupdate\b/i)
  for (const set of (update < 0 ? statement : statement.slice(0, update)).matchAll(SET)) {
    if (!undone || !/^local/i.test(set[1] ?? '')) return true
  }
  return false
}

const firstWord = (statement: string): string => /^\s*(\w{1,16})\b/.exec(statement)?.[1].toLowerCase() ?? ''

/**
 * The rule itself, exported so a test can state it without a database.
 * Inside a transaction what the transaction undoes is allowed; a change for the session never is.
 *
 * What stands between two `$tag$` is read as SQL of its own, unless it is a value of a statement
 * that reads or writes rows. It is code, and code always runs inside a transaction: its caller's,
 * or the one of the statement that calls it.
 */
export function assertNoSessionState(text: string, inTransaction: boolean): void {
  if (!WORTH_READING.test(text)) return
  let level = [text]
  for (let depth = 0; level.length; depth++) {
    if (depth > DEEPEST) throw new SessionStateError(text, TOO_DEEP)
    const inside: string[] = []
    for (const statement of level.flatMap((part) => readSql(part, 'search_path'))) {
      if (movesSearchPath(statement.text, inTransaction || depth > 0)) throw new SessionStateError(text)
      if (OF_ROWS.has(firstWord(statement.text))) continue
      for (const body of statement.bodies) if (WORTH_READING.test(body)) inside.push(body)
    }
    level = inside
  }
}

/**
 * Refuses a statement that opens or ends a transaction by hand. On its own, the connection would go
 * back to the pool in the middle of one. Inside `transaction()`, the rest would run outside it: on a
 * tenant without the `set local` that entered its schema, so on the tables of the control plane.
 */
export function assertNoTransactionControl(text: string): void {
  if (MAY_CONTROL.test(text) && readSql(text).some(transactionControl)) throw new SessionStateError(text, NOT_BY_HAND)
}

const PATCHED = Symbol.for('volcanic.pg.guarded')
const DEPTH = Symbol.for('volcanic.pg.txDepth')

/**
 * A `pg` client statement inside its span, in every shape the driver accepts. The pool's own
 * `query` checks a client out and lands here with a callback, so it is not traced twice.
 * A Submittable (a cursor, a stream) reports through its own events and goes untraced.
 */
function tracedClientQuery(client: any, original: any, text: string, config: any, values: any, cb: any) {
  if (typeof config?.submit === 'function') return original(config, values, cb)
  const span = startQuerySpan(text, client)
  if (!span) return original(config, values, cb)
  if (typeof values === 'function') return original(config, endingCallback(span, values))
  if (typeof cb === 'function') return original(config, values, endingCallback(span, cb))
  return settleInSpan(span, () => original(config, values))
}

/** A PGlite statement inside its span. */
function tracedPglite(text: string, run: () => any) {
  const span = startQuerySpan(text)
  return span ? settleInSpan(span, run) : run()
}

/**
 * Wraps a checked-out client so it knows whether it is inside a transaction.
 *
 * The depth is reset at every checkout rather than tracked across them: a connection coming
 * out of the pool has no transaction in progress, and assuming otherwise would be the same
 * mistake as assuming it has no `search_path`.
 */
function guardClient(client: any): any {
  if (!client[PATCHED]) {
    const original = client.query.bind(client)
    client[PATCHED] = true
    watchForLoss(client)
    client.query = function (config: any, values?: any, cb?: any) {
      const text = queryTextOf(config)
      assertNoSessionState(text, (client[DEPTH] || 0) > 0)
      if (BEGIN.test(text)) client[DEPTH] = (client[DEPTH] || 0) + 1
      else if (END.test(text)) client[DEPTH] = Math.max(0, (client[DEPTH] || 0) - 1)
      return sendNamingLoss((v, c) => tracedClientQuery(client, original, text, config, v, c), values, cb)
    }
  }
  client[DEPTH] = 0
  return client
}

/**
 * Patches a pool in place: statements issued on the pool itself are outside any transaction
 * by construction, statements issued on a checked-out client are judged by that client.
 *
 * In place, and not behind a Proxy, for one reason: drizzle decides whether to open a
 * transaction with `client instanceof Pool`, and the driver reaches for fields the pool owns.
 * Shadowing two methods keeps the object exactly what it was.
 */
export function guardPool<T extends { query: any; connect: any }>(pool: T): T {
  const anyPool = pool as any
  if (anyPool[PATCHED]) return pool
  anyPool[PATCHED] = true

  const originalQuery = pool.query.bind(pool)
  const originalConnect = pool.connect.bind(pool)

  anyPool.query = function (config: any, values?: any, cb?: any) {
    assertNoSessionState(queryTextOf(config), false)
    // Here as well as on the client: a cut reaches the pool as an `error` of the client too.
    return sendNamingLoss((v, c) => originalQuery(config, v, c), values, cb)
  }

  anyPool.connect = function (cb?: any) {
    // Callback form: the pool's own `query` uses it, and so might a consumer. Bound to the
    // caller's context: a client handed out from the waiting queue arrives in the context of
    // whoever released it, and its query span would take that other request as its parent.
    if (typeof cb === 'function') {
      const done = context.bind(context.active(), cb)
      return originalConnect((err: any, client: any, release: any) =>
        done(err && new DatabaseUnavailableError(err), client && guardClient(client), release)
      )
    }
    return Promise.resolve(originalConnect()).then(guardClient, (err: unknown) => {
      throw new DatabaseUnavailableError(err)
    })
  }

  return pool
}

/** The object PGlite hands to a `transaction()` callback: every statement on it is inside one. */
function guardPgliteTransaction(tx: any): any {
  const originalQuery = tx.query.bind(tx)
  const originalExec = tx.exec.bind(tx)
  tx.query = (text: any, params?: any, options?: any) => {
    const sql = queryTextOf(text)
    assertNoSessionState(sql, true)
    return tracedPglite(sql, () => originalQuery(text, params, options))
  }
  tx.exec = (text: any, options?: any) => {
    const sql = queryTextOf(text)
    assertNoSessionState(sql, true)
    return tracedPglite(sql, () => originalExec(text, options))
  }
  return tx
}

/**
 * The same rule on PGlite, which has no pool: one session, inside the process.
 *
 * A statement on the instance is outside any transaction, like `pool.query`; a statement on
 * the object handed to a `transaction()` callback is inside one, like a checked-out client
 * after BEGIN. PGlite opens and closes its transactions through private methods, so there is
 * no depth to track. Covered: `query` and `exec`, which is everything Drizzle and
 * `handle.execute` reach. In place, and not behind a Proxy: the Drizzle database arrives
 * already built around this instance, and its session keeps the reference it was given.
 */
export function guardPglite<T extends { query: any; exec: any; transaction: any }>(client: T): T {
  const anyClient = client as any
  if (anyClient[PATCHED]) return client
  anyClient[PATCHED] = true

  const originalQuery = client.query.bind(client)
  const originalExec = client.exec.bind(client)
  const originalTransaction = client.transaction.bind(client)

  anyClient.query = (text: any, params?: any, options?: any) => {
    const sql = queryTextOf(text)
    assertNoSessionState(sql, false)
    return tracedPglite(sql, () => originalQuery(text, params, options))
  }
  anyClient.exec = (text: any, options?: any) => {
    const sql = queryTextOf(text)
    assertNoSessionState(sql, false)
    return tracedPglite(sql, () => originalExec(text, options))
  }
  anyClient.transaction = (callback: (tx: any) => Promise<unknown>) =>
    originalTransaction((tx: any) => callback(guardPgliteTransaction(tx)))

  return client
}
