import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core';
import { account, user } from './auth-schema.js';

// Better Auth owns the shape of user/session/account/verification (generated
// via @better-auth/cli, snapshot-checked in CI); everything below is domain.
export * from './auth-schema.js';

/**
 * Singleton instance row. Exactly one row (id = 'instance') exists after
 * first-boot setup; its presence is what makes POST /api/v1/setup return 410.
 * Inserted by the setup endpoint with ON CONFLICT DO NOTHING so concurrent
 * setup calls cannot both win.
 */
export const instanceSettings = pgTable('instance_settings', {
  id: text('id').primaryKey(), // always 'instance'
  instanceId: text('instance_id').notNull(), // ULID minted at setup; used in usage events + discovery
  name: text('name').notNull(),
  setupCompletedAt: timestamp('setup_completed_at', { withTimezone: true }).notNull().defaultNow(),
  schemaVersion: integer('schema_version').notNull().default(1),
  telemetryEnabled: boolean('telemetry_enabled').notNull().default(false),
  /**
   * The EDITION this instance was set up as (R7 boot guard,
   * internal/federation.md). Boot refuses an env EDITION that differs unless
   * EDITION_CHANGE_ALLOWED=true re-stamps it — an edition flip under
   * existing users/workspaces silently changes identity semantics. The
   * default covers pre-column rows honestly: everything so far is oss.
   */
  edition: text('edition').notNull().default('oss'),
  /**
   * The user setup minted as the instance operator (CLOUD-3, PRDCT-1356).
   * On cloud the operator holds NO membership (every cloud workspace is a
   * hub projection), which made them structurally an orphan: the purge
   * deleted the only local credential and the only break-glass identity.
   * A durable record here excludes them from the sweep by construction —
   * not by an env allowlist the operator may never have set. NULL on
   * instances set up before this column existed.
   */
  operatorUserId: text('operator_user_id')
});

/**
 * Multi-workspace schema AND runtime (ADR 014): setup creates the FIRST
 * workspace, the cloud edition creates later ones through the registry's
 * WorkspaceService, and every request is scoped to exactly ONE workspace —
 * the one named by the presented credential. Every domain table carries a
 * workspace_id and every read/write filters on the principal's.
 */
export const workspaceHubStatuses = ['active', 'suspended'] as const;
export type WorkspaceHubStatus = (typeof workspaceHubStatuses)[number];

export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    // Central-rail seam: a projected workspace names the ONE hub org it
    // mirrors (cloud edition SSO, internal/federation.md); NULL = locally owned.
    centralAccountId: text('central_account_id'),
    /**
     * The hub-asserted org status, materialized locally so suspension is
     * readable inside the resolvers (visible-but-blocked). Written ONLY by
     * the cloud edition's hub reconcile; local workspaces and every oss row
     * stay 'active' forever.
     */
    hubStatus: text('hub_status', { enum: workspaceHubStatuses }).notNull().default('active'),
    /**
     * The workspace's look (PRDCT-2439 made it per workspace, in the browser;
     * the settings pass of 2026-09-19 made it a fact of the workspace): one
     * of the brand's theme keys and one pattern key of its library, as the
     * dashboard names them. NULL = the dashboard's default for this
     * workspace (the paper theme, a form dealt from the id). Validated as
     * short slugs server-side; the dashboard falls back to its defaults on
     * a key it does not know, so a retired theme never breaks a workspace.
     */
    lookTheme: text('look_theme'),
    lookPattern: text('look_pattern'),
    /** 0..1: how much of the field's gradient shows, how much grain sits on it. NULL = the brand's constant. */
    lookField: doublePrecision('look_field'),
    lookGrain: doublePrecision('look_grain'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    // A hub org projects into AT MOST ONE workspace (migration 0021): two
    // concurrent first-logins into a fresh org race their inserts, and the
    // loser must land on the winner's row (ON CONFLICT + re-select in the
    // SSO projection) — never on a second projection of the same org.
    uniqueIndex('workspaces_central_account_uniq')
      .on(t.centralAccountId)
      .where(sql`${t.centralAccountId} IS NOT NULL`),
    check('workspaces_hub_status_check', sql`${t.hubStatus} IN ('active', 'suspended')`)
  ]
);

export const workspaceRoles = ['owner', 'admin', 'member'] as const;
export type WorkspaceRole = (typeof workspaceRoles)[number];

