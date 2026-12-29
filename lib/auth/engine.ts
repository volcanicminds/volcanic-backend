import type {
  AccessLogEntry,
  AuthContext,
  AuthFlow,
  AuthFlowLimits,
  AuthInput,
  AuthManagers,
  OnUserCreated,
  AuthPlane,
  AuthPlaneFlows,
  AuthResult,
  AuthReturnInput,
  AuthSubject,
  Authenticator,
  AuthenticatorRegistry,
  DataHandle,
  FlowChallenges,
  FlowRoundTrip,
  StageDescriptor,
  StageOption,
  SubjectWindow,
  Tenant
} from '../../types/global.js'
import type { MfaPolicy } from '../config/constants.js'
import { clientKey } from '../util/clientKey.js'
import { allowsEnrolment, demandsEnrolment } from '../util/mfaPolicy.js'
import { uuidv7 } from '../util/uuid.js'
import {
  composeFlowCredential,
  isReturnCode,
  newFlowSecret,
  newFlowState,
  newReturnCode,
  parseFlowCredential,
  parseFlowState,
  type FlowCredential
} from '../util/flowCredential.js'
import { kindsOf } from './registry.js'
import { ENROLMENT_METHOD } from './validate.js'

//
// The flow engine, one module for both planes as the renewal is.
//
// Pure with respect to HTTP: it is handed a plane (a handle, a policy, the flows, how to load a
// subject and how to open a session) and answers an outcome the controller turns into a response.
// Every step reads the flow row, re-validates the subject, recomputes the stages from the
// configuration and the policy of now, and moves the row with an optimistic `advance`: two steps
// racing each other have one winner, and a subject blocked between two factors meets the refusal
// at the next one.
//

/** What a controller hands the engine: one plane of one request. */
export interface FlowPlane<R = unknown> {
  readonly plane: AuthPlane
  readonly handle: DataHandle
  readonly tenant: Tenant | null
  /** The routing segment of this request's container: the tenant id, or `ctl`. */
  readonly routing: string
  readonly policy: MfaPolicy
  readonly flows: AuthPlaneFlows
  readonly limits: AuthFlowLimits
  readonly registry: AuthenticatorRegistry
  readonly managers: AuthManagers
  /** The project's part in the creation of a user, for an account provisioned at login. */
  readonly onUserCreated?: OnUserCreated | null
  readonly ip: string | null
  readonly userAgent: string | null
  /** The subject by its `externalId`, or null when it may not log in: missing, invalid, unconfirmed, blocked, waiting. */
  loadSubject(externalId: string): Promise<{ record: R; subject: AuthSubject } | null>
  /**
   * Opens the session, once, and answers the body of the 200 and the subject it was issued to. Null
   * when the account got another identifier since `record` was read: what was proven is over.
   */
  issue(record: R, subject: AuthSubject, methods: string[]): Promise<{ body: Record<string, unknown>; subjectId: string } | null>
  /**
   * The end of a step-up: proves the live session `sid` again and answers the body of the 200,
   * or null when that session can no longer be confirmed (revoked, expired, not the subject's).
   */
  elevate(record: R, subject: AuthSubject, sid: string, methods: string[]): Promise<{ body: Record<string, unknown> } | null>
  /** Best effort: a failed write never fails a login. */
  record(entry: Omit<AccessLogEntry, 'scope'>): Promise<void>
  /** Who may create an account on this plane; absent on the control plane, which has no registration. */
  accountCreation?: AuthContext['accountCreation']
  /** The identity providers of this plane and tenant, by key. */
  provider?: AuthContext['provider']
  /** Whether an address has signed in from the browser of this request before. */
  knownDevice?: AuthContext['knownDevice']
  /** Aborted when the client of this request hangs up. */
  gone?: AuthContext['gone']
  /** What the flow of this request is for; a login when absent. Set by the engine, never by a controller. */
  readonly intent?: FlowIntent
}

/** A login opens a session; a step-up confirms the live session `sid` of `subjectId`. */
export type FlowIntent = { purpose: 'login' } | { purpose: 'step-up'; sid: string; subjectId: string }

/** The session a step-up confirms, as the authenticated request presented it. */
export interface StepUpSession {
  sid: string
  subjectId: string
}

export interface Refusal {
  status: number
  code: string
  message: string
}

