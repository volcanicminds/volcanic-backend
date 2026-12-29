import { and, asc, eq, gt, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import crypto from 'crypto'
import type { Table } from 'drizzle-orm'
import type {
  AuthFlow,
  AuthFlowExternal,
  AuthFlowPurpose,
  AuthFlowLookup,
  AuthFlowManagement,
  ChallengeRecord,
  DataHandle,
  ExternalAuthFailure,
  ExternalAuthResult,
  SessionScope,
  SubjectWindow
} from '../../../types/global.js'
import { executeOwn } from '../adapters/postgres/lend.js'
import { encrypt, decrypt } from '../crypto.js'
import { flowsOfSubject, RETIRED, retirement } from './flowAttempts.js'
import { runtime, table, column, type UntypedDb, type RuntimeHandle, type TransactionalHandle } from './runtime.js'
import { hashSecret } from './session.js'
import { isUniqueViolation } from './user.js'

//
// The flow store.
//
// Every change that a racing request could also make is one conditional statement, never a read
// followed by a write: consuming a code, counting a wrong one, spending a send. `version` moves
// with everything that changes what the flow has proven or what it holds from outside (the
// contract of `AuthFlow.version` lists the writes), so a step that checked one answer of a provider
// cannot close on another. The codes and their counts leave it still, or a send would make the
// engine's next `advance` lose a race nobody ran.
//
// A flow is retired (completed, cancelled, evicted) by clearing every secret and its subject slot,
// not by deleting the row: its sends and its wrong codes must keep counting against the subject until
// they leave the window, or restarting a flow would reset the ceiling it exists to enforce.
// `purgeExpired` removes the row once that window is over.
//
const NAME = 'authFlowManager'

/** The longest per-subject window (24 h): a retired flow's row is kept at least this long. */
const DEFAULT_SEND_WINDOW_SECONDS = 86_400

interface FlowRow {
  id: string
  flowId: string
  scope: SessionScope
  subjectId: string | null
  candidateSubjectId: string | null
  secretHash: string
  flowName: string | null
  stageIndex: number
  satisfied: string[] | null
  challengeMethod: string | null
  challengeHash: string | null
  challengeExpiresAt: Date | string | null
  challengeAttempts: number
  challengeSends: number
  lastSentAt: Date | string | null
  // The last code tested against the subject's ceiling; null on a flow that proved nobody yet.
  lastAttemptAt: Date | string | null
  stateHash: string | null
  external: string | null
  // A failed return is kept in the same column, as `{ failure }`: one write, one spent `state`.
  externalResult: ExternalAuthResult | { failure: ExternalAuthFailure } | null
  purpose: AuthFlowPurpose
  sessionSid: string | null
  expectedSubjectId: string | null
  version: number
  ip: string | null
  userAgent: string | null
  createdAt: Date | string
  expiresAt: Date | string
}

/** HMAC-SHA256 keyed by the flow secret: the table alone cannot test a guess. */
export function challengeMac(secret: string, code: string): string {
  return crypto.createHmac('sha256', String(secret)).update(String(code)).digest('hex')
}

const sameHash = (a: string, b: string): boolean =>
  a.length === b.length && a.length > 0 && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))

const asDate = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

async function toFlow(row: FlowRow): Promise<AuthFlow> {
  return {
    id: row.id,
    flowId: row.flowId,
    scope: row.scope,
    subjectId: row.subjectId ?? null,
    candidateSubjectId: row.candidateSubjectId ?? null,
    flowName: row.flowName ?? null,
    stageIndex: row.stageIndex,
    satisfied: row.satisfied ?? [],
    challengeMethod: row.challengeMethod ?? null,
    challengeExpiresAt: row.challengeExpiresAt ?? null,
    challengeAttempts: row.challengeAttempts,
    challengeSends: row.challengeSends,
    lastSentAt: row.lastSentAt ?? null,
    external: row.external ? (JSON.parse(await decrypt(row.external)) as AuthFlowExternal) : null,
    externalResult: row.externalResult && !('failure' in row.externalResult) ? row.externalResult : null,
    externalFailure: row.externalResult && 'failure' in row.externalResult ? row.externalResult.failure : null,
    purpose: row.purpose,
    sessionSid: row.sessionSid ?? null,
    expectedSubjectId: row.expectedSubjectId ?? null,
    version: row.version,
    ip: row.ip ?? null,
    userAgent: row.userAgent ?? null,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt
  }
}