/**
 * Where a membership row came from — who its source of truth is (G2,
 * the cloud-binding plan §5). Pure data in Phase 1 (no enforcement):
 *
 *  - 'local': created by setup, workspace invitations, or admin surfaces —
 *    this instance owns it.
 *  - 'hub':   created/updated ONLY by the cloud edition's SSO JIT projection
 *    and re-asserted against the hub (Phase 3+); local surfaces never mint it.
 *  - 'guest': created by the collaborator claim path — an external party
 *    invited to ONE resource whose membership exists only because principal
 *    resolution requires one. Excluded from hub re-assertion; guest
 *    capability limits arrive in Phase 6.
 *
 * No backfill needed: pre-launch, no production data — the default covers
 * every existing row's honest origin.
 */
export const workspaceMemberOrigins = ['local', 'hub', 'guest'] as const;
export type WorkspaceMemberOrigin = (typeof workspaceMemberOrigins)[number];

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role', { enum: workspaceRoles }).notNull().default('member'),
    origin: text('origin', { enum: workspaceMemberOrigins }).notNull().default('local'),
    isActive: boolean('is_active').notNull().default(true),
    /**
     * The user's DEFAULT workspace marker (user-scoped credential model): a
     * request that names no workspace resolves here first, then falls back
     * to the deterministic oldest-active ordering. At most one row per user
     * (partial unique index). Nothing sets it locally yet — on cloud the hub
     * reconcile materializes the hub-level per-user default org into it; on
     * oss it stays false, so resolution is byte-identical to the pre-column
     * behavior.
     */
    isDefault: boolean('is_default').notNull().default(false),
    invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
  },
  (t) => [
    uniqueIndex('workspace_members_workspace_user_uniq').on(t.workspaceId, t.userId),
    index('workspace_members_user_idx').on(t.userId),
    // Serves the admin API's keyset pagination (workspace_id, created_at DESC, id DESC).
    index('workspace_members_workspace_created_id_idx').on(t.workspaceId, t.createdAt, t.id),
    // ONE default workspace per user, enforced by the database.
    uniqueIndex('workspace_members_user_default_uniq')
      .on(t.userId)
      .where(sql`${t.isDefault}`)
  ]
);

/**
 * Token-bearing invitations. Tokens are never stored — only their sha256 —
 * and the acceptance link always works without SMTP (copyable link).
 *
 * Two tokens per invitation, one row: `token_hash` is the admin-visible
 * copyable link (always returned by the create response), `email_token_hash`
 * is a SECOND token that appears ONLY in the invitation email. Accepting with
 * the emailed token proves control of the invited address (the admin never
 * saw it), so that accept path may honestly set `emailVerified`; accepting
 * with the copyable link proves nothing about the address. Nullable because
 * pre-existing invitations (and rows from products that disable the email
 * leg) have no emailed token.
 */
export const invitations = pgTable(
  'invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role', { enum: workspaceRoles }).notNull().default('member'),
    tokenHash: text('token_hash').notNull(),
    emailTokenHash: text('email_token_hash'),
    invitedBy: text('invited_by')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('invitations_token_hash_uniq').on(t.tokenHash),
    uniqueIndex('invitations_email_token_hash_uniq').on(t.emailTokenHash),
    // Serves the admin API's keyset pagination (workspace_id, created_at DESC, id DESC).
    index('invitations_workspace_created_id_idx').on(t.workspaceId, t.createdAt, t.id),
    index('invitations_email_idx').on(t.email)
  ]
);

/**
 * Demo passes (the demo pass spec, section 3): a link an owner mints so that
 * ONE member of the workspace is signed in without a password, for a
 * demonstration. Only while DEMO_SIGN_IN is on, on the self-hosted edition.
 * The secret is sign-in-equivalent, so it is stored nowhere: `secret_hash`
 * is its sha256 hex, looked up through the unique index at redeem, the same
 * shape as the invitation tokens. A pass is revoked, never deleted by a
 * route; it goes with its workspace or its person.
 */
export const demoPasses = pgTable(
  'demo_passes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The person the pass signs in. */
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** The page the link lands on (checked by isSafeDemoPath at mint). */
    targetPath: text('target_path').notNull().default('/'),
    secretHash: text('secret_hash').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    useCount: integer('use_count').notNull().default(0)
  },
  (t) => [
    uniqueIndex('demo_passes_secret_hash_uniq').on(t.secretHash),
    // The owner's list: one workspace's passes, newest first.
    index('demo_passes_workspace_created_idx').on(t.workspaceId, t.createdAt)
  ]
);

/**
 * One row per session a demo pass opened (`session_id` is the Better Auth
 * `session.id`). It is what marks the audit rows written under such a
 * session with `metadata.demoPassId`, so a workspace's trail tells what was
 * done through a demo link from what the person did themselves.
 */