/** Every refusal the engine answers with. An authenticator's own reason passes through as 401. */
export const REFUSALS = {
  AUTH_INVALID_CREDENTIALS: { status: 401, code: 'AUTH_INVALID_CREDENTIALS', message: 'Invalid credentials' },
  AUTH_INPUT_INVALID: { status: 400, code: 'AUTH_INPUT_INVALID', message: 'The identifier or the credential is malformed' },
  AUTH_TOO_MANY_ATTEMPTS: { status: 429, code: 'AUTH_TOO_MANY_ATTEMPTS', message: 'Too many logins are waiting on this address' },
  PASSWORD_TO_BE_CHANGED: { status: 403, code: 'PASSWORD_TO_BE_CHANGED', message: 'Password is expired' },
  FLOW_REQUIRED: { status: 401, code: 'FLOW_REQUIRED', message: 'No live authentication flow on this request' },
  FLOW_EXPIRED: { status: 401, code: 'FLOW_EXPIRED', message: 'The authentication flow has expired' },
  FLOW_METHOD_NOT_ALLOWED: { status: 403, code: 'FLOW_METHOD_NOT_ALLOWED', message: 'That method is not offered here' },
  FLOW_CODE_INVALID: { status: 401, code: 'FLOW_CODE_INVALID', message: 'The code is not valid' },
  FLOW_CODE_EXPIRED: { status: 401, code: 'FLOW_CODE_EXPIRED', message: 'The code has expired or was already used: ask for a new one' },
  FLOW_SEND_LIMIT: { status: 429, code: 'FLOW_SEND_LIMIT', message: 'No more codes can be sent for now' },
  FLOW_ATTEMPTS_EXHAUSTED: { status: 401, code: 'FLOW_ATTEMPTS_EXHAUSTED', message: 'Too many attempts: start again' },
  FLOW_ENROLMENT_REFUSED: { status: 403, code: 'FLOW_ENROLMENT_REFUSED', message: 'No second factor can be enrolled here' },
  AUTH_FLOW_NOT_AVAILABLE: { status: 503, code: 'AUTH_FLOW_NOT_AVAILABLE', message: 'This build keeps no authentication flows' },
  MFA_NOT_AVAILABLE: { status: 503, code: 'MFA_NOT_AVAILABLE', message: 'This build has no MFA manager' },
  TENANT_MISMATCH: { status: 403, code: 'TENANT_MISMATCH', message: 'The flow does not belong to this tenant' },
  IDP_UNKNOWN_PROVIDER: { status: 400, code: 'IDP_UNKNOWN_PROVIDER', message: 'No such identity provider here' },
  IDP_UNAVAILABLE: { status: 502, code: 'IDP_UNAVAILABLE', message: 'The identity provider cannot be reached' },
  IDP_RETURN_PENDING: { status: 409, code: 'IDP_RETURN_PENDING', message: 'The identity provider has not answered yet' },
  IDP_RETURN_INVALID: { status: 401, code: 'IDP_RETURN_INVALID', message: 'The answer of the identity provider is not valid' },
  IDP_DENIED: { status: 401, code: 'IDP_DENIED', message: 'The identity provider did not authenticate' },
  IDP_IDENTITY_NOT_LINKED: { status: 403, code: 'IDP_IDENTITY_NOT_LINKED', message: 'This identity is not linked to an account here' },
  STEP_UP_NOT_AVAILABLE: { status: 403, code: 'STEP_UP_NOT_AVAILABLE', message: 'This session cannot be confirmed: log in again' },
  ACCOUNT_PENDING_APPROVAL: { status: 403, code: 'ACCOUNT_PENDING_APPROVAL', message: 'The account awaits the approval of an administrator' }
} as const satisfies Record<string, Refusal>

type Known = keyof typeof REFUSALS

export type FlowOutcome =
  | { kind: 'complete'; body: Record<string, unknown> }
  | { kind: 'partial'; credential: FlowCredential; expiresAt: Date; stage: StageDescriptor }
  | { kind: 'refused'; refusal: Refusal; endsFlow: boolean; remaining?: number; retryAt?: Date | null }
  /** `returnCode` belongs to whoever made this very request, and to no other answer. */
  | { kind: 'returned'; ok: boolean; returnTo?: string; returnCode?: string }

const refuse = (code: string, endsFlow = false, remaining?: number, retryAt?: Date | string | null): FlowOutcome => ({
  kind: 'refused',
  refusal: REFUSALS[code as Known] ?? { status: 401, code, message: 'Authentication refused' },
  endsFlow,
  ...(remaining !== undefined ? { remaining } : {}),
  ...(retryAt ? { retryAt: asDate(retryAt) } : {})
})

/** Where a flow stands between two requests: who, which flow of the configuration, what is proven. */
interface Progress<R> {
  subject: AuthSubject
  record: R
  flowIndex: number
  satisfied: string[]
  identifiedBy: string
  flow: AuthFlow | null
  credential: FlowCredential | null
}

interface PlannedStage {
  anyOf: readonly string[]
  /** Added by the MFA floor for a subject with no factor: the stage is an enrolment. */
  enrolment: boolean
}

const unique = (ids: readonly string[]) => [...new Set(ids)]
const asDate = (value: Date | string) => (value instanceof Date ? value : new Date(value))

const LOGIN: FlowIntent = { purpose: 'login' }
const intentOf = <R>(p: FlowPlane<R>): FlowIntent => p.intent ?? LOGIN

/**
 * The plane with the intent of its flow. A step-up says so in the log of accesses: its failures
 * are not failed logins, and a dashboard counting those must not count a confirmation.
 */
function bind<R>(p: FlowPlane<R>, intent: FlowIntent): FlowPlane<R> {
  if (intent.purpose === 'login') return p
  return {
    ...p,
    intent,
    record: (entry) => p.record({ ...entry, event: entry.event === 'login.failed' ? 'step-up.failed' : entry.event, sid: entry.sid ?? intent.sid })
  }
}

/** The intent a flow row carries. Null for a step-up row missing what it confirms: such a row confirms nothing. */
function intentOfRow(flow: AuthFlow): FlowIntent | null {
  if (flow.purpose !== 'step-up') return LOGIN
  return flow.sessionSid && flow.expectedSubjectId ? { purpose: 'step-up', sid: flow.sessionSid, subjectId: flow.expectedSubjectId } : null
}

const storeOf = <R>(p: FlowPlane<R>) => p.managers.authFlowManager
const storeAvailable = <R>(p: FlowPlane<R>) => storeOf(p)?.isImplemented?.() === true

/**
 * The wrong second-factor codes a subject may present, across every flow: whoever holds the password
 * opens as many flows as they like, so the ceiling of one flow alone bounds no guessing.
 */
const SHORT_ATTEMPT_WINDOW_SECONDS = 15 * 60
export const SUBJECT_ATTEMPT_WINDOWS: ReadonlyArray<SubjectWindow> = [
  { max: 10, windowSeconds: SHORT_ATTEMPT_WINDOW_SECONDS },
  { max: 50, windowSeconds: 24 * 60 * 60 }
]

/** The one row of a subject that met its ceiling, the event to alert on: somebody holds its first factor. */
const recordBlocked = <R>(p: FlowPlane<R>, flow: AuthFlow, method: string | null) =>
  p.record({
    event: 'mfa.blocked',
    outcome: 'failure',
    code: 'FLOW_ATTEMPTS_EXHAUSTED',
    subjectId: flow.subjectId,
    methods: method ? [method] : [],
    flowId: flow.flowId
  })

