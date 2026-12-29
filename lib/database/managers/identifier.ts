import { and, eq } from 'drizzle-orm'
import type { SessionScope } from '../../../types/global.js'
import { renameFlowSubject } from './flowAttempts.js'
import { column, inTransaction, table } from './runtime.js'

//
// The renewal of an account's public identifier, one for both planes.
//
// The identifier is the `sub` of every access token and the subject of every session, link and flow:
// a new one stops the tokens already signed, and the logins and step-ups in progress. What has to
// follow the account moves here, in the same transaction: its links to a provider, and the sends and
// the wrong codes its ceilings count. The sessions are left to the caller, which knows whether one of
// them goes on.
//

const PLANES = {
  tenant: { name: 'user', mailed: { resetPasswordToken: null, resetPasswordTokenAt: null } },
  control: { name: 'systemUser', mailed: {} }
} as const

/**
 * The new identifier. Null when no account has this `id`, or with `from` when it holds another
 * identifier than that one: somebody renewed it first, and what was proven under `from` is over.
 *
 * A reset code already mailed ends here, so it ends with everything that signs an account out. The
 * token that confirms an address stays: it opens nothing.
 */
export async function renewIdentifier(
  ctx: unknown,
  what: string,
  scope: SessionScope,
  id: string,
  { from }: { from?: string | null } = {}
): Promise<string | null> {
  const { name, mailed } = PLANES[scope]
  return await inTransaction(ctx, what, async (handle) => {
    const account = table(handle, name)
    const mine = eq(column(account, 'id'), id as never)
    // Locked, so two renewals follow each other and nothing is left on the first one's identifier.
    const [held] = await handle.db.select({ externalId: column(account, 'externalId') }).from(account).where(mine).for('update')
    if (!held || (from !== undefined && held.externalId !== from)) return null

    const externalId: string = crypto.randomUUID()
    await handle.db.update(account).set({ externalId, ...mailed }).where(mine)
    // The links name the account by this identifier: left behind, its next login through the
    // provider would find nobody.
    const identity = table(handle, 'externalIdentity')
    await handle.db
      .update(identity)
      .set({ subjectId: externalId })
      .where(and(eq(column(identity, 'subjectId'), held.externalId as never), eq(column(identity, 'scope'), scope as never)))
    await renameFlowSubject(handle, held.externalId, externalId, scope)
    return externalId
  })
}