export const demoPassSessions = pgTable('demo_pass_sessions', {
  sessionId: text('session_id').primaryKey(),
  passId: uuid('pass_id')
    .notNull()
    .references(() => demoPasses.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

/**
 * API keys: `<prefix>_<keyId8>_<secret>`. keyId gives O(1) indexed lookup;
 * the secret is stored as sha256(secret + server pepper) and compared in
 * constant time. Minted by sessions only — a key never mints a key.
 *
 * A key is a USER credential (user-scoped credential model): it acts as its
 * creator, and the target workspace is chosen per request (X-Workspace-Id /
 * the user's default) against the creator's LIVE memberships. `workspace_id`
 * is an OPTIONAL PIN, not the identity: NULL (the mint default) = the key
 * reaches any workspace its creator is an active member of; a value pins the
 * key to that ONE workspace forever (least privilege — and the grandfathered
 * behavior of every key minted before the model change, which stays exactly
 * as issued).
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    secretHash: text('secret_hash').notNull(),
    // Which pepper version hashed this key's secret (apps/server
    // apikeys/peppers.ts). Version 1 = the AUTH_SECRET-derived pepper that
    // hashed every key before versioning existed (hence the backfilling
    // default); higher versions come from API_KEY_PEPPERS. Resolution fails
    // closed on a version it cannot map.
    pepperVersion: smallint('pepper_version').notNull().default(1),
    name: text('name').notNull(),
    scopes: text('scopes').array().notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    // null = never expires; enforced at resolution, normalized to revoked_at
    // by the nightly sweep. Deliberately unindexed: the sweep seq-scans a
    // tiny table once a night, and the hot path rides api_keys_key_id_uniq.
    expiresAt: timestamp('expires_at', { withTimezone: true })
  },
  (t) => [
    uniqueIndex('api_keys_key_id_uniq').on(t.keyId),
    // Serves the admin API's keyset pagination (workspace_id, created_at DESC, id DESC).
    index('api_keys_workspace_created_id_idx').on(t.workspaceId, t.createdAt, t.id),
    // Serves the own-keys listing (keys are user credentials: created_by,
    // created_at DESC, id DESC).
    index('api_keys_created_by_created_id_idx').on(t.createdBy, t.createdAt, t.id)
  ]
);

/**
 * Idempotency-Key replay store for the non-idempotent create POSTs. One row
 * per (workspace, user, client key): claimed (insert-first) before the
 * handler runs, then filled with the response so a retried create replays
 * instead of double-creating. The body is stored AES-256-GCM encrypted
 * (see apps/server middleware/idempotency.ts) because these responses carry
 * one-shot secrets — the full API key, the invitation accept token, the
 * reset link — whose plaintext is deliberately never persisted anywhere
 * else. Rows live 24h; a nightly purge deletes expired ones.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    // Both null while the first request is in flight; filled best-effort
    // once the handler's 2xx response is known.
    responseStatus: integer('response_status'),
    responseBodyEnc: text('response_body_enc'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
  },
  (t) => [
    uniqueIndex('idempotency_keys_ws_user_key_uniq').on(t.workspaceId, t.userId, t.key),
    // Serves the nightly purge (expires_at range scan).
    index('idempotency_keys_expires_idx').on(t.expiresAt)
  ]
);

/**
 * One-time-use ledger for hub→tool exchange JWTs (`POST /sso/cli-connect`,
 * cloud edition only — internal/federation.md P5). The hub mints every 120 s
 * exchange token with a unique `jti`; consuming a token INSERTs its jti
 * here first, and the primary-key conflict IS the replay detection — a
 * replayed token inside its TTL loses the insert and is rejected before it
 * can mint a second key. Postgres-backed so the guard is MULTI-REPLICA
 * SAFE by construction (every replica races the same table), unlike any
 * in-memory set. Rows are inert once `expires_at` passes (the token itself
 * is expired then — the hub never re-mints a jti) and are swept
 * best-effort on later exchanges; the table stays tiny (rows live ~2 min,
 * arrivals are rate-limited), so the sweep needs no index.
 */
export const ssoConnectJtis = pgTable('sso_connect_jtis', {
  jti: text('jti').primaryKey(),
  /** The token's own `exp` — after this the row only documents history. */
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

/**
 * The hub-grant PRESENTATION marker (PRDCT-1370, internal/federation.md
 * "Ambiguous refresh outcomes"): written by HubGrantService immediately
 * BEFORE it presents a user's refresh token to the hub's token endpoint,
 * cleared once the hub's answer is known (a rotation, or a definitive
 * refusal). A row that survives therefore means "this exact token was
 * presented and its answer never arrived" — a client-side timeout, a lost
 * response, a socket reset after the hub committed. The hub rotates BEFORE
 * it answers and cannot roll back, so blindly re-presenting that token
 * would trip the hub's RFC 9700 reuse detection and tear down the user's
 * whole (client, user) grant family, the CLI grant included. With the
 * marker in place the next refresh PROBES the token through the hub's
 * RFC 7662 introspection endpoint first (read-only: it never rotates and
 * never tears down) and only presents a token the hub still calls active.
 *
 * Keyed by the `account` row (one hub link per user); `refresh_token` is
 * the ciphertext presented, so a browser re-login that re-seeds the row
 * mid-flight invalidates the marker by construction (the ciphertext no
 * longer matches). Postgres-backed so every replica sees it — the refresh
 * lock is cross-replica, and so must the memory of an unanswered
 * presentation be.
 */
export const hubGrantPresentations = pgTable('hub_grant_presentations', {
  accountId: text('account_id')
    .primaryKey()
    .references(() => account.id, { onDelete: 'cascade' }),
  /** The refresh-token CIPHERTEXT that was presented (matches account.refresh_token). */
  refreshToken: text('refresh_token').notNull(),
  presentedAt: timestamp('presented_at', { withTimezone: true }).notNull().defaultNow()
});

/**
 * TOOL-LOCAL first-run onboarding state (SL-6; written on the cloud
 * edition's SSO login path, read by /me). An APP domain table, not a
 * Better Auth column — no drift-guard involvement. The welcome-banner
 * decision reads ONLY this table and is RETRY-SAFE BY CONSTRUCTION:
 * `firstRunPending := NOT EXISTS (row WHERE dismissed_at IS NOT NULL)` —
 * the absence of a DISMISSAL means the welcome is still owed, so a
 * transiently-failed first-login insert self-heals on the next login and
 * only an explicit dismissal ever hides the banner. The hub's advisory
 * `tool_first_login` id_token claim is deliberately ignored for behavior
 * (the hub's user_tool_usage table stays the ECOSYSTEM analytics truth;
 * this table owns the banner). The deploy-time backfill migration inserts
 * DISMISSED rows for every pre-existing user — nobody gets a retroactive
 * welcome.
 */
export const userOnboarding = pgTable('user_onboarding', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  /** First observed login (informational; the banner keys on dismissed_at). */
  firstLoginAt: timestamp('first_login_at', { withTimezone: true }).notNull().defaultNow(),
  /** NULL = welcome still owed; set once by POST /me/onboarding/dismiss (or the backfill). */
  dismissedAt: timestamp('dismissed_at', { withTimezone: true })
});

/**
 * Audit log: who did what to which resource, when, with which credential.
 * Append-only; bigint identity keeps inserts cheap on the hot path.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    // NULL = INSTANCE-attributed: the event belongs to no workspace (ADR 014)
    // — e.g. the orphan-user purge, whose subjects have no workspace home.
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').references(() => user.id, { onDelete: 'set null' }),
    actorVia: text('actor_via', { enum: ['session', 'api_key', 'oauth', 'system'] }).notNull(),
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    requestId: text('request_id'),
    ip: text('ip'),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    index('audit_log_workspace_created_idx').on(t.workspaceId, t.createdAt),
    // Serves the admin API's keyset pagination (workspace_id, id DESC).
    index('audit_log_workspace_id_idx').on(t.workspaceId, t.id),
    // Serves the nightly retention purge (created_at range scan across all
    // workspaces); the workspace-leading index above cannot.
    index('audit_log_created_idx').on(t.createdAt)
  ]
);

/**
 * File metadata over the content-addressed StorageDriver. Rows are
 * workspace-scoped; blobs are stored once per (workspace, sha256).
 *
 * `created_by` is nullable with `set null` on user delete (migration 0008):
 * files are WORKSPACE data, not the uploader's personal data — deleting the
 * account anonymizes the uploader (like audit_log.actor_user_id) while the
 * file stays with the workspace (ADR 006).
 */
export const files = pgTable(
  'files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    contentType: text('content_type').notNull(),
    originalName: text('original_name').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true })
  },
  (t) => [
    uniqueIndex('files_workspace_sha_uniq').on(t.workspaceId, t.sha256),
    // Serves the admin API's keyset pagination (workspace_id, created_at DESC, id DESC).
    index('files_workspace_created_id_idx').on(t.workspaceId, t.createdAt, t.id)
  ]
);

/**
 * Proof of possession: every user who has PUSHED these exact bytes into the
 * workspace, not just the first one (SL-B1 / ADR 013 on the blob surface).
 *
 * `files` is content-addressed and unique per (workspace, sha256), so a
 * second uploader of identical bytes deduplicates onto the FIRST uploader's
 * row and `files.created_by` keeps naming that first uploader. Once blob
 * reads are per-resource authorized, that single column is no longer a truthful
 * answer to "may this principal see these bytes": a member who uploaded a
 * shared logo that another member had uploaded first would be locked out of
 * a blob they demonstrably hold — and their version commit, which must only
 * bind shas they may read, would be refused. This table records each
 * distinct uploader so possession survives deduplication.
 *
 * `on delete cascade` on both sides: attribution is personal data (it dies
 * with the account, like the anonymized `files.created_by`) and carries no
 * value once the file row is gone.
 */
export const fileUploaders = pgTable(
  'file_uploaders',
  {
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    primaryKey({ columns: [t.fileId, t.userId] }),
    // Serves the per-principal blob visibility probe (file_id + user_id is
    // the PK, so the lookup is the PK index; this one serves the reverse
    // "everything this user uploaded" direction the cascade delete walks).
    index('file_uploaders_user_idx').on(t.userId)
  ]
);

/**
 * A PROJECT is a subgroup of a workspace: a name, a description, members with
 * a role, and whatever the tool links to it through a table of ITS OWN. The
 * chassis owns the concept; it knows none of the tool's resources, and no
 * tool ever needs a column here: `metadata` is the opaque, owner-defined seam
 * (the same shape and size rules as the tool's own resource metadata).
 *
 * A project is ARCHIVED, never deleted: there is no delete route and no
 * `deleted_at`. `archived_at` takes it out of the default list and makes it
 * read-only; nothing cascades onto what is linked to it.
 */
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /**
     * The project's SLUG (chassis 2.3.0): the short name a command line and an
     * agent use in place of the id, lowercase words joined by single dashes,
     * unique in its workspace when set. NULL = a project nobody named. In a
     * hub-managed workspace it is also what ties the project to its PROJECT
     * TEAM at the hub: the team whose `project_key` equals it
     * (`projects/binding.ts`).
     */
    slug: text('slug'),
    /**
     * The hub id of the project team this project is BOUND to, or NULL. Set
     * and cleared by the binding alone (`projects/binding.ts`), never by a
     * route's body: a bound project holds one managed `project_teams` entry
     * for that team, and its slug follows the team's key. The id, not the
     * key, is what survives a rename at the hub.
     */
    hubTeamId: text('hub_team_id'),
    description: text('description'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    // Serves the keyset list (workspace_id, created_at DESC, id DESC).
    index('projects_workspace_created_id_idx').on(t.workspaceId, t.createdAt, t.id),
    // One project per slug in a workspace; a project without a slug is free.
    uniqueIndex('projects_workspace_slug_uniq')
      .on(t.workspaceId, t.slug)
      .where(sql`${t.slug} IS NOT NULL`),
    // One project per project team: a hub team binds to one project at most.
    uniqueIndex('projects_hub_team_uniq')
      .on(t.hubTeamId)
      .where(sql`${t.hubTeamId} IS NOT NULL`)
  ]
);