/**
 * The code operations of one flow, bound to the secret of the credential that reached it. The
 * authenticator gets the operations and not the secret: the secret keys the HMAC of every code, and
 * a method written by a consumer has no reason to hold it.
 */
function challengesOf<R>(p: FlowPlane<R>, held: HeldFlow, secret: string): FlowChallenges {
  const store = storeOf(p)
  const { flow } = held
  return {
    record: (data) => store.recordChallenge(p.handle, flow.flowId, { secret, ...data }),
    consume: async (code) => {
      // Only a proven subject has a ceiling of its own: a code asked for by address alone would let
      // whoever knows the address spend it.
      const perSubject = flow.subjectId ? SUBJECT_ATTEMPT_WINDOWS : undefined
      const consumed = await store.consumeChallenge(p.handle, flow.flowId, { secret, code, maxAttempts: p.limits.otpMaxAttempts, perSubject })
      if (consumed.outcome === 'exhausted' && consumed.reached) await recordBlocked(p, flow, flow.challengeMethod)
      return consumed
    },
    nominate: async (subjectId) => {
      const moved = await store.advance(p.handle, flow.flowId, held.flow.version, { candidateSubjectId: subjectId })
      if (moved) held.flow = moved
      return moved !== null
    }
  }
}

/**
 * The row as the last write of a method left it. Naming a candidate and beginning a round trip both
 * move `version`, so whichever comes second starts from where the first one ended.
 */
interface HeldFlow {
  flow: AuthFlow
}

const context = <R>(p: FlowPlane<R>, subject: AuthSubject | null, flow: AuthFlow | null, secret?: string): AuthContext => {
  const held = flow && storeAvailable(p) ? { flow } : null
  return {
    plane: p.plane,
    handle: p.handle,
    tenant: p.tenant,
    subject,
    policy: p.policy,
    managers: p.managers,
    onUserCreated: p.onUserCreated ?? null,
    flow,
    limits: p.limits,
    challenges: held && secret ? challengesOf(p, held, secret) : null,
    accountCreation: p.accountCreation,
    provider: p.provider,
    client: clientKey(p.ip),
    knownDevice: p.knownDevice,
    gone: p.gone,
    roundTrip: held ? roundTripOf(p, held) : null,
    record: (entry) => p.record({ ...entry, flowId: flow?.flowId ?? null })
  }
}

/**
 * The round trip of a flow: the `state` carries the routing of this request's container, so
 * the return, which arrives with no credential and no header, finds its container; only the hash of
 * the secret part goes in the row, and the verifier and the nonce go in encrypted.
 */
function roundTripOf<R>(p: FlowPlane<R>, held: HeldFlow): FlowRoundTrip {
  return {
    begin: async (external) => {
      const state = newFlowState(p.routing)
      const moved = await storeOf(p).bindExternal(p.handle, held.flow.flowId, { state: state.raw, external })
      if (!moved) return null
      held.flow = moved
      return state.raw
    }
  }
}

/** An identifier of this plane that `identify` lists. */
function identifierOf<R>(p: FlowPlane<R>, method: unknown): Authenticator | null {
  if (typeof method !== 'string' || !p.flows.identify.includes(method)) return null
  const authenticator = p.registry.get(p.plane, method)
  return authenticator && kindsOf(authenticator).includes('identifier') ? authenticator : null
}

/** The first flow whose roles meet the subject's; `'*'` is last and meets everyone. */
const chooseFlow = (flows: AuthPlaneFlows, roles: readonly string[]) =>
  flows.flows.findIndex((flow) => flow.roles.includes('*') || flow.roles.some((role) => roles.includes(role)))

async function enrolledIn(authenticator: Authenticator | undefined, ctx: AuthContext, subject: AuthSubject): Promise<boolean> {
  if (!authenticator) return false
  return authenticator.isEnrolled ? Boolean(await authenticator.isEnrolled(ctx, subject)) : true
}

const met = (stage: PlannedStage, satisfied: readonly string[]) => stage.anyOf.some((id) => satisfied.includes(id))

/** Every method a plane's configuration names, as an identifier or in a stage. */
function namedMethods(flows: AuthPlaneFlows): Set<string> {
  return new Set([...flows.identify, ...flows.flows.flatMap((flow) => flow.stages.flatMap((stage) => stage.anyOf))])
}

/**
 * The stages this subject owes, recomputed at every step from the configuration and the policy of
 * now. An optional stage applies to a subject enrolled in one of its methods. The MFA floor is the
 * engine's and not the configuration's: under `MANDATORY` a flow that would close without a
 * second factor gets one, the subject's enrolled factors or, with none, an enrolment.
 */
async function planStages<R>(p: FlowPlane<R>, s: Progress<R>): Promise<PlannedStage[]> {
  const ctx = context(p, s.subject, s.flow)
  const stages: PlannedStage[] = []
  for (const stage of p.flows.flows[s.flowIndex]?.stages ?? []) {
    const planned = { anyOf: stage.anyOf, enrolment: false }
    if (!stage.optional || met(planned, s.satisfied)) {
      stages.push(planned)
      continue
    }
    for (const id of stage.anyOf) {
      if (await enrolledIn(p.registry.get(p.plane, id), ctx, s.subject)) {
        stages.push(planned)
        break
      }
    }
  }

  if (demandsEnrolment(p.policy)) {
    const secondFactor = s.satisfied.some((id) => id !== s.identifiedBy) || stages.some((stage) => !met(stage, s.satisfied))
    if (!secondFactor) {
      // The floor offers the factors this plane's configuration names, and TOTP, the one it can
      // enrol. Not every registered verifier: a built-in the deployment never listed may have no
      // port behind it (`email-otp` without a delivery), and the boot only checks what is listed.
      const named = namedMethods(p.flows)
      const factors: string[] = []
      for (const authenticator of p.registry.list(p.plane)) {
        if (authenticator.id === s.identifiedBy || !authenticator.isEnrolled || !kindsOf(authenticator).includes('verifier')) continue
        if (authenticator.id !== ENROLMENT_METHOD && !named.has(authenticator.id)) continue
        if (await authenticator.isEnrolled(ctx, s.subject)) factors.push(authenticator.id)
      }
      stages.push(factors.length ? { anyOf: factors, enrolment: false } : { anyOf: [ENROLMENT_METHOD], enrolment: true })
    }
  }
  return stages
}