/** What is stored in place of a code that is not sent: longer than any code, so no guess is it. */
const nobodysCode = () => crypto.randomBytes(32).toString('base64url')

export function createAuthFlowManager(options: { sendWindowSeconds?: number } = {}): AuthFlowManagement {
  const sendWindowSeconds = options.sendWindowSeconds ?? DEFAULT_SEND_WINDOW_SECONDS

  const flowsOf = (ctx: unknown, what: string) => {
    const handle = runtime(ctx, `${NAME}.${what}`)
    return { handle, flows: table(handle, 'authFlow') }
  }
  const col = (flows: Table, name: keyof FlowRow) => column(flows, name)
  /** The next `version`, for a write that does not name the one it moves. */
  const moved = (flows: Table) => sql`${col(flows, 'version')} + 1`

  /** Retires every other proven flow of the subject: one live flow per proven subject. */
  const evict = async (handle: RuntimeHandle, flows: Table, subjectId: string, scope: string, keep: string) => {
    await handle.db
      .update(flows)
      .set(retirement(flows, new Date()))
      .where(
        and(
          eq(col(flows, 'subjectId'), subjectId as never),
          eq(col(flows, 'scope'), scope as never),
          ne(col(flows, 'flowId'), keep as never)
        )
      )
  }

  const byFlowId = async (handle: RuntimeHandle, flows: Table, flowId: string): Promise<FlowRow | null> => {
    const rows = await handle.db.select().from(flows).where(eq(col(flows, 'flowId'), String(flowId ?? '') as never)).limit(1)
    return (rows[0] as FlowRow) ?? null
  }

  /**
   * The rows whose sends count for `row` in one window: same subject, same scope, same budget.
   *
   * The budgets are two, and `flowName` tells them apart: a configured flow is chosen when a factor
   * has proven the subject, so a row without one holds codes that anybody can ask for by knowing
   * the address. Counted together, they would let a stranger use up the codes of a login whose
   * password was right.
   */
  const sameBudget = (flows: Table, subject: string, row: FlowRow) =>
    and(
      flowsOfSubject(flows, subject, row.scope),
      row.flowName === null ? isNull(col(flows, 'flowName')) : isNotNull(col(flows, 'flowName'))
    ) as SQL

  /** The sends of a subject across every flow, in one window. A statement, so it can sit in a WHERE. */
  const sendsSince = (handle: RuntimeHandle, flows: Table, subject: string, row: FlowRow, since: Date) =>
    handle.db
      .select({ total: sql`coalesce(sum(${col(flows, 'challengeSends')}), 0)` })
      .from(flows)
      .where(and(sameBudget(flows, subject, row), gt(col(flows, 'lastSentAt'), since as never)))

  /**
   * When the full windows among `windows` have room again, or null if none is full. A row counts
   * all its sends, or attempts, at the last one, which errs on the side of fewer, never more.
   */
  const fullUntil = async (
    db: UntypedDb,
    flows: Table,
    counted: { of: SQL; count: 'challengeSends' | 'challengeAttempts'; at: 'lastSentAt' | 'lastAttemptAt' },
    windows: ReadonlyArray<SubjectWindow>,
    now: Date
  ): Promise<Date | null> => {
    let latest: Date | null = null
    for (const window of windows) {
      const since = new Date(now.getTime() - window.windowSeconds * 1000)
      const rows = (await db
        .select({ count: col(flows, counted.count), at: col(flows, counted.at) })
        .from(flows)
        .where(and(counted.of, gt(col(flows, counted.at), since as never)))
        .orderBy(asc(col(flows, counted.at)))) as Array<{ count: number; at: Date | string }>
      let total = rows.reduce((sum, r) => sum + Number(r.count), 0)
      if (total < window.max) continue
      for (const row of rows) {
        total -= Number(row.count)
        if (total < window.max) {
          const free = new Date((asDate(row.at) ?? now).getTime() + window.windowSeconds * 1000)
          if (!latest || free > latest) latest = free
          break
        }
      }
    }
    return latest
  }

  const sendsFullUntil = (handle: RuntimeHandle, flows: Table, subject: string, row: FlowRow, windows: ReadonlyArray<SubjectWindow>, now: Date) =>
    fullUntil(handle.db, flows, { of: sameBudget(flows, subject, row), count: 'challengeSends', at: 'lastSentAt' }, windows, now)

  /**
   * Runs `work` alone among the changes to one subject's counts. Under READ COMMITTED two flows of
   * one subject would otherwise each see the other's change as not yet made, and both pass.
   */
  const alone = async <T>(handle: RuntimeHandle, scope: SessionScope, subject: string, work: (db: UntypedDb) => Promise<T>): Promise<T> =>
    await (handle as TransactionalHandle).transaction(async (tx) => {
      await executeOwn(tx, sql`select pg_advisory_xact_lock(hashtextextended(${`auth_flow:${scope}:${subject}`}, 0))`)
      return await work(tx)
    })

  /**
   * One verification under the ceiling of its proven subject, across every flow of it: `retryAt`
   * when the ceiling was met before and `work` did not run, `blockedUntil` when `work` met it.
   */
  const underCeiling = async <T>(
    handle: RuntimeHandle,
    flows: Table,
    flowId: string,
    windows: ReadonlyArray<SubjectWindow> | undefined,
    now: Date,
    work: (db: UntypedDb) => Promise<T>
  ): Promise<{ retryAt: Date } | { result: T; blockedUntil: Date | null }> => {
    const row = windows?.length ? await byFlowId(handle, flows, flowId) : null
    const subject = row?.subjectId
    if (!windows || !row || !subject) return { result: await work(handle.db), blockedUntil: null }
    const counted = { of: flowsOfSubject(flows, subject, row.scope), count: 'challengeAttempts', at: 'lastAttemptAt' } as const
    return await alone(handle, row.scope, subject, async (db) => {
      const retryAt = await fullUntil(db, flows, counted, windows, now)
      if (retryAt) return { retryAt }
      const result = await work(db)
      return { result, blockedUntil: await fullUntil(db, flows, counted, windows, now) }
    })
  }

  return {
    isImplemented: () => true,

    async openFlow(ctx: DataHandle, data) {
      const { handle, flows } = flowsOf(ctx, 'openFlow')
      const values = {
        flowId: String(data.flowId),
        scope: data.scope,
        secretHash: hashSecret(String(data.secret)),
        subjectId: data.subjectId ?? null,
        candidateSubjectId: data.candidateSubjectId ?? null,
        flowName: data.flowName ?? null,
        purpose: data.purpose ?? 'login',
        sessionSid: data.sessionSid ?? null,
        expectedSubjectId: data.expectedSubjectId ?? null,
        expiresAt: new Date(data.expiresAt as never),
        ip: data.ip ?? null,
        userAgent: data.userAgent ?? null
      }
      // Evict, then insert. Two proven flows of one subject opening together collide on the
      // partial unique index; the loser evicts the winner and takes the slot, which is the rule.
      for (let attempt = 1; ; attempt++) {
        if (values.subjectId) await evict(handle, flows, values.subjectId, values.scope, values.flowId)
        try {
          const rows = await handle.db.insert(flows).values(values).returning()
          return await toFlow(rows[0] as FlowRow)
        } catch (err) {
          if (!values.subjectId || !isUniqueViolation(err) || attempt >= 3) throw err
        }
      }
    },

    async findBySecret(ctx: DataHandle, flowId: string, secret: string): Promise<AuthFlowLookup> {
      const { handle, flows } = flowsOf(ctx, 'findBySecret')
      const row = await byFlowId(handle, flows, flowId)
      if (!row || !sameHash(row.secretHash, hashSecret(String(secret ?? '')))) return { outcome: 'unknown' }
      const flow = await toFlow(row)
      const expiresAt = asDate(row.expiresAt)
      return expiresAt && expiresAt > new Date() ? { outcome: 'current', flow } : { outcome: 'expired', flow }
    },

    /** Only a live flow: an expired one is answered as absent, like a retired one. */
    async spendState(ctx: DataHandle, state: string, scope: SessionScope) {
      const { handle, flows } = flowsOf(ctx, 'spendState')
      const rows = await handle.db
        .update(flows)
        .set({ stateHash: null, version: moved(flows) })
        .where(
          and(
            eq(col(flows, 'stateHash'), hashSecret(String(state ?? '')) as never),
            eq(col(flows, 'scope'), scope as never),
            gt(col(flows, 'expiresAt'), new Date() as never)
          )
        )
        .returning()
      return rows[0] ? await toFlow(rows[0] as FlowRow) : null
    },

    async advance(ctx: DataHandle, flowId: string, version: number, patch) {
      const { handle, flows } = flowsOf(ctx, 'advance')
      const set: Record<string, unknown> = { version: version + 1 }
      if (patch.subjectId !== undefined) set.subjectId = patch.subjectId
      if (patch.candidateSubjectId !== undefined) set.candidateSubjectId = patch.candidateSubjectId
      if (patch.flowName !== undefined) set.flowName = patch.flowName
      if (patch.stageIndex !== undefined) set.stageIndex = patch.stageIndex
      if (patch.satisfied !== undefined) set.satisfied = [...patch.satisfied]
      if (patch.refundAttempt) set.challengeAttempts = sql`greatest(${col(flows, 'challengeAttempts')} - 1, 0)`
      if (patch.external !== undefined) set.external = await encrypt(JSON.stringify(patch.external))

      const scope = patch.subjectId ? (await byFlowId(handle, flows, flowId))?.scope : undefined
      for (let attempt = 1; ; attempt++) {
        // Proving the subject takes its slot, so any other proven flow of it is evicted first.
        if (patch.subjectId && scope) await evict(handle, flows, patch.subjectId, scope, flowId)
        try {
          const rows = await handle.db
            .update(flows)
            .set(set)
            .where(
              and(
                eq(col(flows, 'flowId'), String(flowId) as never),
                eq(col(flows, 'version'), version as never),
                gt(col(flows, 'expiresAt'), new Date() as never)
              )
            )
            .returning()
          return rows[0] ? await toFlow(rows[0] as FlowRow) : null
        } catch (err) {
          if (!patch.subjectId || !isUniqueViolation(err) || attempt >= 3) throw err
        }
      }
    },

    /**
     * Spends one send under both ceilings in a single conditional UPDATE: the per-flow count in
     * the row, the per-subject sums as subqueries over every flow of the subject, under a
     * transaction-scoped advisory lock on it (`alone`).
     *
     * With `withhold` the per-subject ceiling is not in the condition but in the value: the send is
     * written and counted on the flow either way, and past the ceiling the code written is one
     * nobody has. The statements are the ones an address that is nobody goes through. Such a send
     * keeps the row's last one, so it does not hold the ceiling up any longer.
     *
     * The wrong-code counter is not reset by a new send: five wrong codes per flow, not per code.
     */
    async recordChallenge(ctx: DataHandle, flowId: string, data): Promise<ChallengeRecord> {
      const { handle, flows } = flowsOf(ctx, 'recordChallenge')
      const secretHash = hashSecret(String(data.secret))
      const perFlow = data.limits.perFlow
      const windows = data.limits.perSubject

      for (let attempt = 1; ; attempt++) {
        const now = new Date()
        const row = await byFlowId(handle, flows, flowId)
        // A flow that is gone, expired or not this credential's can send nothing more, ever.
        if (!row || !sameHash(row.secretHash, secretHash) || !((asDate(row.expiresAt) ?? now) > now)) {
          return { outcome: 'limit', scope: 'flow', retryAt: null }
        }
        // An address that is nobody goes through the same lock and the same sums, under a name no
        // account has: skipping them would answer sooner, and say the address is not registered.
        const subject = row.subjectId ?? row.candidateSubjectId ?? `nobody:${row.flowId}`

        const conditions: SQL[] = [
          eq(col(flows, 'flowId'), row.flowId as never),
          eq(col(flows, 'secretHash'), secretHash as never),
          gt(col(flows, 'expiresAt'), now as never),
          lt(col(flows, 'challengeSends'), perFlow as never)
        ]
        const room = windows.map((window) => {
          const since = new Date(now.getTime() - window.windowSeconds * 1000)
          return sql`${sendsSince(handle, flows, subject, row, since)} < ${window.max}`
        })
        const open = data.withhold && room.length > 0 ? and(...room) : undefined
        if (!open) conditions.push(...room)
        const codeHash = challengeMac(data.secret, data.code)
        const send = (db: UntypedDb) =>
          db
            .update(flows)
            .set({
              challengeMethod: String(data.method),
              challengeHash: open ? sql`case when ${open} then ${codeHash} else ${challengeMac(data.secret, nobodysCode())} end` : codeHash,
              challengeExpiresAt: new Date(data.expiresAt as never),
              challengeSends: sql`${col(flows, 'challengeSends')} + 1`,
              lastSentAt: open ? sql`case when ${open} then ${now.toISOString()}::timestamptz else ${col(flows, 'lastSentAt')} end` : now
            })
            .where(and(...conditions))
            .returning()

        const rows: FlowRow[] = await alone(handle, row.scope, subject, send)

        if (rows[0]) {
          const sends = Number(rows[0].challengeSends)
          const told = open ? { withheld: rows[0].challengeHash !== codeHash } : {}
          if (sends >= perFlow) return { outcome: 'sent', sends, resendAt: null, ...told }
          const blocked = await sendsFullUntil(handle, flows, subject, row, windows, now)
          return { outcome: 'sent', sends, resendAt: blocked ?? now, ...told }
        }

        if (row.challengeSends >= perFlow) return { outcome: 'limit', scope: 'flow', retryAt: null }
        const retryAt = await sendsFullUntil(handle, flows, subject, row, windows, now)
        if (retryAt) return { outcome: 'limit', scope: 'subject', retryAt }
        // Nothing explains the refusal any more (a send elsewhere just left the window): try once more.
        if (attempt >= 2) return { outcome: 'limit', scope: 'subject', retryAt: now }
      }
    },

    /**
     * One conditional UPDATE that matches only the right code, then one that counts a wrong one.
     * Two concurrent submissions of the right code: the first clears the hash, the second matches
     * nothing and reads as a code that is no longer there.
     */
    async consumeChallenge(ctx: DataHandle, flowId: string, data) {
      const { handle, flows } = flowsOf(ctx, 'consumeChallenge')
      const now = new Date()
      const secretHash = hashSecret(String(data.secret))
      const mac = challengeMac(data.secret, data.code)
      const live = [
        eq(col(flows, 'flowId'), String(flowId ?? '') as never),
        eq(col(flows, 'secretHash'), secretHash as never),
        gt(col(flows, 'expiresAt'), now as never),
        isNotNull(col(flows, 'challengeHash')),
        gt(col(flows, 'challengeExpiresAt'), now as never),
        lt(col(flows, 'challengeAttempts'), data.maxAttempts as never)
      ]

      const tested = await underCeiling(handle, flows, flowId, data.perSubject, now, async (db) => {
        const ok = await db
          .update(flows)
          .set({ challengeHash: null, challengeExpiresAt: null })
          .where(and(...live, eq(col(flows, 'challengeHash'), mac as never)))
          .returning()
        if (ok.length > 0) return { ok: true }
        const wrong = await db
          .update(flows)
          .set({ challengeAttempts: sql`${col(flows, 'challengeAttempts')} + 1`, ...(data.perSubject ? { lastAttemptAt: now } : {}) })
          .where(and(...live, ne(col(flows, 'challengeHash'), mac as never)))
          .returning()
        return { ok: false, attempts: wrong[0] ? Number((wrong[0] as FlowRow).challengeAttempts) : null }
      })
      if ('retryAt' in tested) return { outcome: 'exhausted', retryAt: tested.retryAt, reached: false }
      if (tested.result.ok) return { outcome: 'ok' }
      if (typeof tested.result.attempts === 'number') {
        if (tested.blockedUntil) return { outcome: 'exhausted', retryAt: tested.blockedUntil, reached: true }
        const remaining = data.maxAttempts - tested.result.attempts
        return remaining > 0 ? { outcome: 'invalid', remaining } : { outcome: 'exhausted' }
      }

      const row = await byFlowId(handle, flows, flowId)
      if (row && sameHash(row.secretHash, secretHash) && row.challengeAttempts >= data.maxAttempts) {
        return { outcome: 'exhausted' }
      }
      return { outcome: 'expired' }
    },

    /**
     * Reserved before the code is tested: a verification is an attempt until it proves right, and
     * only the `advance` that closes the step gives it back.
     */
    async recordAttempt(ctx: DataHandle, flowId: string, data) {
      const { handle, flows } = flowsOf(ctx, 'recordAttempt')
      const now = new Date()
      const reserved = await underCeiling(
        handle,
        flows,
        flowId,
        data.perSubject,
        now,
        async (db) =>
          (await db
            .update(flows)
            .set({ challengeAttempts: sql`${col(flows, 'challengeAttempts')} + 1`, ...(data.perSubject ? { lastAttemptAt: now } : {}) })
            .where(
              and(
                eq(col(flows, 'flowId'), String(flowId ?? '') as never),
                eq(col(flows, 'secretHash'), hashSecret(String(data.secret)) as never),
                gt(col(flows, 'expiresAt'), now as never),
                lt(col(flows, 'challengeAttempts'), data.maxAttempts as never)
              )
            )
            .returning()) as FlowRow[]
      )
      if ('retryAt' in reserved) return { outcome: 'exhausted', retryAt: reserved.retryAt }
      const [row] = reserved.result
      if (!row) return { outcome: 'exhausted' }
      return {
        outcome: 'counted',
        remaining: data.maxAttempts - Number(row.challengeAttempts),
        ...(reserved.blockedUntil ? { blockedUntil: reserved.blockedUntil } : {})
      }
    },

    async bindExternal(ctx: DataHandle, flowId: string, data) {
      const { handle, flows } = flowsOf(ctx, 'bindExternal')
      const set: Record<string, unknown> = { external: await encrypt(JSON.stringify(data.external ?? {})), version: moved(flows) }
      if (data.state !== undefined) {
        set.stateHash = data.state === null ? null : hashSecret(String(data.state))
        // Another round trip: a result kept from the one before would refuse the return of this one.
        set.externalResult = null
      }
      const rows = await handle.db
        .update(flows)
        .set(set)
        .where(and(eq(col(flows, 'flowId'), String(flowId) as never), gt(col(flows, 'expiresAt'), new Date() as never)))
        .returning()
      return rows[0] ? await toFlow(rows[0] as FlowRow) : null
    },

    async recordExternalResult(ctx: DataHandle, flowId: string, version: number, result: ExternalAuthResult, external: AuthFlowExternal) {
      return await recordReturn(ctx, 'recordExternalResult', flowId, version, result, external)
    },

    async recordExternalFailure(ctx: DataHandle, flowId: string, version: number, failure: ExternalAuthFailure) {
      return await recordReturn(ctx, 'recordExternalFailure', flowId, version, { failure: { method: failure.method, code: failure.code } })
    },

    /**
     * Retired first: only the request that spends the flow forgives. The attempts are moved to the
     * edge of the window rather than erased, so they leave that one and stay in any longer one.
     */
    async completeFlow(ctx: DataHandle, flowId: string, options = {}) {
      const retired = await retire(ctx, 'completeFlow', flowId)
      const subject = retired?.candidateSubjectId
      if (retired && subject && options.forgiveSeconds) {
        const { handle, flows } = flowsOf(ctx, 'completeFlow')
        const edge = new Date(Date.now() - options.forgiveSeconds * 1000)
        await handle.db
          .update(flows)
          .set({ lastAttemptAt: edge })
          .where(and(flowsOfSubject(flows, subject, retired.scope), gt(col(flows, 'lastAttemptAt'), edge as never)))
      }
      return retired !== null
    },

    async cancelFlow(ctx: DataHandle, flowId: string) {
      return (await retire(ctx, 'cancelFlow', flowId)) !== null
    },

    /** Expired rows whose sends and attempts have left the longest per-subject window. One statement. */
    async purgeExpired(ctx: DataHandle, before?: Date | string) {
      const { handle, flows } = flowsOf(ctx, 'purgeExpired')
      const cutoff = before ? new Date(before as never) : new Date()
      const counted = new Date(cutoff.getTime() - sendWindowSeconds * 1000)
      const rows = await handle.db
        .delete(flows)
        .where(
          and(
            lte(col(flows, 'expiresAt'), cutoff as never),
            or(isNull(col(flows, 'lastSentAt')), lte(col(flows, 'lastSentAt'), counted as never)),
            or(isNull(col(flows, 'lastAttemptAt')), eq(col(flows, 'challengeAttempts'), 0 as never), lte(col(flows, 'lastAttemptAt'), counted as never))
          )
        )
        .returning({ id: col(flows, 'id') })
      return rows.length
    }
  }

  /** The row as retired, or null when it already was, or never existed. */
  async function retire(ctx: unknown, what: string, flowId: string): Promise<FlowRow | null> {
    const { handle, flows } = flowsOf(ctx, what)
    const rows = await handle.db
      .update(flows)
      .set(retirement(flows, new Date()))
      .where(and(eq(col(flows, 'flowId'), String(flowId) as never), ne(col(flows, 'secretHash'), RETIRED as never)))
      .returning()
    return (rows[0] as FlowRow) ?? null
  }

  /**
   * What a return brought, over the row its `spendState` left and no other: a round trip begun while
   * the provider was answering has moved it, and what comes back late from the one before is dropped.
   */
  async function recordReturn(
    ctx: unknown,
    what: string,
    flowId: string,
    version: number,
    value: FlowRow['externalResult'],
    external?: AuthFlowExternal
  ): Promise<boolean> {
    const { handle, flows } = flowsOf(ctx, what)
    const rows = await handle.db
      .update(flows)
      .set({ externalResult: value, version: version + 1, ...(external ? { external: await encrypt(JSON.stringify(external)) } : {}) })
      .where(
        and(
          eq(col(flows, 'flowId'), String(flowId) as never),
          eq(col(flows, 'version'), version as never),
          gt(col(flows, 'expiresAt'), new Date() as never),
          isNull(col(flows, 'externalResult'))
        )
      )
      .returning()
    return rows.length > 0
  }
}