/**
 * The three project roles. A SECURITY vocabulary read by SQL predicates
 * (`projects/access.ts`), so a stray value must be impossible: text + CHECK,
 * never a free string.
 */
export const projectRoles = ['manager', 'editor', 'viewer'] as const;
export type ProjectRole = (typeof projectRoles)[number];

/**
 * One row per (project, person). **The grant rides on the workspace
 * membership and dies with it**: `member_id` references the
 * `workspace_members` row with ON DELETE CASCADE, so a removed member (a
 * local delete, or the hub reconcile sweeping a membership) loses every
 * project grant, and a later re-invite starts with none. The person and the
 * workspace are READ THROUGH that row, never copied beside it: a copy could
 * drift, and every predicate joins the membership anyway for its two live
 * facts (`is_active`, `origin <> 'guest'`).
 */
export const projectMembers = pgTable(
  'project_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => workspaceMembers.id, { onDelete: 'cascade' }),
    role: text('role', { enum: projectRoles }).notNull(),
    addedBy: text('added_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('project_members_project_member_uniq').on(t.projectId, t.memberId),
    // The reverse direction: "every project of this membership" (the list's
    // WHERE for a plain member, and the cascade's walk).
    index('project_members_member_idx').on(t.memberId),
    // Serves the members list's keyset pagination.
    index('project_members_project_created_id_idx').on(t.projectId, t.createdAt, t.id),
    check('project_members_role_check', sql`${t.role} IN ('manager', 'editor', 'viewer')`)
  ]
);