/**
 * The methods a stage offers this subject. One it is not enrolled in is offered as an enrolment
 * only where the policy accepts new factors and the subject has none: the rule of the 409 the
 * enrolment routes answer, applied inside the flow.
 */
async function stageOptions<R>(p: FlowPlane<R>, s: Progress<R>, stage: PlannedStage): Promise<StageOption[]> {
  const ctx = context(p, s.subject, s.flow)
  const options: StageOption[] = []
  for (const id of stage.anyOf) {
    const authenticator = p.registry.get(p.plane, id)
    if (!authenticator || !kindsOf(authenticator).includes('verifier')) continue
    if (!stage.enrolment && (await enrolledIn(authenticator, ctx, s.subject))) {
      options.push({ id, kind: 'verifier' })
    } else if (authenticator.enrol && allowsEnrolment(p.policy) && s.subject.factors.length === 0) {
      options.push({ id, kind: 'verifier', enrol: true })
    }
  }
  return options
}

/** The option as a partial answer shows it, after `initiate` or `verify` said what comes next. */
function optionAfter(option: StageOption, result: AuthResult): StageOption {
  if (result.outcome === 'challenge') return { ...option, challenge: result.challenge }
  if (result.outcome === 'redirect') {
    return {
      ...option,
      action: result.binding === 'post' ? { type: 'post', url: result.url, fields: result.fields } : { type: 'redirect', url: result.url }
    }
  }
  return option
}

function partial(credential: FlowCredential, flow: AuthFlow, options: StageOption[]): FlowOutcome {
  return { kind: 'partial', credential, expiresAt: asDate(flow.expiresAt), stage: { options } }
}

/** Retires the flow, when there is one, and says so to the log of accesses. */
async function end<R>(p: FlowPlane<R>, flow: AuthFlow | null, entry: Omit<AccessLogEntry, 'scope' | 'flowId'>): Promise<void> {
  if (flow) await storeOf(p).cancelFlow(p.handle, flow.flowId)
  await p.record({ ...entry, flowId: flow?.flowId ?? null })
}

async function refuseSubject<R>(p: FlowPlane<R>, flow: AuthFlow | null, subjectId: string | null, methods: string[]): Promise<FlowOutcome> {
  await end(p, flow, { event: 'login.failed', outcome: 'failure', code: 'AUTH_INVALID_CREDENTIALS', subjectId, methods })
  return refuse('AUTH_INVALID_CREDENTIALS', true)
}

async function openFlow<R>(p: FlowPlane<R>, subjectId: string | null, flowIndex: number | null) {
  const secret = newFlowSecret()
  const intent = intentOf(p)
  const flow = await storeOf(p).openFlow(p.handle, {
    flowId: uuidv7(),
    scope: p.plane,
    secret,
    subjectId,
    flowName: flowIndex === null ? null : String(flowIndex),
    ...(intent.purpose === 'step-up' ? { purpose: intent.purpose, sessionSid: intent.sid, expectedSubjectId: intent.subjectId } : {}),
    expiresAt: new Date(Date.now() + p.limits.flowTtl * 1000),
    ip: p.ip,
    userAgent: p.userAgent
  })
  return { flow, credential: composeFlowCredential(p.routing, flow.flowId, secret) }
}

/** Housekeeping on one start in fifty, as the sessions do: never at the expense of the login. */
async function maybePurge<R>(p: FlowPlane<R>): Promise<void> {
  if (!storeAvailable(p) || Math.random() >= 0.02) return
  try {
    const removed = await storeOf(p).purgeExpired(p.handle)
    if (removed && log.d) log.debug(`Auth flows: ${removed} dead rows purged`)
  } catch (error) {
    if (log.w) log.warn(`Auth flows: the opportunistic purge failed (${(error as Error)?.message})`)
  }
}

/** The next stage, or the session: the one place a flow ends in success. */
async function proceed<R>(p: FlowPlane<R>, s: Progress<R>): Promise<FlowOutcome> {
  const stages = await planStages(p, s)
  const current = stages.find((stage) => !met(stage, s.satisfied))
  if (!current) return await complete(p, s)

  const options = await stageOptions(p, s, current)
  if (!options.length) {
    await end(p, s.flow, { event: 'login.failed', outcome: 'failure', code: 'FLOW_ENROLMENT_REFUSED', subjectId: s.subject.externalId, methods: s.satisfied })
    return refuse('FLOW_ENROLMENT_REFUSED', true)
  }
  // A second step with no memory would be a second step that counts no attempts.
  if (!storeAvailable(p)) return refuse('AUTH_FLOW_NOT_AVAILABLE')

  if (s.flow && s.credential) return partial(s.credential, s.flow, options)

  const opened = await openFlow(p, s.subject.externalId, s.flowIndex)
  const flow = await storeOf(p).advance(p.handle, opened.flow.flowId, opened.flow.version, { satisfied: s.satisfied, stageIndex: 0 })
  if (!flow) return refuse('FLOW_REQUIRED', true)
  await p.record({ event: 'flow.started', outcome: 'success', subjectId: s.subject.externalId, methods: s.satisfied, flowId: flow.flowId })
  return partial(opened.credential, flow, options)
}

