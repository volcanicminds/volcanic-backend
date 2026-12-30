import {
  UserManagement,
  TokenManagement,
  TrackingManagement,
  MfaManagement,
  TransferManagement,
  TenantManagement,
  SystemUserManagement,
  ImpersonationManagement,
  DestructionManagement,
  SessionManagement,
  AuthFlowManagement,
  ExternalIdentityManagement,
  SettingManagement,
  IdentityProviderManagement,
  ChallengeDeliveryManagement,
  AccessLogManagement,
  GovernanceLogManagement,
  NoticeManagement
} from '../../types/global.js'

//
// Null-object managers.
//
// A consumer injects the real ones through `start(decorators)`; without them the server
// still boots, and every data call fails loudly instead of silently doing nothing. The
// framework asks `isImplemented()` before taking any path that needs persistence.
//
// One factory builds them all and cannot drift from the interfaces, because there is nothing
// here to keep in sync.
//
function notImplemented<T extends object>(manager: string, methods: readonly string[]): T {
  const known = new Set(methods)

  return new Proxy({} as T, {
    get(_target, property) {
      if (typeof property === 'symbol') return undefined
      if (property === 'isImplemented') return () => false
      // Only the contract's own methods answer. A proxy that responds to EVERY property is a
      // liar with consequences: Fastify probes a decorator for `getter`/`setter` before
      // registering it, so a catch-all answered "yes, I am an accessor" and the manager was
      // wired as something else entirely. Found by the isolation bench, which is what a bench
      // written before the code is for.
      if (!known.has(property as string)) return undefined

      return async () => {
        throw new Error(
          `${manager}.${String(property)} is not implemented: inject a real manager through start(decorators), ` +
            `or load the data layer from @volcanicminds/backend/db`
        )
      }
    },
    has: (_target, property) => property === 'isImplemented' || known.has(property as string)
  })
}

const USER_METHODS = [
  'isValidUser', 'isPasswordToBeChanged', 'createUser', 'updateUserById', 'deleteUser', 'resetExternalId',
  'retrieveUserById', 'retrieveUserByExternalId', 'retrieveUserByEmail', 'retrieveUserByUsername',
  'retrieveUserByResetPasswordToken', 'retrieveUserByConfirmationToken', 'retrieveUserByPassword',
  'changePassword', 'forgotPassword', 'resetPassword', 'renewConfirmationToken', 'userConfirmation',
  'blockUserById', 'unblockUserById', 'approveUserById', 'keepingLastHolder', 'within', 'countQuery', 'findQuery',
  'saveMfaEnrolment', 'retrieveMfaEnrolment', 'saveMfaSecret', 'retrieveMfaSecret', 'enableMfa', 'disableMfa',
  'recordMfaCounter', 'forceDisableMfa'
] as const

const TOKEN_METHODS = [
  'isValidToken', 'createToken', 'updateTokenById', 'removeTokenById', 'resetExternalId',
  'setPairingCode', 'claimPairingCode', 'retrieveTokenById', 'retrieveTokenByExternalId', 'blockTokenById', 'unblockTokenById',
  'countQuery', 'findQuery'
] as const

const TRACKING_METHODS = ['retrieveBy', 'sensitiveFields', 'addChange', 'findQuery', 'countQuery'] as const

const TENANT_METHODS = [
  'listTenants', 'listActiveTenants', 'getTenant', 'getTenantBySlug', 'createTenant', 'updateTenant',
  'changeTenantStatus', 'suspendTenant', 'restoreTenant', 'softDeleteTenant', 'markTenantMoved', 'markTenantDestroyed',
  'openContainer', 'closeContainer', 'migrateContainer', 'exportContainer',
  'destroyContainer', 'inspectContainer'
] as const

const SYSTEM_USER_METHODS = [
  'createSystemUser', 'updateSystemUserById', 'deleteSystemUser', 'retrieveSystemUserById',
  'retrieveSystemUserByEmail', 'retrieveSystemUserByExternalId', 'retrieveSystemUserByPassword',
  'resetExternalId', 'blockSystemUserById', 'unblockSystemUserById', 'keepingLastHolder', 'within',
  'countQuery', 'findQuery',
  'saveMfaEnrolment', 'retrieveMfaEnrolment', 'saveMfaSecret', 'retrieveMfaSecret', 'enableMfa', 'disableMfa', 'recordMfaCounter'
] as const

const IMPERSONATION_METHODS = ['openImpersonation', 'getImpersonation', 'revokeImpersonation', 'findQuery'] as const

const SESSION_METHODS = [
  'openSession', 'findBySecret', 'isLive', 'rotate', 'markAuthenticated', 'revokeSession', 'revokeAllOfSubject',
  'moveSession', 'listOfSubject', 'purgeExpired'
] as const