/**
 * Teams: named groups of the workspace's people, a concept of the chassis on
 * BOTH editions with the same tables, routes and screens; only the SOURCE
 * differs (Romain's rule of 27 September 2026, PRDCT-2813).
 *
 *  - On the self-hosted edition, and in a cloud-LOCAL workspace, a team is
 *    the tool's own: `hub_team_id` is NULL, owners and admins create, rename
 *    and delete it and seat members through `api/teams.ts`. Its slug is
 *    unique within the workspace (the partial index below).
 *  - In a hub-origin workspace (cloud) a team is the hub's, projected:
 *    `hub_team_id` carries the hub's team id (unique: a team belongs to one
 *    hub organization, so it projects into one workspace), and its slug and
 *    name follow the hub on drift. The reconciler (`identity/hub-reconcile.ts`)
 *    writes the organization's whole team list as the signed-in person reads
 *    it, and the person's own seats from `GET /orgs`; the routes refuse every
 *    local write there (`hub_managed`, the members' pattern). Its slug is
 *    unique at the hub, never re-checked here: two projections read at
 *    different moments may hold the same slug for an instant.
 *
 * A team is never a principal: it holds no credential and no role of its
 * own. What it does hold is a place on a project (`project_teams`, ADR 026),
 * which its members inherit through the one access rule.
 */