async function complete<R>(p: FlowPlane<R>, s: Progress<R>): Promise<FlowOutcome> {
  // Spent before the session exists: a flow is good for one session, whatever happens next.
  // The wrong codes of the short window are forgiven here and not at each stage passed: whoever
  // gets here holds every factor asked, so nobody still missing one can wipe the count of their own
  // guesses. The day keeps counting them, or the logins of the owner would refill it for a stranger.
  if (s.flow && !(await storeOf(p).completeFlow(p.handle, s.flow.flowId, { forgiveSeconds: SHORT_ATTEMPT_WINDOW_SECONDS }))) {
    return refuse('FLOW_REQUIRED', true)
  }
  const intent = intentOf(p)
  if (intent.purpose === 'step-up') {
    const elevated = await p.elevate(s.record, s.subject, intent.sid, s.satisfied)
    const flowId = s.flow?.flowId ?? null
    if (!elevated) {
      await p.record({ event: 'step-up.failed', outcome: 'failure', code: 'STEP_UP_NOT_AVAILABLE', subjectId: s.subject.externalId, methods: s.satisfied, flowId })
      return refuse('STEP_UP_NOT_AVAILABLE', true)
    }
    await p.record({ event: 'step-up.succeeded', outcome: 'success', subjectId: s.subject.externalId, methods: s.satisfied, flowId })
    return { kind: 'complete', body: elevated.body }
  }
  const issued = await p.issue(s.record, s.subject, s.satisfied)
  const flowId = s.flow?.flowId ?? null
  if (!issued) {
    await p.record({ event: 'login.failed', outcome: 'failure', code: 'FLOW_REQUIRED', subjectId: s.subject.externalId, methods: s.satisfied, flowId })
    return refuse('FLOW_REQUIRED', true)
  }
  await p.record({ event: 'login.succeeded', outcome: 'success', subjectId: issued.subjectId, methods: s.satisfied, flowId })
  return { kind: 'complete', body: issued.body }
}

/** A live flow, and the plane bound to what the flow is for. */
type Located<R = unknown> = { flow: AuthFlow; credential: FlowCredential; plane: FlowPlane<R> }

async function identified<R>(p: FlowPlane<R>, method: string, result: AuthResult, located: Located<R> | null): Promise<FlowOutcome> {
  const flow = located?.flow ?? null
  if (result.outcome === 'fail') {
    await end(p, flow, { event: 'login.failed', outcome: 'failure', code: result.reason, subjectId: null, methods: [method] })
    return refuse(result.reason, Boolean(flow), undefined, result.retryAt)
  }
  if (result.outcome !== 'success') {
    if (!located) return refuse('AUTH_FLOW_NOT_AVAILABLE')
    return partial(located.credential, located.flow, [optionAfter({ id: method, kind: 'identifier' }, result)])
  }
  if (!result.subject) return await refuseSubject(p, flow, null, [method])

  // Loaded again rather than taken from the method: validity is the engine's question, asked the
  // same way at every step, and a method written by a consumer may not ask it at all.
  const loaded = await p.loadSubject(result.subject.externalId)
  if (!loaded) return await refuseSubject(p, flow, null, [method])
  // A step-up proves the person of the session and nobody else: someone else's valid
  // credentials are wrong credentials here, and they end the flow.
  const intent = intentOf(p)
  if (intent.purpose === 'step-up' && loaded.subject.externalId !== intent.subjectId) {
    return await refuseSubject(p, flow, intent.subjectId, [method])
  }

  const flowIndex = chooseFlow(p.flows, loaded.subject.roles)
  const allowed = p.flows.flows[flowIndex]?.identifiers
  if (flowIndex < 0 || (allowed && !allowed.includes(method))) {
    await end(p, flow, { event: 'login.failed', outcome: 'failure', code: 'FLOW_METHOD_NOT_ALLOWED', subjectId: loaded.subject.externalId, methods: [method] })
    return refuse('FLOW_METHOD_NOT_ALLOWED', Boolean(flow))
  }

  const satisfied = unique([method, ...(result.satisfied ?? [])])
  let proven: AuthFlow | null = null
  if (located) {
    // Proving the subject takes its slot: any other proven flow of it is evicted.
    proven = await storeOf(p).advance(p.handle, located.flow.flowId, located.flow.version, {
      subjectId: loaded.subject.externalId,
      flowName: String(flowIndex),
      satisfied,
      stageIndex: 0
    })
    if (!proven) return refuse('FLOW_REQUIRED', true)
    await p.record({ event: 'stage.passed', outcome: 'success', subjectId: loaded.subject.externalId, methods: [method], flowId: proven.flowId })
  }

  return await proceed(p, {
    subject: loaded.subject,
    record: loaded.record,
    flowIndex,
    satisfied,
    identifiedBy: method,
    flow: proven,
    credential: located?.credential ?? null
  })
}

/** The flow a request presents, or the refusal that says why there is none. */
async function locate<R>(p: FlowPlane<R>, presented: string | undefined): Promise<Located<R> | FlowOutcome> {
  const credential = parseFlowCredential(presented)
  if (!credential) return refuse('FLOW_REQUIRED', Boolean(presented))
  // The routing is addressing, like the refresh credential's: checked against the container this
  // request resolved, and never used to choose one.
  if (credential.routing !== p.routing) return refuse('TENANT_MISMATCH')
  if (!storeAvailable(p)) return refuse('AUTH_FLOW_NOT_AVAILABLE')

  const lookup = await storeOf(p).findBySecret(p.handle, credential.flowId, credential.secret)
  // A flow of the other plane is not a flow of this one, even where both live in one container.
  if (lookup.outcome === 'unknown' || lookup.flow.scope !== p.plane) return refuse('FLOW_REQUIRED', true)
  const intent = intentOfRow(lookup.flow)
  if (!intent) {
    await storeOf(p).cancelFlow(p.handle, lookup.flow.flowId)
    return refuse('FLOW_REQUIRED', true)
  }
  p = bind(p, intent)
  if (lookup.outcome === 'expired') {
    await p.record({ event: 'flow.expired', outcome: 'failure', code: 'FLOW_EXPIRED', subjectId: lookup.flow.subjectId, flowId: lookup.flow.flowId })
    return refuse('FLOW_EXPIRED', true)
  }
  // A return that failed left its refusal here, for the first request able to read it: this one.
  const failure = lookup.flow.externalFailure
  if (failure) {
    await end(p, lookup.flow, { event: 'login.failed', outcome: 'failure', code: failure.code, subjectId: lookup.flow.subjectId, methods: [failure.method] })
    return refuse(failure.code, true)
  }
  return { flow: lookup.flow, credential, plane: p }
}

