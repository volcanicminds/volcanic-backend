import { pgSchema, pgTable, text, boolean, integer, jsonb, timestamp, uniqueIndex, index, primaryKey } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { uuidv7 } from '../uuid.js'
import { sensitive } from './sensitive.js'

//
// Postgres schema (docs/SCHEMA_V5.md). Two factories, because a table's home is decided at
// runtime: the control plane lives in one schema, every tenant container in its own.
//
// The factories are what make the session-state rule possible. Drizzle prints the schema name
// into the SQL it builds (`select ... from "tenant_acme"."user"`), so choosing a container is
// choosing a table object, not mutating a connection. Nothing is left on the session, so
// nothing has to be reset before the connection goes back to the pool.
//
// Conventions applied everywhere: snake_case in the database, camelCase in TypeScript,
// declared explicitly rather than derived; timestamptz, never a naive timestamp; identifiers
// generated in process (see ../uuid.ts).
//
// A column that holds a secret, or the hash of one, is named in the `sensitive` call right after
// its table. It then stays out of every query and of the change log, and an export refuses to
// run until ../containers/scrub.ts says what a package carries in its place.
//
const stamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true })
})

/**
 * Drizzle refuses `pgSchema('public')`, because Postgres already resolves unqualified names
 * there. So a container in `public` produces unqualified SQL, which by definition depends on
 * `search_path`: the one thing the framework does not want to depend on.
 *
 * Two answers, both applied. Any schema OTHER than `public` is qualified, which is the case
 * for every tenant container and the recommended shape for the control plane too. For
 * `public` the adapter pins `search_path` on the connection itself, once, at connect time
 * (`options=-c search_path=...`): a value that is identical for every connection and
 * that no request ever changes is not session state, it is configuration.
 */
const tableFactory = (schemaName: string): typeof pgTable =>
  (schemaName && schemaName !== 'public' ? pgSchema(schemaName).table : pgTable) as typeof pgTable

/**
 * The tables that live inside a container: a tenant's schema, or the control plane itself
 * when the deployment has no tenants.
 */