export const workspaceTeamKinds = ['team', 'project'] as const;
export type WorkspaceTeamKind = (typeof workspaceTeamKinds)[number];

export const workspaceTeams = pgTable(
  'workspace_teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The hub's team id for a projected team; NULL for the tool's own. */
    hubTeamId: text('hub_team_id'),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /**
     * The hub's KIND of the team (chassis 2.3.0): `project` for a project's
     * team, the one a project of the same key binds to; `team` for every
     * other, and for every team the tool owns. Written by the reconciler from
     * the hub's answer, and only when the hub sends it: a hub that predates
     * kinds leaves the stored value alone.
     */
    kind: text('kind', { enum: workspaceTeamKinds }).notNull().default('team'),
    /** The project's key at the hub, set if and only if `kind` is `project`. */
    projectKey: text('project_key'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('workspace_teams_hub_team_uniq').on(t.hubTeamId),
    // A local team's slug is unique in its workspace; a projected one is the hub's.
    uniqueIndex('workspace_teams_workspace_slug_local_uniq')
      .on(t.workspaceId, t.slug)
      .where(sql`${t.hubTeamId} IS NULL`),
    index('workspace_teams_workspace_idx').on(t.workspaceId),
    // The binding's lookup: "the project team of this key in this workspace".
    index('workspace_teams_workspace_project_key_idx')
      .on(t.workspaceId, t.projectKey)
      .where(sql`${t.projectKey} IS NOT NULL`),
    check('workspace_teams_kind_check', sql`${t.kind} IN ('team', 'project')`),
    // A key without the kind, or the kind without a key, is a row the binding could misread.
    check('workspace_teams_project_key_check', sql`(${t.kind} = 'project') = (${t.projectKey} IS NOT NULL)`)
  ]
);

/**
 * One row per (team, person): a seat. **The seat rides on the workspace
 * membership**, like a project grant: `member_id` references the
 * `workspace_members` row with ON DELETE CASCADE, so a team can only hold
 * its own workspace's people and a membership that goes takes every seat
 * with it. A deactivated membership keeps its seats (a pause; the access
 * predicates refuse it anyway); only an active one can be seated.
 *
 * On a local team the routes write the seats (an owner or admin, `added_by`
 * set). On a projected team the reconciler writes the PERSON's own seats as
 * the hub asserted them at their last pass, and deletes the seats of a team
 * the hub no longer lists for them; the hub sweep deletes the seats with the
 * membership it deactivates (a removal is a removal). A projected roster is
 * therefore the seats of the people who have signed in here, never the
 * hub's whole one.
 */
export const workspaceTeamMembers = pgTable(
  'workspace_team_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => workspaceTeams.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => workspaceMembers.id, { onDelete: 'cascade' }),
    addedBy: text('added_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('workspace_team_members_team_member_uniq').on(t.teamId, t.memberId),
    // "Every seat of this membership" (the sweep's and the pass's walk).
    index('workspace_team_members_member_idx').on(t.memberId)
  ]
);

/**
 * One row per (project, team): a team's place on a project, with a role, like
 * a person's (PRDCT-2794, ADR 026). Every active non-guest member of the
 * team holds the role through it, resolved live by the one access rule
 * (`projects/access.ts`), so a person seated after the grant reads the
 * project at once and a person unseated loses it at once; the effective role
 * is the highest of the person's direct grant and their teams' grants. Both
 * ends cascade: a deleted team, or an archived-then-deleted project, takes
 * the row. The same on both editions: on cloud the team is the hub's
 * projection, on self-hosted the tool's own.
 */
export const projectTeams = pgTable(
  'project_teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => workspaceTeams.id, { onDelete: 'cascade' }),
    role: text('role', { enum: projectRoles }).notNull(),
    addedBy: text('added_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('project_teams_project_team_uniq').on(t.projectId, t.teamId),
    // The reverse direction: "every project of this team" (the predicate's walk).
    index('project_teams_team_idx').on(t.teamId),
    // Serves the members list's keyset pagination (people and teams in one order).
    index('project_teams_project_created_id_idx').on(t.projectId, t.createdAt, t.id),
    check('project_teams_role_check', sql`${t.role} IN ('manager', 'editor', 'viewer')`)
  ]
);