const isOutcome = <R>(value: Located<R> | FlowOutcome): value is FlowOutcome => 'kind' in value

/** A proven flow as it stands: the subject re-validated, the stage it waits on and its options. */
async function standing<R>(p: FlowPlane<R>, located: Located<R>) {
  const { flow, credential } = located
  const subjectId = flow.subjectId as string
  const loaded = await p.loadSubject(subjectId)
  if (!loaded) return await refuseSubject(p, flow, subjectId, flow.satisfied)

  const flowIndex = Number(flow.flowName)
  // The configuration changed under a live flow: it is not finished against rules nobody chose.
  if (!Number.isInteger(flowIndex) || !p.flows.flows[flowIndex]) {
    await end(p, flow, { event: 'login.failed', outcome: 'failure', code: 'FLOW_REQUIRED', subjectId, methods: flow.satisfied })
    return refuse('FLOW_REQUIRED', true)
  }

  const s: Progress<R> = {
    subject: loaded.subject,
    record: loaded.record,
    flowIndex,
    satisfied: [...flow.satisfied],
    identifiedBy: flow.satisfied[0] ?? '',
    flow,
    credential
  }
  const stages = await planStages(p, s)
  const current = stages.find((stage) => !met(stage, s.satisfied)) ?? null
  const options = current ? await stageOptions(p, s, current) : []
  return { s, current, options }
}

/**
 * With `retryAt` the ceiling met is the subject's: the flow ends without a row of its own, because
 * `mfa.blocked` was written once, by the code that filled the window.
 */
async function exhausted<R>(p: FlowPlane<R>, s: Progress<R>, method: string, retryAt?: Date | string | null): Promise<FlowOutcome> {
  if (retryAt) {
    if (s.flow) await storeOf(p).cancelFlow(p.handle, s.flow.flowId)
    return refuse('FLOW_ATTEMPTS_EXHAUSTED', true, undefined, retryAt)
  }
  await end(p, s.flow, { event: 'flow.exhausted', outcome: 'failure', code: 'FLOW_ATTEMPTS_EXHAUSTED', subjectId: s.subject.externalId, methods: [method] })
  return refuse('FLOW_ATTEMPTS_EXHAUSTED', true)
}

//
// The five operations a controller calls.
//

/** The identifiers of the plane, without touching any row. */
export function identifierOptions<R>(p: FlowPlane<R>): StageOption[] {
  return p.flows.identify.filter((id) => identifierOf(p, id)).map((id) => ({ id, kind: 'identifier' as const }))
}

export async function start<R>(p: FlowPlane<R>, method: unknown, input: AuthInput): Promise<FlowOutcome> {
  const authenticator = identifierOf(p, method)
  if (!authenticator) return refuse('FLOW_METHOD_NOT_ALLOWED')
  const id = authenticator.id
  await maybePurge(p)

  if (!authenticator.initiate) return await identified(p, id, await authenticator.verify(context(p, null, null), input), null)

  // A method that leaves the request (a code sent, a provider visited) needs the row from the
  // start. It is not proven yet, so it holds no subject's slot and evicts nobody.
  if (!storeAvailable(p)) return refuse('AUTH_FLOW_NOT_AVAILABLE')
  const opened = await openFlow(p, null, null)
  await p.record({ event: 'flow.started', outcome: 'success', methods: [id], flowId: opened.flow.flowId })
  const result = await authenticator.initiate(context(p, null, opened.flow, opened.credential.secret), input)
  return await unproven(p, id, result, { ...opened, plane: p }, 'challenge.refused')
}

/**
 * A step-up: the same start, for the person of a live session. The flow carries the session
 * and its subject from the first row it writes, so the routes that follow, public as every flow
 * route, need not know it is one.
 */
export async function stepUp<R>(p: FlowPlane<R>, session: StepUpSession, method: unknown, input: AuthInput): Promise<FlowOutcome> {
  return await start(bind(p, { purpose: 'step-up', sid: session.sid, subjectId: session.subjectId }), method, input)
}

/**
 * The answer of an identifier on a flow whose subject is not proven yet. A recoverable failure (a
 * wrong code with attempts left, an expired code, a send over a ceiling) leaves the flow alive; a
 * spent flow ends as exhausted; anything else goes to `identified`, which ends the flow on a failure.
 */
async function unproven<R>(
  p: FlowPlane<R>,
  method: string,
  result: AuthResult,
  located: Located<R>,
  failure: 'stage.failed' | 'challenge.refused'
): Promise<FlowOutcome> {
  const { flow } = located
  if (result.outcome === 'challenge') {
    await p.record({ event: 'challenge.sent', outcome: 'success', subjectId: null, methods: [method], flowId: flow.flowId })
  }
  if (result.outcome !== 'fail') return await identified(p, method, result, located)
  if (result.reason === 'FLOW_ATTEMPTS_EXHAUSTED') {
    await end(p, flow, { event: 'flow.exhausted', outcome: 'failure', code: result.reason, subjectId: flow.candidateSubjectId, methods: [method] })
    return refuse(result.reason, true)
  }
  if (!result.recoverable) return await identified(p, method, result, located)
  await p.record({ event: failure, outcome: 'failure', code: result.reason, subjectId: null, methods: [method], flowId: flow.flowId })
  return refuse(result.reason, false, result.remaining, result.retryAt)
}

type Failure = Extract<AuthResult, { outcome: 'fail' }>

