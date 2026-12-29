import type { AuthFlow, AuthFlowManagement, DataHandle } from '../../../types/global.js'

//
// The contract of `AuthFlow.version`, walked write by write on a store: the real one and the one of
// the engine's tests answer the same table. A method the table does not name is an error, so a new
// write has to say which side it is on.
//

/** How far each method moves the row it is about. */
export const VERSION_MOVES: Record<Exclude<keyof AuthFlowManagement, 'isImplemented'>, 0 | 1 | 'reads' | 'opens' | 'removes'> = {
  openFlow: 'opens',
  findBySecret: 'reads',
  purgeExpired: 'removes',
  advance: 1,
  bindExternal: 1,
  spendState: 1,
  recordExternalResult: 1,
  recordExternalFailure: 1,
  completeFlow: 1,
  cancelFlow: 1,
  recordChallenge: 0,
  consumeChallenge: 0,
  recordAttempt: 0
}

/** Runs every write of `store` on a flow of its own, and answers how far each moved `version`. */
export async function versionMovesOf(store: AuthFlowManagement, ctx: DataHandle, versionOf: (flowId: string) => Promise<number>) {
  const secret = 'the-secret-of-the-walk'
  const soon = () => new Date(Date.now() + 60_000)
  const limits = { perFlow: 3, perSubject: [{ max: 5, windowSeconds: 900 }] }
  const external = { provider: 'p' }
  const send = (flow: AuthFlow) => store.recordChallenge(ctx, flow.flowId, { secret, method: 'email-otp', code: '123456', expiresAt: soon(), limits })
  const writes: Record<string, { before?: (flow: AuthFlow) => Promise<unknown>; write: (flow: AuthFlow, version: number) => Promise<unknown> }> = {
    advance: { write: (flow, version) => store.advance(ctx, flow.flowId, version, { stageIndex: 1 }) },
    bindExternal: { write: (flow) => store.bindExternal(ctx, flow.flowId, { external }) },
    spendState: {
      before: (flow) => store.bindExternal(ctx, flow.flowId, { state: `state-of-${flow.flowId}`, external }),
      write: (flow) => store.spendState(ctx, `state-of-${flow.flowId}`, 'tenant')
    },
    recordExternalResult: { write: (flow, version) => store.recordExternalResult(ctx, flow.flowId, version, { provider: 'p', issuer: 'i', subject: 's' }, external) },
    recordExternalFailure: { write: (flow, version) => store.recordExternalFailure(ctx, flow.flowId, version, { method: 'oidc', code: 'IDP_DENIED' }) },
    completeFlow: { write: (flow) => store.completeFlow(ctx, flow.flowId) },
    cancelFlow: { write: (flow) => store.cancelFlow(ctx, flow.flowId) },
    recordChallenge: { write: send },
    consumeChallenge: { before: send, write: (flow) => store.consumeChallenge(ctx, flow.flowId, { secret, code: '000000', maxAttempts: 5 }) },
    recordAttempt: { write: (flow) => store.recordAttempt(ctx, flow.flowId, { secret, maxAttempts: 5 }) }
  }

  const moves: Record<string, unknown> = {}
  for (const name of Object.keys(store).filter((key) => key !== 'isImplemented')) {
    const known = VERSION_MOVES[name as keyof typeof VERSION_MOVES]
    const walk = writes[name]
    if (!walk) {
      moves[name] = typeof known === 'string' ? known : 'a write the walk does not know'
      continue
    }
    const flow = await store.openFlow(ctx, { flowId: `walk-${name}`, scope: 'tenant', secret, expiresAt: soon() })
    await walk.before?.(flow)
    const from = await versionOf(flow.flowId)
    const done = await walk.write(flow, from)
    if (!done) throw new Error(`${name} wrote nothing: the walk proves nothing about it`)
    moves[name] = (await versionOf(flow.flowId)) - from
  }
  return moves
}