/**
 * Outbound webhooks (PRDCT-3482): a URL a workspace registers to be told, by
 * a signed POST, when something happens to the tool's own subjects. One row
 * per endpoint, owned by its workspace (ON DELETE CASCADE: a deleted
 * workspace takes its endpoints and, through them, their deliveries).
 *
 *  - `events` lists what the endpoint subscribes to: an event type
 *    ('resource.created'), a family pattern ('resource.*') or everything
 *    ('*'). The tool declares the types; the chassis only matches them.
 *  - `filters` narrows the subscription by subject: a subject key mapped to
 *    a list of ids. The keys are ANDed, the ids within one key ORed; an empty
 *    object filters nothing.
 *  - `secret` is the signing secret, SEALED (AES-GCM under a key derived from
 *    the auth secret), never stored in plaintext. During a rotation the outgoing secret
 *    stays in `previous_secret`, sealed the same way, until
 *    `previous_secret_expires_at`, so a receiver can switch keys without a
 *    gap.
 *  - The failure streak (`consecutive_failures`, `first_failure_at`) drives
 *    the auto-disable: an endpoint that keeps failing is switched off
 *    (`enabled` false, `disabled_at` and `disabled_reason` set) rather than
 *    retried forever.
 *  - `last_delivery_at` / `last_delivery_status` are the endpoint's last
 *    outcome, for the list; the history itself is `webhook_deliveries`.
 */
export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    description: text('description').notNull().default(''),
    /** Event types or patterns: 'resource.created', 'resource.*', '*'. */
    events: text('events').array().notNull(),
    /** Subject key → ids; AND across keys, OR within one. */
    filters: jsonb('filters').$type<Record<string, string[]>>().notNull().default({}),
    enabled: boolean('enabled').notNull().default(true),
    /** The signing secret, sealed; never plaintext. */
    secret: text('secret').notNull(),
    /** The sealed previous secret, kept during a rotation's overlap. */
    previousSecret: text('previous_secret'),
    previousSecretExpiresAt: timestamp('previous_secret_expires_at', { withTimezone: true }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    // Set together by the auto-disable.
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    disabledReason: text('disabled_reason'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    /** When the current failure streak began; NULL while none runs. */
    firstFailureAt: timestamp('first_failure_at', { withTimezone: true }),
    lastDeliveryAt: timestamp('last_delivery_at', { withTimezone: true }),
    lastDeliveryStatus: text('last_delivery_status', { enum: ['delivered', 'failed'] })
  },
  (t) => [
    index('webhook_endpoints_workspace_idx').on(t.workspaceId),
    // Serves the endpoints list's keyset pagination.
    index('webhook_endpoints_workspace_created_id_idx').on(t.workspaceId, t.createdAt, t.id),
    check(
      'webhook_endpoints_last_status_check',
      sql`${t.lastDeliveryStatus} IS NULL OR ${t.lastDeliveryStatus} IN ('delivered', 'failed')`
    )
  ]
);

/**
 * The life of one delivery. A stray value must be impossible: text + CHECK,
 * never a free string.
 *
 *  - `pending`: queued, or waiting for its next attempt (`next_attempt_at`).
 *  - `delivered`: the receiver answered 2xx.
 *  - `failed`: the attempt was refused for good (the endpoint disabled or gone).
 *  - `held`: the retry budget ran out; the row waits on the held queue and
 *    comes back through the delivery queue every hour until the receiver
 *    takes it.
 */
export const webhookDeliveryStatuses = ['pending', 'delivered', 'failed', 'held'] as const;
export type WebhookDeliveryStatus = (typeof webhookDeliveryStatuses)[number];

/**
 * One row per (endpoint, event): the delivery and its attempts, kept for the
 * endpoint's history and for a redelivery. Both ends cascade: a deleted
 * endpoint or workspace takes its rows. `workspace_id` is a copy of the
 * endpoint's, kept on purpose so the lists and the nightly purge never join;
 * an endpoint never changes workspace, so the copy cannot drift.
 *
 * `event_id` is the event's own id, the same on every attempt and on a
 * redelivery: it is the receiver's dedupe key, never regenerated. `payload`
 * is the envelope as sent, without the attempt number, which is the row's
 * `attempt` and is stamped at each send. `last_status_code` and
 * `last_error` describe the latest attempt only.
 */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    endpointId: uuid('endpoint_id')
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status', { enum: webhookDeliveryStatuses }).notNull().default('pending'),
    attempt: integer('attempt').notNull().default(0),
    lastStatusCode: integer('last_status_code'),
    lastError: text('last_error'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    // Serves an endpoint's deliveries list (keyset pagination).
    index('webhook_deliveries_endpoint_created_id_idx').on(t.endpointId, t.createdAt, t.id),
    // Serves the nightly purge (created_at range scan).
    index('webhook_deliveries_created_idx').on(t.createdAt),
    check('webhook_deliveries_status_check', sql`${t.status} IN ('pending', 'delivered', 'failed', 'held')`)
  ]
);

