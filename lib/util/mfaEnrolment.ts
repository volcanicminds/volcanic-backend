import type { DataHandle } from '../../types/global.js'

/** What turning a factor on asks of the manager of either plane. */
interface FactorStore<H extends DataHandle> {
  saveMfaSecret(ctx: H, userId: string, secret: string, options?: { from?: string | null }): Promise<boolean>
  enableMfa(ctx: H, userId: string): Promise<boolean>
  within?<T>(ctx: H, change: (tx: H) => Promise<T>): Promise<T>
}

/**
 * Turns on, for `account`, the factor whose first code was just right: the secret and the state in
 * one transaction where the manager has one to offer, so neither is ever there without the other.
 *
 * `account` is the one the code was checked for. False, and nothing written, when a factor is on
 * already or the identifier was renewed meanwhile: a password reset or a block ended the session
 * that was enrolling, and the factor of whoever held it must not stay behind on the account.
 */
export async function enableFactor<H extends DataHandle>(
  users: FactorStore<H>,
  ctx: H,
  account: { id: string; externalId?: string | null },
  secret: string
): Promise<boolean> {
  const write = async (on: H): Promise<boolean> => {
    if (!(await users.saveMfaSecret(on, account.id, secret, { from: account.externalId ?? null }))) return false
    await users.enableMfa(on, account.id)
    return true
  }
  return users.within ? await users.within(ctx, write) : await write(ctx)
}