/**
 * The code of a return, asked of the step that cashes what the provider answered. Who signed in at
 * the provider holds the code and no flow; who only started the flow holds the flow and no code: a
 * step needs both, so nobody cashes a sign-in made in another browser.
 *
 * Spent before the method reads the answer: of two steps with the same code only one goes on, and
 * a code presented again is a wrong one. The method reads the row that spending returned: every
 * write that changes the answer moves `version`, so it is the very answer the code belongs to, and
 * a round trip begun meanwhile makes this step lose. Without an answer to cash there is nothing to
 * ask, and the method says that the provider has not come back.
 */
async function claimReturn<R>(p: FlowPlane<R>, located: Located<R>, authenticator: Authenticator, returnCode: unknown): Promise<{ flow: AuthFlow; failure?: Failure }> {
  const { flow, credential } = located
  if (!authenticator.complete || !flow.externalResult) return { flow }

  const { returnCodeHash, ...external } = flow.external ?? {}
  if (isReturnCode(returnCode, returnCodeHash)) {
    const spent = await storeOf(p).advance(p.handle, flow.flowId, flow.version, { external })
    if (spent) return { flow: spent }
  }
  // An attempt of the flow and not of a subject: nobody is proven, and the answer names no one.
  const counted = await storeOf(p).recordAttempt(p.handle, flow.flowId, { secret: credential.secret, maxAttempts: p.limits.otpMaxAttempts })
  if (counted.outcome === 'exhausted' || counted.remaining <= 0) return { flow, failure: { outcome: 'fail', reason: 'FLOW_ATTEMPTS_EXHAUSTED' } }
  return { flow, failure: { outcome: 'fail', reason: 'FLOW_CODE_INVALID', recoverable: true, remaining: counted.remaining } }
}

export async function step<R>(p: FlowPlane<R>, presented: string | undefined, method: unknown, given: AuthInput, action?: unknown): Promise<FlowOutcome> {
  // The engine's own field: a method never sees it.
  const { returnCode, ...input } = given
  const located = await locate(p, presented)
  if (isOutcome(located)) return located
  p = located.plane

  if (!located.flow.subjectId) {
    const authenticator = identifierOf(p, method)
    if (!authenticator) return refuse('FLOW_METHOD_NOT_ALLOWED')
    const claimed = await claimReturn(p, located, authenticator, returnCode)
    const result = claimed.failure ?? (await authenticator.verify(context(p, null, claimed.flow, located.credential.secret), input))
    return await unproven(p, authenticator.id, result, { ...located, flow: claimed.flow }, 'stage.failed')
  }

  const standingNow = await standing(p, located)
  if ('kind' in standingNow) return standingNow
  const { s, current, options } = standingNow
  if (!current) return await complete(p, s)

  const option = options.find((o) => o.id === method)
  const authenticator = option && p.registry.get(p.plane, option.id)
  if (!option || !authenticator) return refuse('FLOW_METHOD_NOT_ALLOWED')

  if (action === 'enrol') {
    if (!option.enrol || !authenticator.enrol) return refuse('FLOW_ENROLMENT_REFUSED')
    // Generated here and kept in the row, encrypted by the store: the only response that ever
    // carries it is this one.
    const { flow } = located
    const setup = await authenticator.enrol(context(p, s.subject, flow, located.credential.secret), s.subject)
    const bound = await storeOf(p).bindExternal(p.handle, flow.flowId, { external: { ...(flow.external ?? {}), enrolmentSecret: setup.secret } })
    if (!bound) return refuse('FLOW_EXPIRED', true)
    return partial(located.credential, bound, options.map((o) => (o.id === option.id ? { ...o, enrol: setup } : o)))
  }
  if (option.enrol && !located.flow.external?.enrolmentSecret) return refuse('FLOW_METHOD_NOT_ALLOWED')

  const { flow, failure } = await claimReturn(p, located, authenticator, returnCode)
  const ctx = context(p, s.subject, flow, located.credential.secret)

  // A method whose code the store does not check itself spends an attempt before it is tested:
  // a burst of parallel guesses meets the ceiling instead of racing past it.
  let remaining: number | undefined
  let blockedUntil: Date | string | null = null
  if (!failure && !authenticator.initiate) {
    const reserved = await storeOf(p).recordAttempt(p.handle, flow.flowId, {
      secret: located.credential.secret,
      maxAttempts: p.limits.otpMaxAttempts,
      perSubject: SUBJECT_ATTEMPT_WINDOWS
    })
    if (reserved.outcome === 'exhausted') return await exhausted(p, s, option.id, reserved.retryAt)
    remaining = reserved.remaining
    blockedUntil = reserved.blockedUntil ?? null
  }

  const result = failure ?? (await authenticator.verify(ctx, input))
  if (result.outcome === 'fail') {
    if (blockedUntil) await recordBlocked(p, flow, option.id)
    const until = blockedUntil ?? (result.reason === 'FLOW_ATTEMPTS_EXHAUSTED' ? result.retryAt : null)
    if (until) return await exhausted(p, s, option.id, until)
    await p.record({ event: 'stage.failed', outcome: 'failure', code: result.reason, subjectId: s.subject.externalId, methods: [option.id], flowId: flow.flowId })
    // The engine's own count for a method it reserved an attempt for, the method's for one that
    // counts in the store itself (a sent code).
    const left = remaining ?? result.remaining
    if (result.reason === 'FLOW_ATTEMPTS_EXHAUSTED' || left === 0) return await exhausted(p, s, option.id)
    return refuse(result.reason, false, left, result.retryAt)
  }
  if (result.outcome !== 'success') return partial(located.credential, flow, options.map((o) => (o.id === option.id ? optionAfter(o, result) : o)))

  await p.record({ event: 'stage.passed', outcome: 'success', subjectId: s.subject.externalId, methods: [option.id], flowId: flow.flowId })
  if (option.enrol) await p.record({ event: 'mfa.enrolled', outcome: 'success', subjectId: s.subject.externalId, methods: [option.id], flowId: flow.flowId })

  const satisfied = unique([...s.satisfied, option.id, ...(result.satisfied ?? [])])
  const advanced = await storeOf(p).advance(p.handle, flow.flowId, flow.version, {
    satisfied,
    stageIndex: flow.stageIndex + 1,
    ...(remaining !== undefined ? { refundAttempt: true } : {})
  })
  if (!advanced) return refuse('FLOW_REQUIRED', true)

  // After every factor, not only after the first: the subject may have been blocked meanwhile,
  // and an enrolment has just changed its factors.
  const fresh = await p.loadSubject(s.subject.externalId)
  if (!fresh) return await refuseSubject(p, advanced, s.subject.externalId, satisfied)
  return await proceed(p, { ...s, subject: fresh.subject, record: fresh.record, satisfied, flow: advanced })
}