/**
 * Connections (PRDCT-3773): one row per workspace and declared source, the
 * tool-neutral store of every inbound webhook source and outbound key a tool
 * holds. The secret or the key is SEALED (`secret-box.ts`, info
 * `chassis:connection`), never plaintext; the receiving URL's token is kept
 * as its SHA-256 only, so the URL is shown once. `fields` holds the values
 * of the fields the source declares (a folder, the inboxes), never a secret.
 */
export const connections = pgTable(
  'connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The declared source key (`meet`, `lemlist`). */
    source: text('source').notNull(),
    /** The sealed secret or key; null until set. */
    secretSealed: text('secret_sealed'),
    secretSetAt: timestamp('secret_set_at', { withTimezone: true }),
    secretSetBy: text('secret_set_by').references(() => user.id, { onDelete: 'set null' }),
    /** The receiving URL's token, SHA-256 hex (an inbound source); null until the URL is made. */
    tokenHash: text('token_hash'),
    urlMadeAt: timestamp('url_made_at', { withTimezone: true }),
    urlMadeBy: text('url_made_by').references(() => user.id, { onDelete: 'set null' }),
    fields: jsonb('fields').$type<Record<string, string | string[] | null>>().notNull().default({}),
    connectedBy: text('connected_by').references(() => user.id, { onDelete: 'set null' }),
    lastDeliveryAt: timestamp('last_delivery_at', { withTimezone: true }),
    lastDeliveryType: text('last_delivery_type'),
    lastDeliveryOutcome: text('last_delivery_outcome', { enum: ['processed', 'ignored', 'failed'] }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    checkOk: boolean('check_ok'),
    checkDetail: text('check_detail').notNull().default(''),
    /** The endpoint registered on a sibling tool as the person (PRDCT-3774); null otherwise. */
    siblingEndpointId: text('sibling_endpoint_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('connections_workspace_source_idx').on(t.workspaceId, t.source),
    uniqueIndex('connections_token_hash_idx').on(t.tokenHash),
    check(
      'connections_last_outcome_check',
      sql`${t.lastDeliveryOutcome} IS NULL OR ${t.lastDeliveryOutcome} IN ('processed', 'ignored', 'failed')`
    )
  ]
);

/**
 * The deliveries the door took, one row per (workspace, source, the sender's
 * delivery id): the dedupe key (a repeat answers 200 and writes nothing), and
 * the log the page and the CLI show. Purged like the webhook deliveries.
 */
export const connectionDeliveries = pgTable(
  'connection_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    /** The sender's own id of the delivery (the `webhook-id` header, Stripe's event id). */
    deliveryId: text('delivery_id').notNull(),
    type: text('type').notNull(),
    outcome: text('outcome', { enum: ['processed', 'ignored', 'failed'] }).notNull(),
    detail: text('detail'),
    error: text('error'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow()
  },
  (t) => [
    uniqueIndex('connection_deliveries_dedupe_idx').on(t.workspaceId, t.source, t.deliveryId),
    index('connection_deliveries_connection_received_id_idx').on(t.connectionId, t.receivedAt, t.id),
    index('connection_deliveries_received_idx').on(t.receivedAt),
    check('connection_deliveries_outcome_check', sql`${t.outcome} IN ('processed', 'ignored', 'failed')`)
  ]
);

export type InstanceSettings = typeof instanceSettings.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type Invitation = typeof invitations.$inferSelect;
export type DemoPassRow = typeof demoPasses.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;
export type AuditEntry = typeof auditLog.$inferSelect;
export type FileRow = typeof files.$inferSelect;
export type FileUploaderRow = typeof fileUploaders.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type ProjectMemberRow = typeof projectMembers.$inferSelect;
export type WorkspaceTeamRow = typeof workspaceTeams.$inferSelect;
export type WorkspaceTeamMemberRow = typeof workspaceTeamMembers.$inferSelect;
export type ProjectTeamRow = typeof projectTeams.$inferSelect;
export type WebhookEndpointRow = typeof webhookEndpoints.$inferSelect;
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;
export type ConnectionRow = typeof connections.$inferSelect;
export type ConnectionDeliveryRow = typeof connectionDeliveries.$inferSelect;