export function appTables(schemaName: string) {
  const table = tableFactory(schemaName)

  const user = table(
    'user',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      // Public identifier and JWT subject: rotating it invalidates every token of the user.
      externalId: text('external_id').notNull().$defaultFn(uuidv7),
      username: text('username'),
      email: text('email').notNull(),
      password: text('password').notNull(),
      confirmed: boolean('confirmed').notNull().default(false),
      confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
      // False while a self-created account waits for an administrator. True by default:
      // existing rows and accounts an administrator creates wait for nobody.
      approved: boolean('approved').notNull().default(true),
      approvedAt: timestamp('approved_at', { withTimezone: true }),
      passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
      blocked: boolean('blocked').notNull().default(false),
      blockedReason: text('blocked_reason'),
      blockedAt: timestamp('blocked_at', { withTimezone: true }),
      // The links mailed and still good, `<epochSeconds>.<SHA-256>` each: a new one ends none of them.
      resetPasswordTokens: text('reset_password_tokens').array().notNull().default(sql`'{}'::text[]`),
      confirmationTokens: text('confirmation_tokens').array().notNull().default(sql`'{}'::text[]`),
      roles: text('roles').array().notNull().default(sql`'{}'::text[]`),
      // Facts about the person a policy reads (department, project), always a list per key. The
      // framework stores them and decides nothing with them: what an attribute grants is the
      // reader's business.
      attributes: jsonb('attributes').$type<Record<string, string[]>>().notNull().default({}),
      // Founder is a property of the row in its container, not of a process environment
      // variable: an environment comparison would make the same address founder inside every
      // tenant.
      isFounder: boolean('is_founder').notNull().default(false),
      mfaEnabled: boolean('mfa_enabled').notNull().default(false),
      mfaSecret: text('mfa_secret'),
      mfaType: text('mfa_type'),
      // Absolute TOTP step already consumed: rejects a replay inside the validity window.
      mfaLastUsedCounter: integer('mfa_last_used_counter'),
      // An enrolment between its two requests: the secret and its deadline, encrypted together.
      mfaEnrolment: text('mfa_enrolment'),
      version: integer('version').notNull().default(1),
      ...stamps()
    },
    (t) => [
      // On the expression, so one address is one account whatever wrote the row.
      uniqueIndex('user_email_uq').on(sql`lower(${t.email})`),
      uniqueIndex('user_external_id_uq').on(t.externalId),
      uniqueIndex('user_username_uq').on(t.username).where(sql`${t.username} is not null`),
      index('user_reset_tokens_idx').using('gin', t.resetPasswordTokens),
      index('user_confirmation_tokens_idx').using('gin', t.confirmationTokens),
      index('user_deleted_at_idx').on(t.deletedAt)
    ]
  )
  sensitive(user, 'password', 'mfaSecret', 'mfaEnrolment', 'resetPasswordTokens', 'confirmationTokens')

  const token = table(
    'token',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      externalId: text('external_id').notNull().$defaultFn(uuidv7),
      name: text('name').notNull(),
      description: text('description'),
      blocked: boolean('blocked').notNull().default(false),
      blockedReason: text('blocked_reason'),
      blockedAt: timestamp('blocked_at', { withTimezone: true }),
      roles: text('roles').array().notNull().default(sql`'{}'::text[]`),
      // Nullable, but the API requires the caller to say so: a machine credential without an
      // expiry must be a decision, not an omission.
      expiresAt: timestamp('expires_at', { withTimezone: true }),
      // The pairing code (docs/API_V5.md §4.2): its SHA-256 and its end, never the code. One per
      // token, so issuing another overwrites the previous one.
      pairingCodeHash: text('pairing_code_hash'),
      pairingCodeExpiresAt: timestamp('pairing_code_expires_at', { withTimezone: true }),
      version: integer('version').notNull().default(1),
      ...stamps()
    },
    (t) => [uniqueIndex('token_external_id_uq').on(t.externalId), index('token_deleted_at_idx').on(t.deletedAt)]
  )
  sensitive(token, 'pairingCodeHash')

  // Append-only: a change record that can be updated is not an audit trail. No updatedAt,
  // no deletedAt.
  const changeLog = table(
    'change_log',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      userId: text('user_id'),
      tokenId: text('token_id'),
      // Which impersonation session wrote this, when one did. A column and not a
      // key inside `contents`: an audit trail whose actor is buried in a JSON blob cannot be
      // indexed, queried or joined, which is most of what an audit trail is for.
      impersonationId: text('impersonation_id'),
      status: text('status').notNull(),
      entityName: text('entity_name').notNull(),
      entityId: text('entity_id').notNull(),
      contents: jsonb('contents').notNull()
    },
    (t) => [index('change_log_entity_idx').on(t.entityName, t.entityId), index('change_log_created_at_idx').on(t.createdAt)]
  )

  //
  // The schema version of THIS container (docs/SCHEMA_V5.md §2.4).
  //
  // One table per container and never a central registry: when a tenant is restored from a
  // backup its schema version has to travel back with it, and a central table would say the
  // container is at a version its tables no longer have.
  //
  // `set` exists because the control plane applies two sets: its own (the registry, the
  // platform identities) and the application one, which in a single-tenant deployment lives
  // there too. A tenant container only ever carries the second.
  //
  const migration = table(
    'migration',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      set: text('set').notNull(),
      name: text('name').notNull(),
      // The file's checksum, so an edited migration is caught instead of silently skipped.
      hash: text('hash').notNull(),
      appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow()
    },
    (t) => [uniqueIndex('migration_set_name_uq').on(t.set, t.name)]
  )

  //
  // A live session.
  //
  // One row per session and not per token: `sid` is stable for the whole life of the session
  // and what rotates is the secret, so "close this device" and "close the family because a
  // stolen token came back" are the same lookup. Without it, a rotation would leave a row per
  // renewal and a user's device list would grow a line every fifteen minutes.
  //
  // The secret is never stored, only its SHA-256, exactly as the destruction token does
  // (../managers/destruction.ts): a container that leaks its tables leaks nothing that can
  // renew a session.
  //
  // `previousSecretHash` is the grace window and not a second credential. Two browser tabs
  // renewing in the same instant present the same token, and without a few seconds of
  // tolerance the reuse detection throws out the honest user it exists to protect.
  //
  // No `updatedAt`, no `deletedAt`: a session is revoked, with a moment and a reason, and a
  // revocation that can be undone by clearing a column is not a revocation.
  //
  const session = table(
    'session',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      sid: text('sid').notNull().$defaultFn(uuidv7),
      // The subject's external_id: the same value the access token carries in `sub`.
      subjectId: text('subject_id').notNull(),
      // Whether the subject is a tenant user or a platform identity. Both kinds can sit in
      // the control container of a deployment that has no tenants, and a control session must
      // never be renewable as a tenant one.
      scope: text('scope').notNull().default('tenant'),
      secretHash: text('secret_hash').notNull(),
      generation: integer('generation').notNull().default(1),
      previousSecretHash: text('previous_secret_hash'),
      rotatedAt: timestamp('rotated_at', { withTimezone: true }),
      lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
      // Two clocks. Inactivity moves forward at every renewal; the absolute one never moves,
      // or a session renewed often enough would never end.
      idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
      absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
      revokedAt: timestamp('revoked_at', { withTimezone: true }),
      revokedReason: text('revoked_reason'),
      ip: text('ip'),
      userAgent: text('user_agent'),
      // Set when the session is an impersonation, so ending the impersonation ends the
      // session it authorised.
      impersonationId: text('impersonation_id'),
      // The methods the login satisfied, e.g. `{password,totp}`. Null when they are not known:
      // what is not known is not written as an empty list.
      authMethods: text('auth_methods').array(),
      // When the person last proved to be there: the login, then every step-up. A renewal
      // copies it into the new access token and never moves it. Null reads as not fresh.
      authenticatedAt: timestamp('authenticated_at', { withTimezone: true }),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
    },
    (t) => [
      uniqueIndex('session_sid_uq').on(t.sid),
      index('session_secret_idx').on(t.secretHash),
      index('session_previous_secret_idx').on(t.previousSecretHash),
      index('session_subject_idx').on(t.subjectId, t.revokedAt),
      index('session_absolute_expires_idx').on(t.absoluteExpiresAt)
    ]
  )
  sensitive(session, 'secretHash', 'previousSecretHash')

  //
  // A login in progress. It lives in the container of its subject, like `session`, with
  // `scope` telling a platform identity from a tenant user in a container that holds both.
  //
  // Only the SHA-256 of the flow secret and of `state` is stored, and the code only as an HMAC
  // keyed by the flow secret, which this table does not hold: a copy of it is not enough to try
  // the million six-digit codes offline. `external` is ciphertext written by the manager, which
  // is why it is text and not jsonb.
  //
  // A retired flow (completed, cancelled, evicted) keeps its row with every secret cleared, until
  // its sends leave the per-subject window: deleting it would reset the count a restart must not
  // reset.
  //
  const authFlow = table(
    'auth_flow',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      flowId: text('flow_id').notNull(),
      scope: text('scope').notNull().default('tenant'),
      // Set once the first stage is passed; only then does the flow hold the subject's slot.
      subjectId: text('subject_id'),
      candidateSubjectId: text('candidate_subject_id'),
      secretHash: text('secret_hash').notNull(),
      flowName: text('flow_name'),
      stageIndex: integer('stage_index').notNull().default(0),
      satisfied: jsonb('satisfied').$type<string[]>().notNull().default([]),
      challengeMethod: text('challenge_method'),
      challengeHash: text('challenge_hash'),
      challengeExpiresAt: timestamp('challenge_expires_at', { withTimezone: true }),
      challengeAttempts: integer('challenge_attempts').notNull().default(0),
      challengeSends: integer('challenge_sends').notNull().default(0),
      lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
      lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
      stateHash: text('state_hash'),
      external: text('external'),
      externalResult: jsonb('external_result'),
      // `step-up` confirms the session `session_sid` of `expected_subject_id` instead of opening
      // one; a login leaves both null.
      purpose: text('purpose').notNull().default('login'),
      sessionSid: text('session_sid'),
      expectedSubjectId: text('expected_subject_id'),
      version: integer('version').notNull().default(1),
      ip: text('ip'),
      userAgent: text('user_agent'),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
    },
    (t) => [
      uniqueIndex('auth_flow_flow_id_uq').on(t.flowId),
      uniqueIndex('auth_flow_subject_uq').on(t.subjectId, t.scope).where(sql`${t.subjectId} is not null`),
      index('auth_flow_state_idx').on(t.stateHash),
      index('auth_flow_candidate_idx').on(t.candidateSubjectId, t.lastSentAt),
      index('auth_flow_expires_idx').on(t.expiresAt)
    ]
  )
  sensitive(authFlow, 'secretHash', 'challengeHash', 'stateHash', 'external')

  // An identity at a provider, linked to a subject. `sub` is unique per issuer only, and an
  // email is never a key: it changes, it is recycled, and on many providers it is not verified.
  const externalIdentity = table(
    'external_identity',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      scope: text('scope').notNull().default('tenant'),
      subjectId: text('subject_id').notNull(),
      provider: text('provider').notNull(),
      issuer: text('issuer').notNull(),
      subject: text('subject').notNull(),
      emailAtLink: text('email_at_link'),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      lastUsedAt: timestamp('last_used_at', { withTimezone: true })
    },
    (t) => [
      uniqueIndex('external_identity_key_uq').on(t.scope, t.provider, t.issuer, t.subject),
      index('external_identity_subject_idx').on(t.subjectId, t.scope)
    ]
  )

  // The access log. Append-only like `change_log`: no `updatedAt`, no `deletedAt`. Never a
  // password, a code, a token or a claim, and the address truncated before it gets here.
  const accessLog = table(
    'access_log',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
      scope: text('scope').notNull().default('tenant'),
      event: text('event').notNull(),
      outcome: text('outcome').notNull(),
      code: text('code'),
      subjectId: text('subject_id'),
      methods: text('methods').array(),
      provider: text('provider'),
      flowId: text('flow_id'),
      sid: text('sid'),
      ip: text('ip'),
      impersonationId: text('impersonation_id')
    },
    (t) => [
      index('access_log_occurred_idx').on(t.occurredAt),
      index('access_log_subject_idx').on(t.subjectId, t.occurredAt)
    ]
  )

  // The governance log, in every container: on the control plane what the operators did to the
  // platform, in a tenant's container the acts on its own credentials. Never purged by the
  // framework, and the database refuses UPDATE, DELETE and TRUNCATE on it: the trigger is
  // in the migrations, which drizzle-kit does not generate. No foreign key on purpose: a row must
  // outlive the tenant, the operator, the provider and the token it names. Never a value of a
  // secret, a token or a configuration: `detail` names fields and says what happened.
  const governanceLog = table(
    'governance_log',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
      action: text('action').notNull(),
      // 'success' for a change written in the same transaction; an effect no transaction reaches
      // writes an 'intent' first and then its 'success' or 'failure', pointing back with `intentId`.
      outcome: text('outcome').notNull(),
      intentId: text('intent_id'),
      // The actor's `id`, which never changes; the `externalId` is rotated by a revocation.
      actorId: text('actor_id'),
      // The table `actor_id` names: 'user', 'system_user' or 'token'. Null with no actor, as for a job.
      actorKind: text('actor_kind'),
      tenantId: text('tenant_id'),
      targetId: text('target_id'),
      detail: jsonb('detail'),
      requestId: text('request_id'),
      ip: text('ip')
    },
    (t) => [
      index('governance_log_occurred_idx').on(t.occurredAt),
      index('governance_log_tenant_idx').on(t.tenantId, t.occurredAt),
      index('governance_log_actor_idx').on(t.actorId, t.occurredAt),
      index('governance_log_action_idx').on(t.action, t.occurredAt)
    ]
  )

  // Settings of the container, one row per key. Written by an administrator of the plane that
  // owns the container, read on the requests that need them; never a secret.
  const setting = table('setting', {
    key: text('key').primaryKey(),
    value: jsonb('value').notNull(),
    updatedBy: text('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  })

  // Which notice each reader has seen (lib/util/notices.ts). `notice` is `<source>:<id>`, `reader`
  // the reader's `id`. `scope` tells a `user` ('tenant') from a `system_user` ('system'): both
  // kinds read in the control container of a deployment without tenants, as for `session.scope`.
  // A row whose notice is no longer current is deleted on the reader's next read.
  const noticeSeen = table(
    'notice_seen',
    {
      notice: text('notice').notNull(),
      reader: text('reader').notNull(),
      scope: text('scope').notNull().default('tenant'),
      seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow()
    },
    (t) => [primaryKey({ columns: [t.notice, t.reader, t.scope] })]
  )

  return { user, token, changeLog, migration, session, authFlow, externalIdentity, accessLog, governanceLog, setting, noticeSeen }
}

/** The registry and the platform's own identities. Control plane only, never in a container. */
export function registryTables(schemaName: string) {
  const table = tableFactory(schemaName)

  const tenant = table(
    'tenant',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      name: text('name').notNull(),
      slug: text('slug').notNull(),
      strategy: text('strategy').notNull(),
      engine: text('engine').notNull(),
      // The one field that says where the data is: schema name, database name, or file path.
      locator: text('locator').notNull(),
      config: jsonb('config').notNull().default({}),
      status: text('status').notNull().default('active'),
      // Mirrored from the container's own migration log, for reporting. Not the source of
      // truth: a tenant restored from a backup brings its version back with it.
      schemaVersion: text('schema_version'),
      // Where a `moved` tenant went, as the operator wrote it. Null for every other status.
      movedTo: text('moved_to'),
      ...stamps()
    },
    (t) => [
      // A `destroyed` row keeps its slug and locator for the history, and frees both: a tenant
      // restored from its package takes them again, under a new row and a new id.
      uniqueIndex('tenant_slug_uq').on(t.slug).where(sql`${t.status} <> 'destroyed'`),
      uniqueIndex('tenant_locator_uq').on(t.engine, t.locator).where(sql`${t.status} <> 'destroyed'`),
      index('tenant_status_idx').on(t.status)
    ]
  )

  const systemUser = table(
    'system_user',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      externalId: text('external_id').notNull().$defaultFn(uuidv7),
      email: text('email').notNull(),
      password: text('password').notNull(),
      blocked: boolean('blocked').notNull().default(false),
      blockedReason: text('blocked_reason'),
      blockedAt: timestamp('blocked_at', { withTimezone: true }),
      // System role codes only, all prefixed `system:` (docs/AUTHORIZATION_V5.md §3).
      roles: text('roles').array().notNull().default(sql`'{}'::text[]`),
      mfaEnabled: boolean('mfa_enabled').notNull().default(false),
      mfaSecret: text('mfa_secret'),
      mfaType: text('mfa_type'),
      mfaLastUsedCounter: integer('mfa_last_used_counter'),
      // An enrolment between its two requests: the secret and its deadline, encrypted together.
      mfaEnrolment: text('mfa_enrolment'),
      version: integer('version').notNull().default(1),
      ...stamps()
    },
    (t) => [
      uniqueIndex('system_user_email_uq').on(sql`lower(${t.email})`),
      uniqueIndex('system_user_external_id_uq').on(t.externalId)
    ]
  )
  sensitive(systemUser, 'password', 'mfaSecret', 'mfaEnrolment')

  const impersonation = table(
    'impersonation',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      systemUserId: text('system_user_id').notNull(),
      tenantId: text('tenant_id').notNull(),
      targetUserId: text('target_user_id').notNull(),
      // Required: an impersonation without a stated reason is refused, because the reason is
      // what makes the record worth keeping.
      reason: text('reason').notNull(),
      ip: text('ip'),
      userAgent: text('user_agent'),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
      revokedAt: timestamp('revoked_at', { withTimezone: true })
    },
    (t) => [index('impersonation_tenant_idx').on(t.tenantId, t.createdAt), index('impersonation_actor_idx').on(t.systemUserId)]
  )

  const destructionRequest = table(
    'destruction_request',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      tenantId: text('tenant_id').notNull(),
      systemUserId: text('system_user_id').notNull(),
      // Only the hash: the one-time token is shown once and never stored.
      tokenHash: text('token_hash').notNull(),
      preview: jsonb('preview').notNull(),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
      consumedAt: timestamp('consumed_at', { withTimezone: true }),
      exportRef: text('export_ref'),
      // The emailed code of an operator without MFA, as an HMAC keyed by the token: without the
      // token, which is never stored, a leaked row does not give the code away.
      codeHash: text('code_hash'),
      codeAttempts: integer('code_attempts').notNull().default(0)
    },
    (t) => [index('destruction_tenant_idx').on(t.tenantId), index('destruction_expires_idx').on(t.expiresAt)]
  )
  sensitive(destructionRequest, 'tokenHash', 'codeHash')

  // A tenant's own identity provider. Here and never in `tenant.config`, which is
  // serialized to whoever reads the tenant. The client secret is ciphertext, the rest is not
  // secret. Deleted for real, not soft-deleted: a key must be reusable after a removal.
  const identityProvider = table(
    'identity_provider',
    {
      id: text('id').primaryKey().$defaultFn(uuidv7),
      tenantId: text('tenant_id').notNull(),
      key: text('key').notNull(),
      type: text('type').notNull().default('oidc'),
      status: text('status').notNull().default('active'),
      config: jsonb('config').notNull().default({}),
      secretEnc: text('secret_enc'),
      createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
    },
    (t) => [uniqueIndex('identity_provider_tenant_key_uq').on(t.tenantId, t.key)]
  )
  sensitive(identityProvider, 'secretEnc')

  return { tenant, systemUser, impersonation, destructionRequest, identityProvider }
}

export type AppTables = ReturnType<typeof appTables>
export type RegistryTables = ReturnType<typeof registryTables>