/** Sends, or sends again, the code of a method of the current stage. */
export async function challenge<R>(p: FlowPlane<R>, presented: string | undefined, method: unknown, input: AuthInput): Promise<FlowOutcome> {
  const located = await locate(p, presented)
  if (isOutcome(located)) return located
  p = located.plane

  if (!located.flow.subjectId) {
    const authenticator = identifierOf(p, method)
    if (!authenticator?.initiate) return refuse('FLOW_METHOD_NOT_ALLOWED')
    const result = await authenticator.initiate(context(p, null, located.flow, located.credential.secret), input)
    return await unproven(p, authenticator.id, result, located, 'challenge.refused')
  }

  const standingNow = await standing(p, located)
  if ('kind' in standingNow) return standingNow
  const { s, options } = standingNow
  const option = options.find((o) => o.id === method)
  const authenticator = option && p.registry.get(p.plane, option.id)
  if (!option || !authenticator?.initiate) return refuse('FLOW_METHOD_NOT_ALLOWED')

  const result = await authenticator.initiate(context(p, s.subject, located.flow, located.credential.secret), input)
  if (result.outcome === 'fail') {
    await p.record({ event: 'challenge.refused', outcome: 'failure', code: result.reason, subjectId: s.subject.externalId, methods: [option.id], flowId: located.flow.flowId })
    return refuse(result.reason, false, result.remaining, result.retryAt)
  }
  if (result.outcome === 'challenge') {
    await p.record({ event: 'challenge.sent', outcome: 'success', subjectId: s.subject.externalId, methods: [option.id], flowId: located.flow.flowId })
  }
  return partial(located.credential, located.flow, options.map((o) => (o.id === option.id ? optionAfter(o, result) : o)))
}

/** Idempotent, and silent about whether there was anything to cancel. */
export async function cancel<R>(p: FlowPlane<R>, presented: string | undefined): Promise<void> {
  const credential = parseFlowCredential(presented)
  if (!credential || credential.routing !== p.routing || !storeAvailable(p)) return
  const lookup = await storeOf(p).findBySecret(p.handle, credential.flowId, credential.secret)
  if (lookup.outcome === 'current' && lookup.flow.scope === p.plane) await storeOf(p).cancelFlow(p.handle, lookup.flow.flowId)
}

/**
 * A return from outside. It records what the method validated and issues no session: it hands a
 * one-time code to the browser that made this request, and the next step cashes the result with the
 * flow credential and that code together (`claimReturn`).
 *
 * The flow credential alone is not enough, because whoever starts a flow can send the provider's
 * address to somebody else: the visitor signs in, and the result lands in a row the sender holds.
 */
export async function returnFrom<R>(p: FlowPlane<R>, method: string, input: AuthReturnInput): Promise<FlowOutcome> {
  const authenticator = p.registry.get(p.plane, method)
  if (!authenticator?.complete) return refuse('FLOW_METHOD_NOT_ALLOWED')
  if (!storeAvailable(p)) return refuse('AUTH_FLOW_NOT_AVAILABLE')

  const state = parseFlowState(input[authenticator.stateParam ?? 'state'])
  if (!state) return refuse('FLOW_REQUIRED')
  if (state.routing !== p.routing) return refuse('TENANT_MISMATCH')
  // Before the provider is asked: a return that arrives twice asks it once, and the second one finds
  // no flow to touch. The provider refuses a code presented again, and that refusal must not land
  // where the answer of the first return is about to.
  const flow = await storeOf(p).spendState(p.handle, state.raw, p.plane)
  if (!flow) return refuse('FLOW_REQUIRED')
  const intent = intentOfRow(flow)
  if (!intent) return refuse('FLOW_REQUIRED')
  p = bind(p, intent)

  const subject = flow.subjectId ? ((await p.loadSubject(flow.subjectId))?.subject ?? null) : null
  const result = await authenticator.complete(context(p, subject, flow), input)
  // Where the client asked to land, kept as a path when the flow started. A failure lands there too:
  // the navigation cannot carry an answer the console reads, so the refusal waits in the row and the
  // next step, made with the flow credential, answers it and ends the flow.
  const returnTo = flow.external?.returnTo
  const back = (ok: boolean, returnCode?: string): FlowOutcome => ({
    kind: 'returned',
    ok,
    ...(returnTo ? { returnTo } : {}),
    ...(returnCode ? { returnCode } : {})
  })
  if (result.outcome === 'success' && result.external) {
    const minted = newReturnCode()
    const external = { ...(flow.external ?? {}), returnCodeHash: minted.hash }
    if (await storeOf(p).recordExternalResult(p.handle, flow.flowId, flow.version, result.external, external)) return back(true, minted.code)
    // The flow asked the provider again, or ended, while it was answering: nothing was kept, so there
    // is no code to hand out.
    return back(false)
  }
  const code = result.outcome === 'fail' ? result.reason : 'IDP_RETURN_INVALID'
  await p.record({ event: 'stage.failed', outcome: 'failure', code, subjectId: flow.subjectId, methods: [method], flowId: flow.flowId })
  // Over the round trip it belongs to: one begun meanwhile goes on, and this failure is not its own.
  await storeOf(p).recordExternalFailure(p.handle, flow.flowId, flow.version, { method, code })
  return back(false)
}