const DESTRUCTION_METHODS = ['openRequest', 'findLiveRequest', 'spendAttempt', 'checkCode', 'consumeRequest'] as const

const MFA_METHODS = ['generateSetup', 'verify'] as const

const AUTH_FLOW_METHODS = [
  'openFlow', 'findBySecret', 'spendState', 'advance', 'recordChallenge', 'consumeChallenge',
  'recordAttempt', 'bindExternal', 'recordExternalResult', 'recordExternalFailure', 'completeFlow', 'cancelFlow',
  'purgeExpired'
] as const

const EXTERNAL_IDENTITY_METHODS = ['findLink', 'createLink', 'listOfSubject', 'removeLink', 'touch'] as const

const IDENTITY_PROVIDER_METHODS = ['list', 'get', 'create', 'update', 'remove', 'removeAll'] as const

const CHALLENGE_DELIVERY_METHODS = ['deliver'] as const

const SETTING_METHODS = ['get', 'set', 'remove'] as const

const NOTICE_METHODS = ['seenOf', 'markSeen', 'forgetCleared'] as const

const ACCESS_LOG_METHODS = ['record', 'findQuery', 'countQuery', 'purgeBefore', 'purgeExpired'] as const

const GOVERNANCE_LOG_METHODS = ['record', 'within', 'findQuery', 'countQuery'] as const

const TRANSFER_METHODS = [
  'getPath', 'getServer', 'onUploadCreate', 'onUploadFinish', 'onUploadTerminate', 'handle', 'removeOwned', 'isValid'
] as const

export const defaultUserManager = notImplemented<UserManagement>('userManager', USER_METHODS)
export const defaultTokenManager = notImplemented<TokenManagement>('tokenManager', TOKEN_METHODS)
export const defaultTrackingManager = notImplemented<TrackingManagement>('trackingManager', TRACKING_METHODS)
export const defaultTenantManager = notImplemented<TenantManagement>('tenantManager', TENANT_METHODS)
export const defaultSystemUserManager = notImplemented<SystemUserManagement>('systemUserManager', SYSTEM_USER_METHODS)
export const defaultImpersonationManager = notImplemented<ImpersonationManagement>(
  'impersonationManager',
  IMPERSONATION_METHODS
)
export const defaultDestructionManager = notImplemented<DestructionManagement>(
  'destructionManager',
  DESTRUCTION_METHODS
)
// Without this one there is no renewal at all: a refresh that nobody can consume is a
// credential that never expires, which is worse than not having one.
export const defaultSessionManager = notImplemented<SessionManagement>('sessionManager', SESSION_METHODS)
export const defaultMfaManager = notImplemented<MfaManagement>('mfaManager', MFA_METHODS)
export const defaultTransferManager = notImplemented<TransferManagement>('transferManager', TRANSFER_METHODS)
// Without a flow store only the flows that close in one request can run: a second step with
// no memory is a second step that counts no attempts.
export const defaultAuthFlowManager = notImplemented<AuthFlowManagement>('authFlowManager', AUTH_FLOW_METHODS)
export const defaultExternalIdentityManager = notImplemented<ExternalIdentityManagement>(
  'externalIdentityManager',
  EXTERNAL_IDENTITY_METHODS
)
export const defaultIdentityProviderManager = notImplemented<IdentityProviderManagement>(
  'identityProviderManager',
  IDENTITY_PROVIDER_METHODS
)
export const defaultChallengeDeliveryManager = notImplemented<ChallengeDeliveryManagement>(
  'challengeDeliveryManager',
  CHALLENGE_DELIVERY_METHODS
)
// Asked with isImplemented() before every write: without it an access is written to the process log only.
export const defaultAccessLogManager = notImplemented<AccessLogManagement>('accessLogManager', ACCESS_LOG_METHODS)
// Unlike the access log, never skipped: without it every governance write answers 503, because a
// change to the registry nobody can account for is the thing the log exists to rule out.
export const defaultGovernanceLogManager = notImplemented<GovernanceLogManagement>(
  'governanceLogManager',
  GOVERNANCE_LOG_METHODS
)
// Without a settings store every account-creation rule falls back to the deployment's own values: nothing
// a tenant or an operator chose at runtime can be read, and nothing can be written.
export const defaultSettingManager = notImplemented<SettingManagement>('settingManager', SETTING_METHODS)
// Without a store of seen marks the notice routes answer 404: a notice that pops up at every login is
// noise, not a notice.
export const defaultNoticeManager = notImplemented<NoticeManagement>('noticeManager', NOTICE_METHODS)
