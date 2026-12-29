import { and, eq, ne, or, sql, type SQL, type Table } from 'drizzle-orm'
import type { SessionScope } from '../../../types/global.js'
import { column, table, type RuntimeHandle } from './runtime.js'

//
// The flows of one subject: how one is retired, and how the ceilings count them.
//
// A live proven flow names its subject in `subjectId`; an unproven or a retired one in
// `candidateSubjectId`. The ceilings on sends and on wrong codes read both, and so does whatever
// changes who the subject is (a new identifier) or what is counted against it (a factor reset).
//

/** The `secret_hash` of a retired flow. No SHA-256 is empty, so no credential finds it again. */
export const RETIRED = ''

/** What an UPDATE writes on a flow to retire it. */
export const retirement = (flows: Table, now: Date) => ({
  secretHash: RETIRED,
  stateHash: null,
  challengeHash: null,
  external: null,
  subjectId: null,
  // The subject stays countable after it leaves its slot.
  candidateSubjectId: sql`coalesce(${column(flows, 'candidateSubjectId')}, ${column(flows, 'subjectId')})`,
  expiresAt: now,
  version: sql`${column(flows, 'version')} + 1`
})

export const flowsOfSubject = (flows: Table, subjectId: string, scope: SessionScope): SQL =>
  and(
    or(eq(column(flows, 'subjectId'), subjectId as never), eq(column(flows, 'candidateSubjectId'), subjectId as never)),
    eq(column(flows, 'scope'), scope as never)
  ) as SQL

/**
 * Takes the wrong codes of a subject out of every window: they were guesses at a factor that is
 * gone. The attempts of a live flow stay spent, so its own ceiling holds.
 */
export async function forgetAttempts(handle: RuntimeHandle, subjectId: string, scope: SessionScope): Promise<void> {
  const flows = table(handle, 'authFlow')
  await handle.db.update(flows).set({ lastAttemptAt: null }).where(flowsOfSubject(flows, subjectId, scope))
}

/**
 * Retires every flow of a subject, whatever each has proven: a login half way through rests on a
 * password, or on an account in good standing, that has just stopped being so. A step-up nobody has
 * identified yet names its subject only in `expectedSubjectId`. Their sends and wrong codes go on
 * counting.
 */
export async function retireFlowsOf(handle: RuntimeHandle, subjectId: string, scope: SessionScope): Promise<void> {
  const flows = table(handle, 'authFlow')
  const named = or(
    ...(['subjectId', 'candidateSubjectId', 'expectedSubjectId'] as const).map((name) => eq(column(flows, name), subjectId as never))
  )
  await handle.db
    .update(flows)
    .set(retirement(flows, new Date()))
    .where(and(named, eq(column(flows, 'scope'), scope as never), ne(column(flows, 'secretHash'), RETIRED as never)))
}

/**
 * Follows a subject to its new identifier: no login in progress goes on under it, and what was
 * counted against the old one is counted against the new one. Without the second a renewal, which a
 * password reset by mail brings about, would give back every guess and every send.
 */
export async function renameFlowSubject(handle: RuntimeHandle, from: string, to: string, scope: SessionScope): Promise<void> {
  await retireFlowsOf(handle, from, scope)
  const flows = table(handle, 'authFlow')
  // A retired flow has no other column that counts.
  await handle.db
    .update(flows)
    .set({ candidateSubjectId: to })
    .where(and(eq(column(flows, 'candidateSubjectId'), from as never), eq(column(flows, 'scope'), scope as never)))
}
