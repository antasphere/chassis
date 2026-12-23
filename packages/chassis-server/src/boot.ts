import { migrationStatus, runMigrations, type MigrationStatus } from '@antasphere/chassis-db/migrate';
import type { DbHandle } from '@antasphere/chassis-db';
import { and, count, eq, isNull } from 'drizzle-orm';
import type { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { z } from 'zod';
import { APIError } from 'better-auth/api';
import { AccountDeletionService, LastOwnerError } from './accounts/index.js';
import { ErasureLog, StorageErasureLog, type ErasureRecord } from './accounts/index.js';
import { createApiApp } from './api/create-api.js';
import { buildPepperRegistry } from './apikeys/index.js';
import { ApiKeyService } from './apikeys/index.js';
import { createApp } from './app.js';
import { hubSubjectResolver } from './entitlements/hub-subject.js';
import { AuditService } from './audit/index.js';
import { createEmailDriver, emailAssetsAt, setEmailAssets } from './email/index.js';
import {
  buildChangeEmailConfirmEmail,
  buildOtpEmail,
  buildPasswordResetEmail,
  buildVerifyEmailEmail
} from './email/index.js';
import { hubConfig, parseEnv, type ToolEnv } from './env.js';
import { createAuth, mcpResourceUrl, type AccountEvent } from './identity/index.js';
import type { Auth } from './identity/better-auth.js';
import { HUB_SSO_CONNECT_SCOPE, HubSsoService } from './identity/index.js';
import { HubGrantService } from './identity/index.js';
import { HubLogoutService } from './identity/index.js';
import { hubApiResource, HubUserClient } from './identity/index.js';
import { buildHubScopes, HubRequests } from './identity/index.js';
import { DEFAULT_FEDERATION_DIALS, HubOrgReconciler, type HubFederationDials } from './identity/index.js';
import { pruneOversized } from './identity/hub-reconcile.js';
import { createToolProjects, resolveProjectTeams } from './projects/index.js';
import { OauthJwtVerifier } from './identity/index.js';
import { carryOauthRowsOver, preflightSigningKey } from './identity/index.js';
import { mcpRoutes } from './mcp/index.js';
import { wellKnownRoutes } from './routes/index.js';
import { instanceSettings, user as userTable, workspaceMembers, workspaces } from '@antasphere/chassis-db';
import { DIRECT_UPLOAD_STAGING_PREFIX, FileService } from './files/index.js';
import {
  createJobs,
  DEFAULT_USAGE_RETRY,
  ensureRuntimeTables,
  PgBossUsageSink,
  type JobDeclaration,
  type UsageRetry
} from './jobs/index.js';
import {
  assertToolEntitlements,
  describeHubClockSkew,
  EMPTY_TOOL_ENTITLEMENTS,
  EntitlementProfiles,
  hubClockSkewMs,
  HubCreditCheck,
  HubMachineToken,
  HubUsagePoster
} from './entitlements/index.js';
import { createLogger, type Logger } from './logger.js';
import { createStorageDriver, supportsDirectUpload, type StorageDriver } from './storage/index.js';
import {
  createRateLimiters,
  ensureRateLimitTable,
  makeClientIp,
  rateLimit,
  rateLimitStoreOf
} from './middleware/index.js';
import { hstsValue } from './middleware/index.js';
import { createMetrics } from './observability/index.js';
import { createOtel } from './observability/index.js';
import { bindEditionSeams } from './platform/index.js';
import { AllowAllEntitlements } from './platform/index.js';
import { EventBus } from './platform/index.js';
import { buildWebhookCatalog, FleetOrigins, WebhookService, webhookJobs } from './webhooks/index.js';
import {
  buildConnectionCatalog,
  connectionDoor,
  connectionJobs,
  ConnectionService,
  SiblingCalls,
  SiblingConnector,
  asksConnectScope,
  buildSiblingDeclarations
} from './connections/index.js';
import { docsSourceAtBoot, docsSourceRoutes } from './docs-source/index.js';
import { bindMembershipRemoval } from './members/removal.js';
import { LocalIdentityProvider } from './platform/index.js';
import { createRegistry } from './platform/index.js';
import { NoopUsageSink } from './platform/index.js';
import { WorkspaceService } from './platform/index.js';
import { clearGeneratedSetupToken, resolveAuthSecret, resolveSetupToken } from './util/index.js';
import { createRuntimeState } from './util/index.js';
import { closeOnUncaughtException } from './state.js';
import {
  assertToolCopy,
  assertToolIdentity,
  type BootOverrides,
  type BootResult,
  type PlatformCore,
  type ServiceCore,
  type ToolDefinition
} from './tool-definition.js';

/**
 * The boot sequence, in its locked order: env → logger → db probe → secret →
 * migrations under advisory lock → app assembly → ready.
 */
export async function bootPlatform<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  TBuckets extends string,
  TEvents,
  TToolOverrides
>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>,
  source: NodeJS.ProcessEnv = process.env,
  overrides: BootOverrides<TToolOverrides> = {}
): Promise<BootResult<TEnvShape, TDomain, TEvents>> {
  // A boot that throws closes, newest first, everything it had opened
  // (PRDCT-6532): the pools, pg-boss, the fleet reader's timer, the tracer,
  // its entry in the uncaught-exception handler. A function host retries a
  // failed cold start at the next request, and each retry must start from
  // nothing left behind. A step that already closed something before its
  // throw (the named refusals end the pool) is closed again harmlessly.
  const opened: Array<() => unknown> = [];
  try {
    return await assemblePlatform(tool, source, overrides, opened);
  } catch (err) {
    for (const close of opened.reverse()) {
      try {
        await close();
      } catch {
        // already closed, or closing failed: the boot's own error is the one to report
      }
    }
    throw err;
  }
}

async function assemblePlatform<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  TBuckets extends string,
  TEvents,
  TToolOverrides
>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>,
  source: NodeJS.ProcessEnv,
  overrides: BootOverrides<TToolOverrides>,
  opened: Array<() => unknown>
): Promise<BootResult<TEnvShape, TDomain, TEvents>> {
  const { env, logger, lockUrl } = prepare(tool, source);
  const state = createRuntimeState();

  logger.info({ serviceRole: env.SERVICE_ROLE, nodeEnv: env.NODE_ENV }, 'booting');

  state.reason = 'connecting to database';
  const db = openDb(tool, env.DATABASE_URL, env, source, logger);
  opened.push(() => db.pool.end());
  // The last resort: an exception nothing caught closes this replica's
  // surface (503 service_closed, as a refused tombstone does) instead of
  // ending the process with every request in flight; UNCAUGHT_EXCEPTION=exit
  // ends the process instead, for a host that starts a fresh one (PRDCT-6525).
  opened.push(
    closeOnUncaughtException(state, logger, {
      mode: env.UNCAUGHT_EXCEPTION,
      ...(overrides.uncaughtExit ? { exit: overrides.uncaughtExit } : {})
    })
  );
  await db.pool.query('SELECT 1');
  logger.info('database reachable');

  const authSecret = await resolveAuthSecret(env.AUTH_SECRET, env.DATA_DIR, logger);

  const migrationsFolder = tool.runtime.findMigrationsDir();
  let migrationsPending = false;
  /** The migration-stage reason /readyz must keep reporting (later stages overwrite state.reason). */
  let readinessRefusal: string | null = null;
  // Hash-based status FIRST, on every boot (OPS-6, PRDCT-1357): a database
  // carrying migrations this image does not ship was migrated by a NEWER
  // image — a rollback / `:next` behind `:latest`. drizzle's migrator would
  // happily consider it up to date (it compares timestamps), and a
  // count-based status called it "current". Refuse readiness instead: the
  // schema is ahead of the code, and the newer version's share links and
  // rows are exactly what the older code would corrupt.
  const preStatus = await migrationStatus({ connectionString: lockUrl, migrationsFolder });
  if (preStatus.downgrade) {
    migrationsPending = true;
    state.reason =
      `database is AHEAD of this image: ${preStatus.unknownApplied} applied migration(s) this ` +
      `version does not ship (a downgrade, or edited migration files) — deploy the version that applied them`;
    readinessRefusal = state.reason;
    logger.error({ status: preStatus }, 'refusing readiness: ' + state.reason);
  } else if (env.AUTO_MIGRATE) {
    state.reason = 'applying migrations';
    await runMigrations({
      connectionString: lockUrl,
      migrationsFolder,
      log: (msg) => logger.info({ scope: 'migrate' }, msg)
    });
  } else {
    const status = preStatus;
    migrationsPending = status.pending;
    if (status.pending) {
      state.reason = `migrations pending (${status.applied}/${status.onDisk} applied) and AUTO_MIGRATE=false`;
      readinessRefusal = state.reason;
      logger.error({ status }, 'refusing readiness: run migrations manually or set AUTO_MIGRATE=true');
      // The process stays up (healthz green) but /readyz keeps failing.
    } else {
      logger.info({ status }, 'migrations current (AUTO_MIGRATE=false)');
    }
  }

  // R7 edition-flip guard (internal/federation.md): EDITION selects the identity
  // binding, so flipping it under an already-set-up instance silently changes
  // who can log in and where workspace ownership is asserted. Setup stamps
  // the instance's edition; a boot whose env EDITION differs refuses to start
  // unless the operator explicitly acknowledges with EDITION_CHANGE_ALLOWED=true
  // (which re-stamps and proceeds). A fresh database (no instance row yet)
  // boots under any edition — cloud instances start from a fresh DB. The
  // stamp is compared whenever it is READABLE — including while migrations
  // are pending (readiness is red then, but the API still serves, so a
  // skipped guard would be one whole mis-bound boot). Only a schema that
  // predates the stamp column (migration 0020, AUTO_MIGRATE=false) has no
  // stamp to compare; the first migrated boot enforces the guard.
  let stampedEdition: string | undefined;
  try {
    const [instanceRow] = await db.db
      .select({ edition: instanceSettings.edition })
      .from(instanceSettings)
      .limit(1);
    stampedEdition = instanceRow?.edition;
  } catch (cause) {
    if (!migrationsPending) throw cause;
    // Pending migrations + unreadable stamp: the edition column (or the
    // table) is not migrated in yet on this database — nothing to compare.
  }
  if (stampedEdition !== undefined && stampedEdition !== env.EDITION) {
    if (!env.EDITION_CHANGE_ALLOWED) {
      const message =
        `refusing to boot: EDITION=${env.EDITION} but this instance was set up as ` +
        `'${stampedEdition}'. An edition flip on a populated instance changes identity ` +
        `semantics for existing users and workspaces. If this is intentional, set ` +
        `EDITION_CHANGE_ALLOWED=true for ONE boot to re-stamp it (internal/federation.md).`;
      logger.error({ stamped: stampedEdition, env: env.EDITION }, message);
      await db.pool.end(); // clean refusal — no leaked pool for the caller
      throw new Error(message);
    }
    // Pre-flight (EDIT-1/3/4, PRDCT-1356): the acknowledgement alone is not
    // enough — a flip that migrates nothing leaves the cloud enforcement
    // model not applying to pre-flip data, so the flip is REFUSED unless the
    // instance is already in the shape the target edition requires.
    const refuseFlip = async (reason: string) => {
      const message =
        `refusing the edition flip '${stampedEdition}' → '${env.EDITION}' (EDITION_CHANGE_ALLOWED=true): ` +
        reason;
      logger.error({ stamped: stampedEdition, env: env.EDITION }, message);
      await db.pool.end();
      throw new Error(message);
    };
    if (stampedEdition === 'cloud' && env.EDITION === 'oss') {
      // The reverse flip would leave every hub-minted session, OAuth grant
      // and hub-origin membership behind as unrevocable LOCAL credentials
      // (EDIT-4). Rebuild from a fresh database instead.
      await refuseFlip(
        'a cloud instance cannot be flipped back to oss — hub-minted credentials would become ' +
          'unrevocable local ones (internal/federation.md). Set up a fresh oss instance and restore data into it.'
      );
    }
    if (env.EDITION === 'cloud') {
      const [legacy] = await db.db
        .select({ n: count() })
        .from(workspaces)
        .where(isNull(workspaces.centralAccountId));
      if ((legacy?.n ?? 0) > 0) {
        // EDIT-1: a workspace without a hub projection is outside every
        // hub gate (HubLiveGate returns ok before any hub read) — the whole
        // cloud enforcement model would never apply to it.
        await refuseFlip(
          `${legacy?.n} workspace(s) carry no hub projection (central_account_id IS NULL). ` +
            'Project each one at the hub (or delete it) before flipping — cloud enforcement cannot cover an unprojected workspace.'
        );
      }
      const [unverified] = await db.db
        .select({ n: count() })
        .from(userTable)
        .where(eq(userTable.emailVerified, false));
      if ((unverified?.n ?? 0) > 0) {
        // EDIT-3: hub-only login links the trusted provider onto a VERIFIED
        // local email only; every unverified user would be locked out.
        await refuseFlip(
          `${unverified?.n} user(s) have an unverified email and would be locked out under hub-only login. ` +
            'Have them verify (or remove them) before flipping.'
        );
      }
    }
    await db.db.update(instanceSettings).set({ edition: env.EDITION });
    logger.warn(
      { from: stampedEdition, to: env.EDITION },
      'edition re-stamped (EDITION_CHANGE_ALLOWED=true) — unset the flag again after this boot'
    );
  } else if (env.EDITION_CHANGE_ALLOWED) {
    // A leftover acknowledgement must never rot silently: while the flag
    // stays set, the guard above is disarmed — any future EDITION change
    // would re-stamp without refusing. Say so on every boot.
    logger.warn(
      'EDITION_CHANGE_ALLOWED=true but no edition change is pending — unset it: while it stays ' +
        'set, the R7 edition-flip guard is disarmed and a future EDITION change re-stamps ' +
        'without refusal (internal/federation.md)'
    );
  }

  // One-workspace mode (WORKSPACE_MODE=single, PRDCT-6525): an instance that
  // already holds several workspaces cannot be one, so the boot refuses it,
  // as the edition-flip guard refuses (the pool closed, a throw). None (before
  // setup) or one boots. Read once migrations are applied; a schema still
  // pending has no workspaces table to count, and refuses readiness anyway.
  if (env.WORKSPACE_MODE === 'single') {
    let held = 0;
    try {
      const [row] = await db.db.select({ n: count() }).from(workspaces);
      held = row?.n ?? 0;
    } catch (cause) {
      if (!migrationsPending) throw cause;
    }
    if (held > 1) {
      const message =
        `refusing to boot: WORKSPACE_MODE=single but this instance holds ${held} workspaces. ` +
        'Set WORKSPACE_MODE=multi, or remove workspaces until one remains.';
      logger.error({ workspaces: held }, message);
      await db.pool.end();
      throw new Error(message);
    }
  }

  // The first-boot claim credential (PRDCT-1347): SETUP_TOKEN, or a token
  // generated into the data volume while the instance is unclaimed. A boot
  // that cannot read the stamp (pending migrations, pre-stamp schema) is
  // treated as unclaimed — generating a token an already-set-up instance
  // never needs is harmless; skipping it on an unclaimed one is the hole.
  const setupToken = await resolveSetupToken(
    env.SETUP_TOKEN,
    env.DATA_DIR,
    stampedEdition !== undefined,
    logger
  );

  // OAuth signing-key preflight (ADR 023): one decrypt of the key the jwt
  // plugin would sign with. A rotated AUTH_SECRET leaves the stored JWKS
  // private key undecryptable and — with no rotationInterval — never
  // replaced, so every token mint would 500 while authorize still 302s.
  // Refuse to boot instead, with the remedies in the message. Skipped only
  // while migrations are pending (the jwks table may not exist yet, and the
  // instance already refuses readiness in that state).
  if (!migrationsPending) {
    state.reason = 'verifying OAuth signing key';
    const preflight = await preflightSigningKey(db.db, authSecret);
    if (!preflight.ok) {
      logger.fatal({ kid: preflight.kid }, preflight.reason);
      // Fail-fast means clean-fast: release the pool this boot opened so the
      // refusing process (and the integration test that pins it) never
      // strands an open connection.
      await db.pool.end().catch(() => {});
      throw new Error('OAuth signing-key preflight failed — see the preceding log line');
    }
  }

  // Email first: whether it delivers decides whether email-OTP login,
  // self-serve password reset, and self-serve email change exist.
  const email = overrides.email ?? createEmailDriver(env, logger);
  // the mails' band and mark are served from the dashboard's static folder
  setEmailAssets(emailAssetsAt(env.PUBLIC_BASE_URL));

  // Audit is built before auth so credential events on Better-Auth-native
  // routes (password reset/change) can be recorded through it.
  const audit = new AuditService(db.db, logger);

  /**
   * Best-effort audit for a Better-Auth credential event. Credential events
   * are USER-level, so the row lands in every workspace the user is an
   * ACTIVE member of (ADR 014) — each workspace's trail records its own
   * members' password/2FA changes, and a workspace the user was deactivated
   * from records nothing; a single-workspace instance gets exactly one row,
   * as before.
   */
  const auditAccountEvent = async (event: AccountEvent, userId: string) => {
    const rows = await db.db
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.isActive, true)));
    for (const row of rows) {
      await audit.write({
        workspaceId: row.workspaceId,
        principal: { userId, via: 'session' },
        action: `user.${event}`,
        resourceType: 'user',
        resourceId: userId
      });
    }
  };

  // Account deletion: shared by the self-service /delete-user hooks below
  // and the admin DELETE /members/{id} route. No storage dep — files are
  // workspace data and survive the delete (ADR 006). The connection string
  // feeds the dedicated advisory-lock clients that serialize last-owner
  // removals (the migration-lock pattern).
  //
  // ERASURE_LOG_STORE=storage (PRDCT-6525) keeps the record in the storage
  // driver's bucket, so the driver is BUILT here, before the record, in that
  // mode only: its construction does no I/O (an S3 client object, or a path
  // join for the local driver), and its probe stays where it was, below. The
  // default (`data-dir`) builds nothing earlier than before.
  const earlyStorage = env.ERASURE_LOG_STORE === 'storage' ? createStorageDriver(env) : null;
  const erasureLog: ErasureRecord = earlyStorage
    ? new StorageErasureLog(earlyStorage, env.DATA_DIR, logger, authSecret)
    : new ErasureLog(env.DATA_DIR, logger, authSecret);
  const accountDeletion = new AccountDeletionService(db.db, audit, logger, lockUrl, erasureLog);

  // The event bus exists before auth so identity-layer hooks can publish:
  // `user.created` fires from Better Auth's databaseHooks.user.create.after,
  // covering EVERY account entrance by construction (setup, invitation
  // accept, collaborator claim, future SSO JIT) — never from individual
  // call sites.
  const events = new EventBus<TEvents>(logger);

  // The cloud edition's hub SSO binding (internal/federation.md): constructed
  // iff EDITION=cloud — hubConfig() is the single switch, so an oss boot
  // provably instantiates no SSO surface. Everything hub-SSO hangs off this
  // one object: the genericOAuth provider inside createAuth, the per-login
  // projection after-hook, and the login-scope wrap around the auth mount.
  const hub = hubConfig(env);
  // THE seam constant: the RFC 8707 `resource` for BOTH the SSO code
  // exchange and every refresh — `<hub>/mcp`, so the tokens the tool holds
  // are HUB-audienced and callable at hub /api/v1 as the user. Flipping it
  // to null (if the hub ever accepts opaque tokens) is this one line.
  const hubTokenResource = hub ? hubApiResource(hub.issuerUrl) : null;
  // The sibling connect scope (PRDCT-3774) is asked of the hub ONLY by a tool
  // that declares a sibling connection source: a tool without one asks the
  // hub nothing new, and the constant HUB_SSO_SCOPES stays pure.
  // The siblings slot (PRDCT-4393) asks for the same scope: the call buys the same connect token.
  const siblingDeclarations = buildSiblingDeclarations(tool.siblings);
  const declaresSibling = asksConnectScope(siblingDeclarations, tool.connections?.sources ?? []);
  // The hub scopes slot (PRDCT-6096): what the tool itself asks beside the
  // fixed list, checked here so a wrong declaration stops the boot. A tool
  // that declares none adds nothing to the authorize request.
  const hubScopes = buildHubScopes(tool.hubScopes);
  const hubSso = hub
    ? new HubSsoService({
        db: db.db,
        logger,
        issuerUrl: hub.issuerUrl,
        clientId: hub.clientId,
        clientSecret: hub.clientSecret,
        // Own resource URL — always derived from PUBLIC_BASE_URL, never
        // configured. Pins H3 connect tokens only; login tokens are
        // hub-audienced via tokenResource.
        resourceUrl: mcpResourceUrl(env.PUBLIC_BASE_URL),
        tokenResource: hubTokenResource,
        publicBaseUrl: env.PUBLIC_BASE_URL,
        extraScopes: [...(declaresSibling ? [HUB_SSO_CONNECT_SCOPE] : []), ...hubScopes]
      })
    : undefined;

  // ONE source for the never-trusted origins: Better Auth here, the cross-site
  // guard of the API app below.
  const untrustedOrigins = tool.api.untrustedOrigins?.(env) ?? [];

  // Identity + seams: local defaults, swappable at this one point.
  // The product's name and footer line in the four mails Better Auth sends (the fifth, the invitation, is api/invitations.ts).
  const brand = { name: tool.identity.displayName, tagline: tool.copy.mail.tagline };
  const auth = createAuth({
    db: db.db,
    env,
    authSecret,
    // The tool's values for the two generic-by-parameter points of the
    // identity module: the published OAuth scope list (order included) and
    // the origins that are never trusted (e.g. a tool's viewer origin,
    // where author-controlled script runs, PRDCT-1352). None = nothing installed.
    oauthScopes: tool.scopes.oauth,
    untrustedOrigins,
    hubSso,
    // Demo sign-in (the demo pass spec): the redeem endpoint's deps, only while the switch is on.
    ...(env.DEMO_SIGN_IN
      ? { demoPass: { db: db.db, emailDomains: env.DEMO_SIGN_IN_EMAIL_DOMAINS, audit } }
      : {}),
    onAccountEvent: auditAccountEvent,
    onUserCreated: (user) =>
      events.chassisView().emit('user.created', { userId: user.id, email: user.email }),
    beforeUserDelete: async (userId) => {
      try {
        await accountDeletion.beforeUserDelete(userId);
      } catch (cause) {
        // Better Auth turns APIError into the route's 400 response.
        if (cause instanceof LastOwnerError) {
          throw new APIError('BAD_REQUEST', { message: cause.message });
        }
        throw cause;
      }
    },
    afterUserDelete: (user) => accountDeletion.afterUserDelete(user),
    ...(email.delivers
      ? {
          sendOtp: async ({ email: to, otp, type }: { email: string; otp: string; type: string }) => {
            const msg = buildOtpEmail({ brand, otp, type });
            await email.send({ to, ...msg });
          },
          sendResetPassword: async ({ email: to, url }: { email: string; url: string; token: string }) => {
            // Better Auth builds `url` as the API callback that 302s to the
            // dashboard reset page with ?token — mail it verbatim.
            const msg = buildPasswordResetEmail({
              brand,
              resetUrl: url,
              expiresAt: new Date(Date.now() + 3600_000)
            });
            await email.send({ to, ...msg });
          },
          // Two-leg email change, leg 1 (verified users only): confirmation
          // to the OLD address. Mail Better Auth's `url` verbatim.
          sendChangeEmailConfirmation: async ({
            email: to,
            newEmail,
            url
          }: {
            email: string;
            newEmail: string;
            url: string;
            token: string;
          }) => {
            const msg = buildChangeEmailConfirmEmail({
              brand,
              newEmail,
              confirmUrl: url,
              expiresAt: new Date(Date.now() + 3600_000)
            });
            await email.send({ to, ...msg });
          },
          // Final leg of every email change: verification to the NEW address.
          sendVerificationEmail: async ({
            email: to,
            url
          }: {
            email: string;
            url: string;
            token: string;
          }) => {
            const msg = buildVerifyEmailEmail({
              brand,
              verifyUrl: url,
              expiresAt: new Date(Date.now() + 3600_000)
            });
            await email.send({ to, ...msg });
          }
        }
      : {})
  });

  // The connected apps' rows Better Auth 1.6 wrote, said in 1.7's words
  // (identity/oauth-rows-carry-over.ts). Skipped while migrations are pending:
  // the columns may not exist, and the instance refuses readiness then anyway.
  if (!migrationsPending) await carryOauthRowsOver(db.db, mcpResourceUrl(env.PUBLIC_BASE_URL), logger);

  // OPS-3 (PRDCT-1357): replay the erasure tombstone before the app serves.
  // A restore from an older dump brings erased users back; the tombstone
  // (kept outside the dump, carried forward by restore.sh) says who must
  // stay gone. Runs through the same Better Auth cascade every GDPR surface
  // uses (memberships, sessions, accounts go with the user) and lands an
  // instance-level audit row per replay. Skipped while migrations are
  // pending (the tables may not exist; readiness is red anyway).
  //
  // PRDCT-1809: the replay runs under EVERY last-owner guard the subject is
  // subject to (the same locks + re-check the HTTP surfaces use; the 0009
  // trigger backstops), so a sole-owner subject is refused BEFORE any row is
  // touched — Better Auth's cascade drops the account rows before the user
  // row, and an unguarded refusal left a half-erased owner. A refused
  // tombstone is a FAIL-CLOSED verdict: the subject asked to be forgotten
  // and the product cannot decide who inherits their workspace, so the boot
  // audits the refusal, keeps /readyz red with the reason, and CLOSES the
  // service surface (state.closed → 503 everywhere but the probes) until an
  // operator promotes another owner and restarts (docs/operations/
  // backup-restore.md "Erasures hold across a restore"). Readiness alone is
  // not a closure: the API keeps serving under a red /readyz.
  if (!migrationsPending) {
    state.reason = 'replaying erasure tombstones';
    const authCtx = await auth.$context;
    const { replayed, refused } = await erasureLog.replay(
      async (userId) => {
        const [row] = await db.db
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.id, userId))
          .limit(1);
        return row !== undefined;
      },
      (userId) =>
        accountDeletion.withAllLastOwnerGuards(userId, async () => {
          await authCtx.internalAdapter.deleteUser(userId);
          await authCtx.internalAdapter.deleteUserSessions(userId);
        })
    );
    for (const userId of replayed) {
      await audit.write({
        workspaceId: null,
        principal: null, // → actorVia 'system'
        action: 'user.erasure_replayed',
        resourceType: 'user',
        resourceId: userId,
        metadata: { reason: 'tombstoned user present after boot (restore from an older backup)' }
      });
    }
    for (const r of refused) {
      const lastOwner = r.cause instanceof LastOwnerError;
      await audit.write({
        workspaceId: null,
        principal: null, // → actorVia 'system'
        action: 'user.erasure_replay_refused',
        resourceType: 'user',
        resourceId: r.userId,
        metadata: {
          reason: lastOwner
            ? 'tombstoned user is the last active owner of a workspace; the instance refuses to serve until another owner is promoted'
            : 'tombstoned user could not be re-erased; the instance refuses to serve',
          erasedAt: r.erasedAt
        }
      });
    }
    if (refused.length > 0) {
      // The public reason stays COARSE: /readyz is unauthenticated and the
      // subject asked to be forgotten, so their id lives in the log line and
      // the audit row only. The remedy names the cause the operator faces.
      const lastOwner = refused.filter((r) => r.cause instanceof LastOwnerError).length;
      const other = refused.length - lastOwner;
      const remedy = [
        lastOwner > 0
          ? `${lastOwner} subject(s) present again after a restore as the last active owner of a workspace — promote another member to owner, then restart`
          : null,
        other > 0
          ? `${other} re-erasure(s) failed — see the container log, fix the cause, then restart`
          : null
      ]
        .filter((s): s is string => s !== null)
        .join('; ');
      state.reason =
        `refusing to serve: ${refused.length} erasure tombstone(s) could not be replayed: ${remedy} ` +
        '(docs/operations/backup-restore.md, audit action user.erasure_replay_refused)';
      readinessRefusal = state.reason;
      state.closed = state.reason;
      logger.error(
        { refused: refused.map((r) => ({ userId: r.userId, lastOwner: r.cause instanceof LastOwnerError })) },
        state.reason
      );
    }
  }

  // Outbound webhooks (PRDCT-3482): the catalog checked, the service built
  // BEFORE the job runtime (its four queues are declared to it like a tool's
  // own) and attached to it right after; a tool's `services` slot receives
  // the emitter, the API app the service, the bus the chassis's own events.
  const webhookCatalog = buildWebhookCatalog(tool.webhooks);
  // The fleet (PRDCT-3772): the origins of the hub's registry tools, read
  // once here (bounded, never fatal: a hub that does not answer leaves the
  // list empty and opens nothing) and refreshed hourly; the policy reads the
  // live list, so the guard never holds a stale copy. An oss boot has none.
  const fleetOrigins = hub
    ? new FleetOrigins({ issuerUrl: hub.issuerUrl, logger, dials: overrides.fleetOriginsDials })
    : null;
  // HUB_FLEET_READ=lazy (PRDCT-6525): the read starts and the boot goes on,
  // so a cold start never waits on the hub; every reader that decides on the
  // list (the webhook policy's three checks, the sibling connect and call)
  // awaits the first read through `fleetRead` instead.
  const lazyFleet = env.HUB_FLEET_READ === 'lazy';
  if (fleetOrigins) {
    if (lazyFleet) void fleetOrigins.refresh();
    else await fleetOrigins.refresh();
    fleetOrigins.start({ isDraining: () => state.draining });
    opened.push(() => fleetOrigins.stop());
  }
  const fleetRead = fleetOrigins && lazyFleet ? () => fleetOrigins.whenRead() : undefined;
  const webhooks = new WebhookService({
    db: db.db,
    logger,
    authSecret,
    identity: tool.identity,
    version: tool.runtime.version,
    policy: {
      allowPrivateNetworks: env.WEBHOOKS_ALLOW_PRIVATE_NETWORKS,
      httpsOnly: env.EDITION === 'cloud',
      ...(fleetOrigins ? { fleetOrigins: () => fleetOrigins.get() } : {})
    },
    email,
    brand: { name: tool.identity.displayName, tagline: tool.copy.mail.tagline },
    publicBaseUrl: env.PUBLIC_BASE_URL,
    catalog: webhookCatalog,
    dials: overrides.webhookDials,
    fetchOptions: overrides.webhookFetch,
    fleetRead
  });

  // The live user-scoped federation stack (cloud only, internal/federation.md):
  // each user's OWN hub grant (offline_access refresh token on the account
  // row) → as-the-user `GET /orgs` reads → the org reconciler that the
  // login pass, the live gate, and the unknown-workspace miss hook all
  // share. Constructed AFTER createAuth because the grant encrypts tokens
  // with Better Auth's own key material ((await auth.$context).secretConfig
  // — equal to authSecret under our string-secret config; the fallback
  // keeps the read total if a future Better Auth reshapes the context).
  const hubDials: HubFederationDials = { ...DEFAULT_FEDERATION_DIALS, ...overrides.hubDials };
  const hubGrant = hub
    ? new HubGrantService({
        db: db.db,
        issuerUrl: hub.issuerUrl,
        clientId: hub.clientId,
        clientSecret: hub.clientSecret,
        tokenResource: hubTokenResource,
        key: async () =>
          ((await auth.$context) as unknown as { secretConfig?: string }).secretConfig ?? authSecret,
        connectionString: lockUrl,
        logger,
        dials: {
          accessSkewMs: hubDials.accessSkewMs,
          tokenTimeoutMs: hubDials.tokenTimeoutMs,
          // The RFC 7662 probe rides the token-endpoint budget: same hub,
          // same hop, and it only runs after an unanswered presentation.
          introspectTimeoutMs: hubDials.tokenTimeoutMs,
          lockWatchdogMs: hubDials.lockWatchdogMs
        }
      })
    : undefined;
  // The grants of the people this replica saw in the last hour are renewed
  // in the background before they expire (PRDCT-3584), so a request never
  // waits on the hub's token endpoint when the sweep got there first. The
  // timer never holds the process open and pauses while draining.
  const grantSweep = hubGrant?.startSweep({ isDraining: () => state.draining });
  // A boot that fails after this point stops the timer (PRDCT-6532): a
  // function host retries a failed cold start, one timer per retry otherwise.
  if (grantSweep) opened.push(() => grantSweep.stop());
  // RP-initiated logout against the hub (SL-2, cloud only): builds the
  // end-session URL /sso/logout returns. Same key seam as the grant store
  // (it only decrypts if a future Better Auth starts encrypting id_tokens);
  // discovery fetches ride the tight orgs timeout dial.
  const hubLogout = hub
    ? new HubLogoutService({
        db: db.db,
        issuerUrl: hub.issuerUrl,
        publicBaseUrl: env.PUBLIC_BASE_URL,
        key: async () =>
          ((await auth.$context) as unknown as { secretConfig?: string }).secretConfig ?? authSecret,
        logger,
        discoveryTimeoutMs: hubDials.orgsTimeoutMs,
        // An expired stored id_token is never presented: the person's own grant renews one (PRDCT-6831).
        ...(hubGrant ? { renewIdentityToken: (userId: string) => hubGrant.renewIdentityToken(userId) } : {})
      })
    : undefined;
  // The ONE as-the-user hub client: the reconciler's GET /orgs reads and
  // POST /workspaces' organization creation both present the user's own
  // grant through it (never a second, hand-rolled token path).
  const hubUserClient =
    hub && hubGrant
      ? new HubUserClient({
          grant: hubGrant,
          issuerUrl: hub.issuerUrl,
          logger,
          timeoutMs: hubDials.orgsTimeoutMs,
          // A creation is one deliberate human act, not an identity-path
          // read: it rides the token-endpoint budget, not the tight one.
          createTimeoutMs: hubDials.tokenTimeoutMs,
          // So is a login, and its pass is fail-closed (PRDCT-3322): the
          // callback's /orgs read rides the same budget.
          loginTimeoutMs: hubDials.tokenTimeoutMs
        })
      : undefined;
  // The project teams slot (chassis 2.3.0), resolved ONCE: the reconciler, the
  // project routes and the services' `core.projects` all read this value.
  const projectTeams =
    overrides.projectTeams !== undefined
      ? resolveProjectTeams<unknown>(overrides.projectTeams, () => domainRef.current)
      : resolveProjectTeams(tool.projectTeams, () => domainRef.current);
  const hubReconciler =
    hub && hubGrant && hubUserClient
      ? new HubOrgReconciler({
          db: db.db,
          client: hubUserClient,
          audit,
          logger,
          dials: hubDials,
          projectTeams,
          onMembershipRemoval: bindMembershipRemoval(tool.membershipRemoval, { webhooks }),
          ...(overrides.hubNow ? { now: overrides.hubNow } : {})
        })
      : undefined;
  // The SSO login's fail-closed step 3 (assertLogin) runs THIS reconciler.
  if (hubSso && hubReconciler) hubSso.bindReconciler(hubReconciler);
  // The reconciler's CACHED pass (its TTL + retry throttle, so no caller can
  // hammer the hub), run by two callers: the unknown-workspace retry of all
  // three credential kinds (one pass + one re-lookup; the requested id is
  // ignored), and the zero-membership /me (the live gate never reaches a
  // principal-less session). undefined on oss.
  const cachedReconcile = hubReconciler
    ? async (userId: string) => {
        await hubReconciler.reconcile(userId);
      }
    : undefined;

  // Jobs: pg-boss (durable queue). The registry's UsageSink emits into it;
  // the worker side hands batches to the downstream sink (no-op locally).
  // A tool job may need a service built further down (the storage driver is
  // probed later); it reads the domain through this holder at RUN time (nightly).
  const domainRef: { current: TDomain | null } = { current: null };
  // The billing rail's tool → hub machine channel (the spec, §6), cloud
  // only: one client_credentials token on the instance's own hub client
  // (scope usage:write), shared by the usage poster (the queue's downstream)
  // and the entitlement profile reads. An oss boot constructs none of it.
  const hubMachineToken =
    hub && hubTokenResource
      ? new HubMachineToken({
          issuerUrl: hub.issuerUrl,
          clientId: hub.clientId,
          clientSecret: hub.clientSecret,
          resource: hubTokenResource,
          logger,
          timeoutMs: hubDials.tokenTimeoutMs
        })
      : undefined;
  const hubUsagePoster = hubMachineToken
    ? new HubUsagePoster({ issuerUrl: hub!.issuerUrl, token: hubMachineToken, logger })
    : undefined;
  // The usage queue's retry budget and its hold (PRDCT-2635): stated once,
  // shared by the sink that sends and the held queue that re-drives.
  const usageRetry: UsageRetry = { ...DEFAULT_USAGE_RETRY, ...overrides.usageRetry };
  // The connections (PRDCT-3773): the tool's declared sources checked once,
  // the service built before the job runtime (its purge joins the queues)
  // and before the services slot (a handler reads the domain lazily).
  const connectionCatalog = buildConnectionCatalog(tool.connections);
  // The sibling connect (PRDCT-3774) reads the hub as the person (the grant
  // service) and the fleet list for the sibling's address: both exist on a
  // cloud boot alone, so an oss instance answers `sibling_unavailable`.
  const siblingConnector =
    hub && hubGrant && fleetOrigins
      ? new SiblingConnector({
          grant: hubGrant,
          issuerUrl: hub.issuerUrl,
          fleet: fleetOrigins,
          fleetWait: fleetRead,
          logger,
          timeoutMs: hubDials.tokenTimeoutMs,
          fetchImpl: overrides.siblingFetch
        })
      : null;
  // The sibling call (PRDCT-4393): the same connector, opened to the tool's
  // services for the siblings it declared; an oss boot answers `not_on_hub`.
  const siblings = new SiblingCalls({
    declared: siblingDeclarations,
    connector: siblingConnector,
    centralAccountOf: async (workspaceId) => {
      const [row] = await db.db
        .select({ centralAccountId: workspaces.centralAccountId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
      return row?.centralAccountId ?? null;
    },
    logger
  });
  // The hub call (PRDCT-6096): the tool's services reach the hub's /api/v1
  // as a person through the ONE grant service above, never a second one; an
  // oss boot answers `not_on_hub`.
  const hubRequests = new HubRequests({
    scopes: hubScopes,
    hub: hub && hubGrant ? { grant: hubGrant, issuerUrl: hub.issuerUrl } : null,
    logger,
    // One deliberate act, awaited once: the token-endpoint budget, as the
    // organization creation rides it.
    timeoutMs: hubDials.tokenTimeoutMs,
    fetchImpl: overrides.hubRequestFetch
  });
  const connections = new ConnectionService<TDomain>({
    db: db.db,
    logger,
    authSecret,
    publicBaseUrl: env.PUBLIC_BASE_URL,
    catalog: connectionCatalog,
    getTool: () => domainRef.current,
    instanceName: tool.identity.displayName,
    sibling: siblingConnector,
    connectionString: lockUrl
  });
  const jobs = await createJobs(
    env,
    db.db,
    db.pool,
    logger,
    overrides.usageDownstream ?? hubUsagePoster ?? new NoopUsageSink(),
    auth,
    audit,
    jobDeclarations(tool, { env, db, logger, webhooks, connections, getTool: () => domainRef.current }),
    usageRetry,
    { lockUrl }
  );
  opened.push(() => jobs.stop());
  webhooks.attach(jobs.boss);
  webhooks.bindBus(events.chassisView());
  // The tool's billing-rail declarations (slot 22), asserted once here: a
  // route that meters an action the price book does not know, or a limit no
  // tier values, stops the boot naming the route.
  // The slot runs before `services`; an actor hook of an anonymous surface
  // reads the domain lazily through `getTool()` at request time (PRDCT-2634).
  const entitlements =
    tool.entitlements?.(env, { db: db.db, getTool: () => domainRef.current }) ?? EMPTY_TOOL_ENTITLEMENTS;
  assertToolEntitlements(entitlements);
  // The credit check at the hub (§7 steps 3 and 4), cloud only: the price
  // of a metered request against the organization's balance, before the
  // handler runs. Its metrics join /metrics beside the poster's.
  const hubCreditCheck =
    hub && hubMachineToken
      ? new HubCreditCheck({
          issuerUrl: hub.issuerUrl,
          token: hubMachineToken,
          logger,
          dials: overrides.entitlementCheckDials
        })
      : undefined;
  const entitlementCloud =
    hub && hubMachineToken && hubCreditCheck
      ? {
          profiles: new EntitlementProfiles({
            issuerUrl: hub.issuerUrl,
            token: hubMachineToken,
            logger,
            dials: overrides.entitlementDials
          }),
          // The upgrade link of a plan refusal when the hub's answer carries
          // no upgrade page of its own (an older hub): the hub root.
          upgradeUrl: hub.issuerUrl,
          credits: hubCreditCheck,
          // The reported user of an event is the HUB user (the SSO `sub` on
          // the account row), never the tool's local id; a user with no hub
          // link (the operator) reports null. Cached per user for five
          // minutes: an upload burst is one read, not one per event.
          hubSubject: hubSubjectResolver(db.db)
        }
      : undefined;

  // The clock check (PRDCT-2644), cloud only and off the boot's critical
  // path: the hub judges every usage event's date against ITS clock and the
  // poster against this instance's, so a clock more than five minutes ahead
  // of the hub's stamps events the hub would refuse and the poster cannot
  // see it. One read of the hub's Date header, a warning when they disagree
  // beyond the forward bound, nothing refused.
  if (hub) {
    void hubClockSkewMs(hub.issuerUrl).then((skewMs) => {
      if (skewMs === null) return;
      const sentence = describeHubClockSkew(skewMs);
      if (sentence) logger.warn({ skewMs }, `hub clock: ${sentence}`);
    });
  }

  // The edition split (internal/federation.md): the local defaults below are the
  // oss binding, passed through bindEditionSeams — the ONE place EDITION
  // decides what the registry gets. oss returns them untouched; cloud
  // rebinds the identity descriptor and wires the live principal gate off
  // the reconciler built above. Entitlements stay LOCAL on both editions.
  const seams = bindEditionSeams(
    hub,
    {
      identity: new LocalIdentityProvider(
        auth,
        db.db,
        Boolean(env.GOOGLE_CLIENT_ID),
        email.delivers,
        email.delivers, // self-serve password reset needs a delivering email driver
        email.delivers, // self-serve email change needs one too
        cachedReconcile
      ),
      entitlements: new AllowAllEntitlements({
        maxFileSizeMb: env.MAX_FILE_SIZE_MB,
        apiRequestsPerMinute: env.API_RATE_LIMIT_PER_MINUTE,
        apiRequestsBurstPerSecond: env.API_RATE_LIMIT_BURST
      }),
      usage: new PgBossUsageSink(jobs.boss, logger, usageRetry)
    },
    logger,
    { db: db.db, reconciler: hubReconciler }
  );
  const registry = createRegistry({
    identity: seams.identity,
    entitlements: seams.entitlements,
    usage: seams.usage,
    events,
    workspaces: new WorkspaceService(db.db, { single: env.WORKSPACE_MODE === 'single' })
  });

  // API-key pepper registry (ADR 008): version 1 is the AUTH_SECRET-derived
  // pepper; API_KEY_PEPPERS adds/pins versions so keys survive rotations.
  const pepperRegistry = buildPepperRegistry(authSecret, env.API_KEY_PEPPERS);
  if (env.API_KEY_PEPPERS !== undefined && !pepperRegistry.v1Pinned) {
    logger.warn(
      'API_KEY_PEPPERS is set but does not pin version 1 — version-1 API keys still ' +
        'depend on the live AUTH_SECRET; pin `1:<historical secret>` before rotating it ' +
        '(internal/security-runbooks.md).'
    );
  }
  const apiKeys = new ApiKeyService(db.db, pepperRegistry, tool.identity.apiKeyPrefix, cachedReconcile);
  // Storage: probed at boot — /readyz stays red on an unwritable volume.
  state.reason = 'probing storage';
  const storage = earlyStorage ?? createStorageDriver(env);
  await storage.healthcheck();
  logger.info({ driver: storage.name }, 'storage writable');
  const fileService = new FileService(db.db, storage, join(env.DATA_DIR, 'tmp'), logger);

  // The tool's domain services, built ONCE, here: after the storage probe
  // and BEFORE the rate limiters, which is where the first service a job
  // reads lazily was always built (a nightly purge firing during boot finds
  // it from this line on). A tool subscribes to the event bus inside this
  // call (no request can arrive before boot returns, so a subscription made
  // here precedes every emission).
  //
  // ONE step swapped sides in the move, and this is it. At base
  // (`apps/server/src/boot.ts@461db68`) the tool's services STRADDLED
  // `createRateLimiters`: the form and form-upload services were built before
  // it (and the purge cell filled), the collaborator service after it. Here
  // `createRateLimiters` runs after the whole `tool.services` slot. The one
  // consequence: a Redis connect failure from the limiters now surfaces after
  // the domain services exist rather than between them; what moved ahead of
  // the connect is the collaborator service's constructor, pure field
  // assignment with no I/O. The limiters are not put back first because the
  // job pollers are live from `createJobs` above, well before this line (at
  // base too): with the limiters first, the form-upload purge cell would be
  // empty during the limiter connect, where at base it was already filled,
  // and a purge job picked up in that window would run as a no-op and
  // complete. One slot cannot sit on both sides of the limiters; this side is
  // the unobservable one.
  const serviceCore: ServiceCore<TEnvShape, TEvents, TToolOverrides> = {
    db: db.db,
    env,
    logger,
    storage,
    fileService,
    pepperRegistry,
    email,
    events,
    authSecret,
    timers: jobs.timers,
    webhooks,
    connections: {
      connection: (workspaceId, source) => connections.get(workspaceId, source),
      secret: (workspaceId, source) => connections.secretOf(workspaceId, source),
      fields: (workspaceId, source) => connections.fieldsOf(workspaceId, source),
      setFields: (workspaceId, source, patch) => connections.setFieldsOf(workspaceId, source, patch),
      recordCheck: (workspaceId, source, ok, detail) =>
        connections.recordCheck(workspaceId, source, ok, detail)
    },
    siblings,
    hub: hubRequests,
    projects: createToolProjects({
      db: db.db,
      binding: projectTeams,
      logger,
      record: hubReconciler
        ? (workspaceId, report, by) => hubReconciler.recordBindings(workspaceId, report, by)
        : undefined
    }),
    overrides: overrides.tool
  };
  const domain = tool.services(serviceCore);
  domainRef.current = domain;

  // The app's pool: read only by RATE_LIMIT_STORE=postgres (PRDCT-6525).
  const limiters = await createRateLimiters<TBuckets>(env, logger, tool.rateLimiters, db.pool, opened);
  const core: PlatformCore<TEnvShape, TBuckets, TEvents, TToolOverrides> = { ...serviceCore, limiters };

  // OAuth-bearer verification: local JWKS (we minted the token) + live
  // membership re-check. One instance, shared by the API and /mcp gates.
  const oauthJwt = new OauthJwtVerifier(auth, db.db, env.PUBLIC_BASE_URL, cachedReconcile);

  const api = createApiApp({
    db: db.db,
    env,
    auth,
    registry,
    logger,
    apiKeys,
    audit,
    email,
    limiters,
    storage,
    fileService,
    oauthJwt,
    authSecret,
    setupToken,
    clearGeneratedSetupToken: () => clearGeneratedSetupToken(env.DATA_DIR),
    accountDeletion,
    tool,
    domain,
    untrustedOrigins,
    hubSso,
    // Cloud only: /sso/cli-connect stores the H3 offline grant through it.
    hubGrant,
    // Cloud only: /sso/logout builds the hub end-session leg through it.
    hubLogout,
    // Cloud only (internal/federation.md): the post-resolution LIVE hub gate —
    // reconcile-as-the-user + suspension/revocation/grant-death verdicts —
    // run by authContext on every authenticated request. undefined on oss.
    principalGate: seams.principalGate,
    entitlements,
    entitlementCloud,
    webhooks,
    connections,
    // Cloud only (PRDCT-2443): POST /workspaces creates the organization at
    // the hub AS THE CALLER, then forces their reconcile. undefined on oss —
    // the route creates locally there.
    workspaceCloud:
      hub && hubGrant && hubUserClient && hubReconciler
        ? {
            createOrg: overrides.hubCreateOrg ?? ((userId, name) => hubUserClient.createOrg(userId, name)),
            forceReconcile: (userId) => hubReconciler.forceReconcile(userId),
            hasHubLink: (userId) => hubGrant.hasStoredGrant(userId),
            manageUrl: hub.issuerUrl
          }
        : undefined,
    // The project teams slot, resolved (chassis 2.3.0). On cloud, `ensure`'s
    // second look forces the caller's own reconcile, at most once per person
    // per five seconds per replica: a project team made a moment ago at the
    // hub is mirrored before the answer, and a loop of misses cannot make the
    // tool call the hub in a loop.
    projectTeams,
    refreshCallerProjects: hubReconciler ? throttledRefresh(hubReconciler) : undefined,
    recordProjectBindings: hubReconciler
      ? (workspaceId, report, by) => hubReconciler.recordBindings(workspaceId, report, by)
      : undefined,
    // Cloud only: the refusal page's hint (/me.hubDenied), read from the
    // reconciler's memory of the last definitive hub list. undefined on oss.
    hubDeniedOrgs: hubReconciler ? (userId) => hubReconciler.deniedOrgs(userId) : undefined,
    // Cloud only: a person re-seated at the hub is re-admitted on a bare
    // zero-state read. undefined on oss.
    reconcileForZeroState: cachedReconcile
  });

  // The tool's public routes (e.g. a share-link viewer, Phase 4,
  // ADR 012): anonymous, mounted in app.ts's public-route slot.
  // The docs folder the image carries, read once (PRDCT-4098), and only when
  // the route is on: unset DOCS_SOURCE_TOKEN leaves the folder unread.
  const docsSource = await docsSourceAtBoot({
    token: env.DOCS_SOURCE_TOKEN,
    publicDir: tool.runtime.publicDir,
    override: env.DOCS_DIR,
    logger
  });

  const publicRoutes = tool.app?.publicRoutes?.({ ...core, overrides: undefined }, domain);

  // Observability: tracing (exporterless = zero phone-home) + Prometheus.
  const otel = await createOtel(env, logger, { serviceName: tool.identity.otelServiceName });
  opened.push(() => otel.shutdown());
  const metrics = createMetrics(db.db, jobs.boss);
  // The counters of the seams that talk to the hub join the app registry so
  // a degraded hub, dying grants, a rail that rejects everything or usage
  // held past its retry budget is visible on /metrics (the poster's are
  // cloud only: oss never builds one).
  for (const metric of [
    ...(hubReconciler?.promMetrics ?? []),
    ...(hubGrant?.promMetrics ?? []),
    ...(hubUsagePoster?.promMetrics ?? []),
    ...(hubCreditCheck?.promMetrics ?? []),
    ...jobs.promMetrics,
    ...webhooks.promMetrics
  ]) {
    metrics.registry.registerMetric(metric);
  }

  // MCP tools call the instance's own API in-process, forwarding the caller's
  // bearer — MCP is just another API client. The root app does not exist yet
  // at this point, so the fetcher closes over a holder filled right after
  // createApp (before any request can arrive).
  const rootApp: { current: Hono | null } = { current: null };
  let cachedName: string | null = null;
  const mcp = mcpRoutes({
    publicBaseUrl: env.PUBLIC_BASE_URL,
    version: env.APP_VERSION,
    fetchApi: async (path, init) => {
      if (!rootApp.current) throw new Error('mcp fetchApi called before app assembly');
      return rootApp.current.request(path, init);
    },
    // The /mcp transport gate resolves the credential with NO workspace
    // selector (default-org perspective): the per-tool-call `workspace`
    // argument is mapped to the header at the in-process /api/v1 re-entry,
    // where the real per-request selection happens.
    resolveOauthJwt: (token) => oauthJwt.resolve(token, null),
    resolveApiKey: (token) => apiKeys.resolve(token, null),
    isApiKeyToken: apiKeys.isToken,
    limiter: rateLimit(limiters.mcp, makeClientIp(env.TRUST_PROXY)),
    tool: { ...tool.mcp, hasConnections: connectionCatalog.sources.size > 0 },
    identity: tool.identity.mcp,
    instanceName: async () => {
      if (cachedName) return cachedName;
      const [row] = await db.db.select({ name: instanceSettings.name }).from(instanceSettings).limit(1);
      cachedName = row?.name ?? tool.identity.displayName;
      return cachedName;
    }
  });

  // The bucket's origin, while direct uploads are on: the dashboard's page
  // sends the bytes there, and its policy allows nothing but itself
  // otherwise. Read from a presigned address (signed locally, nothing is
  // sent), so it is exactly the origin the starts will answer.
  const cspConnectSrc = await directUploadOrigins(env, storage);
  const app = await createApp({
    logger,
    state,
    publicDir: tool.runtime.publicDir,
    displayName: tool.identity.displayName,
    api,
    mcp,
    wellKnown: wellKnownRoutes({ auth, publicBaseUrl: env.PUBLIC_BASE_URL, oauthScopes: tool.scopes.oauth }),
    publicRoutes,
    // The connections door (PRDCT-3773): only when the tool declares a source that takes deliveries.
    connectionDoor:
      connectionCatalog.sources.size > 0
        ? connectionDoor(connections, rateLimit(limiters.connectionDoor, makeClientIp(env.TRUST_PROXY)))
        : undefined,
    // The docs source (PRDCT-4098): always answers its own paths, the 404
    // unless DOCS_SOURCE_TOKEN is set (docs-source/index.ts, the three guards).
    docsSource: docsSourceRoutes(
      docsSource,
      { version: env.APP_VERSION, slug: tool.identity.slug },
      { token: env.DOCS_SOURCE_TOKEN, wall: rateLimit(limiters.docsSource, makeClientIp(env.TRUST_PROXY)) }
    ),
    metricsMiddleware: metrics.middleware,
    metricsRoutes: metrics.routes(env.METRICS_TOKEN),
    otelMiddleware: otel.middleware,
    // The boot probe above runs once. /readyz re-runs this one so a store
    // that goes away later (unmounted volume, wiped /data after a failed
    // restore, revoked S3 credentials) stops reporting ready.
    probeStorage: () => storage.healthcheck(),
    hsts: hstsValue(env),
    rootMiddleware: tool.app?.rootMiddleware?.(env),
    cspFrameSrc: tool.app?.cspFrameSrc?.(env) ?? [],
    cspImgSrc: tool.app?.cspImgSrc?.(env) ?? [],
    cspConnectSrc
  });
  rootApp.current = app;

  if (!migrationsPending && !readinessRefusal) {
    state.ready = true;
    state.reason = '';
  } else if (readinessRefusal) {
    // Keep the migration-stage verdict on /readyz, not the last probe's label.
    state.reason = readinessRefusal;
  }

  return {
    app,
    env,
    logger,
    state,
    db,
    auth,
    registry,
    jobs,
    email,
    otel,
    authSecret,
    webhooks,
    fleetOrigins,
    connections,
    siblings,
    hub: hubRequests,
    docsSource,
    tool: domain
  };
}

/** A variable present in the source with a non-blank value (the env schema reads a blank one as unset). */
function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

/** The first steps of a boot and of a release: the definition checked, the env parsed, the logger, the lock address. */
function prepare<TEnvShape extends z.ZodRawShape, TDomain, TBuckets extends string, TEvents, TToolOverrides>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>,
  source: NodeJS.ProcessEnv
): { env: ToolEnv<TEnvShape>; logger: Logger; lockUrl: string } {
  assertToolIdentity(tool.identity);
  assertToolCopy(tool.copy);
  const env = parseEnv<TEnvShape>(source, {
    version: tool.runtime.version,
    ...(tool.env ? { extension: tool.env } : {})
  });
  const logger = createLogger(env);
  // The address of whatever holds ONE server session (PRDCT-6525): the
  // session advisory locks (migrations, the job install, last-owner, hub
  // grant, connections). A transaction-mode pooler hands each transaction to
  // any server connection, so a session lock taken through it guards
  // nothing; DATABASE_DIRECT_URL goes around the pooler. Unset: the one
  // address serves both, as in 2.1.
  const lockUrl = env.DATABASE_DIRECT_URL ?? env.DATABASE_URL;
  return { env, logger, lockUrl };
}

/** The SHA-256 of no bytes, base64: what the origin probe's presign signs. */
const EMPTY_SHA256_BASE64 = '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=';

/**
 * The bucket origin a browser sends direct uploads to, or none while the
 * switch is off (the dashboard's policy is then the same as before, byte for
 * byte).
 */
export async function directUploadOrigins(
  env: { FILES_DIRECT_UPLOAD?: boolean | undefined },
  storage: StorageDriver
): Promise<string[]> {
  if (!env.FILES_DIRECT_UPLOAD || !supportsDirectUpload(storage)) return [];
  const { url } = await storage.presignPut(`${DIRECT_UPLOAD_STAGING_PREFIX}csp-origin`, {
    contentType: 'application/octet-stream',
    sizeBytes: 0,
    sha256Base64: EMPTY_SHA256_BASE64,
    expiresInSeconds: 1
  });
  return [new URL(url).origin];
}

/** The tool's pool and drizzle handle on `url`, sized and logged. */
function openDb<TEnvShape extends z.ZodRawShape, TDomain, TBuckets extends string, TEvents, TToolOverrides>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>,
  url: string,
  env: ToolEnv<TEnvShape>,
  source: NodeJS.ProcessEnv,
  logger: Logger
): DbHandle {
  const db = tool.db(url, { poolMax: env.DATABASE_POOL_MAX });
  // A tool's `db` written for 2.1 ignores the second argument: the size is
  // set on the built pool, which pg-pool reads at every checkout (`_isFull`,
  // pg-pool 3.14.0 index.js:120). Only when the variable is SET: a tool that
  // sizes its own pool and sets nothing keeps the size it chose.
  if (isSet(source.DATABASE_POOL_MAX) && db.pool.options.max !== env.DATABASE_POOL_MAX) {
    db.pool.options.max = env.DATABASE_POOL_MAX;
  }
  // createDb already survives an idle connection ended by the server (a
  // Postgres restart); this listener is only what makes it visible in the log.
  db.pool.on('error', (err) =>
    logger.warn(
      { err },
      'postgres ended an idle pooled connection; the pool opens a new one on the next query'
    )
  );
  // The checked-out case (PRDCT-3583): createDb keeps it from reaching the
  // process; this is what makes it visible, for as long as a client is out.
  const logCheckedOut = (err: Error) =>
    logger.error(
      { err },
      'postgres ended a checked-out connection; its query or transaction fails and the pool drops it'
    );
  db.pool.on('acquire', (client) => client.on('error', logCheckedOut));
  db.pool.on('release', (_err, client) => client.off('error', logCheckedOut));
  return db;
}

/**
 * Every job the runtime installs beside the chassis's own, in the one order
 * a boot and a release share: the webhooks' four queues, the connections'
 * purge, then the tool's `jobs` slot.
 */
function jobDeclarations<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  TBuckets extends string,
  TEvents,
  TToolOverrides
>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>,
  deps: {
    env: ToolEnv<TEnvShape>;
    db: DbHandle;
    logger: Logger;
    webhooks: WebhookService;
    connections: ConnectionService<TDomain>;
    getTool: () => TDomain | null;
  }
): JobDeclaration[] {
  const { env, db, logger, webhooks, connections, getTool } = deps;
  return [
    ...webhookJobs(webhooks, logger, env.WEBHOOK_DELIVERY_RETENTION_DAYS),
    ...connectionJobs(connections, logger, env.WEBHOOK_DELIVERY_RETENTION_DAYS),
    ...(tool.jobs?.({ env, db: db.db, logger, getTool }) ?? [])
  ];
}

/** What the release step did (docs/functions-profile-contract.md §4). */
export interface ReleaseReport {
  /** `applied`: how many migrations this run applied; `onDisk`: how many the image ships. */
  migrations: { applied: number; onDisk: number };
  /** Every queue installed, chassis and tool, in install order. */
  queues: string[];
  tookMs: number;
}

/** How many of the image's migrations the database has not applied. */
function pendingCount(status: MigrationStatus): number {
  return status.onDisk - (status.applied - status.unknownApplied);
}

/**
 * The handlers the release builds are never run (no poller, no `runDue`):
 * what only a handler reads stands here, and says so if anything ever reads it.
 */
const RELEASE_RUNS_NO_HANDLER = new Proxy(
  {},
  {
    get(_target, key) {
      throw new Error(`release: a job handler reached ${String(key)}, but the release step runs none`);
    }
  }
);

/**
 * The release step (PRDCT-6525): once per deploy, before traffic. With the
 * DIRECT address when set (`DATABASE_DIRECT_URL`), for everything it opens:
 * the migrations under their advisory lock, then the job runtime's install
 * exactly as a worker boot runs it (pg-boss's schema, every queue, schedule
 * and queue option, chassis and tool, in order, under the install lock),
 * then the runtime tables (`chassis_runtime`). It registers no poller,
 * builds no HTTP app, reads no hub, and closes pg-boss and every pool it
 * opened before it answers. `AUTO_MIGRATE` and `SERVICE_ROLE` are ignored.
 * Throws on any failure, a database ahead of the image included: the deploy
 * must stop.
 */
export async function releasePlatform<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  TBuckets extends string,
  TEvents,
  TToolOverrides
>(
  tool: ToolDefinition<TEnvShape, TDomain, TBuckets, TEvents, TToolOverrides>,
  source: NodeJS.ProcessEnv = process.env,
  overrides: BootOverrides<TToolOverrides> = {}
): Promise<ReleaseReport> {
  const started = Date.now();
  const { env, logger, lockUrl } = prepare(tool, source);
  logger.info('release: migrations, then the job runtime install');
  const db = openDb(tool, lockUrl, env, source, logger);
  let jobs: Awaited<ReturnType<typeof createJobs>> | undefined;
  try {
    const migrationsFolder = tool.runtime.findMigrationsDir();
    const before = await migrationStatus({ connectionString: lockUrl, migrationsFolder });
    if (before.downgrade) {
      throw new Error(
        `release refused: the database is AHEAD of this image: ${before.unknownApplied} applied migration(s) ` +
          'this version does not ship (a downgrade, or edited migration files); deploy the version that applied them'
      );
    }
    await runMigrations({
      connectionString: lockUrl,
      migrationsFolder,
      log: (msg) => logger.info({ scope: 'migrate' }, msg)
    });
    const after = await migrationStatus({ connectionString: lockUrl, migrationsFolder });

    // What the declarations need, built and never started: the webhook and
    // connection services (their queues and options), the tool's slot. The
    // secret boxes they hold open nothing here; a key of the moment stands
    // in when AUTH_SECRET is unset, so the release writes nothing to DATA_DIR.
    const authSecret = env.AUTH_SECRET ?? randomBytes(32).toString('hex');
    const email = overrides.email ?? createEmailDriver(env, logger);
    const webhooks = new WebhookService({
      db: db.db,
      logger,
      authSecret,
      identity: tool.identity,
      version: tool.runtime.version,
      policy: {
        allowPrivateNetworks: env.WEBHOOKS_ALLOW_PRIVATE_NETWORKS,
        httpsOnly: env.EDITION === 'cloud'
      },
      email,
      brand: { name: tool.identity.displayName, tagline: tool.copy.mail.tagline },
      publicBaseUrl: env.PUBLIC_BASE_URL,
      catalog: buildWebhookCatalog(tool.webhooks),
      dials: overrides.webhookDials
    });
    const connections = new ConnectionService<TDomain>({
      db: db.db,
      logger,
      authSecret,
      publicBaseUrl: env.PUBLIC_BASE_URL,
      catalog: buildConnectionCatalog(tool.connections),
      getTool: () => null,
      instanceName: tool.identity.displayName,
      sibling: null,
      connectionString: lockUrl
    });
    jobs = await createJobs(
      // pg-boss on the direct address too: the release is one process, once.
      { ...env, DATABASE_URL: lockUrl },
      db.db,
      db.pool,
      logger,
      new NoopUsageSink(),
      RELEASE_RUNS_NO_HANDLER as Auth,
      new AuditService(db.db, logger),
      jobDeclarations(tool, { env, db, logger, webhooks, connections, getTool: () => null }),
      { ...DEFAULT_USAGE_RETRY, ...overrides.usageRetry },
      { lockUrl, mode: 'release' }
    );
    await ensureRuntimeTables(db.pool);
    // The shared rate-limit counters' table, when this instance counts in
    // Postgres (RATE_LIMIT_STORE=postgres): created here, before traffic, so
    // no cold start has to.
    if (rateLimitStoreOf(env) === 'postgres') await ensureRateLimitTable(db.pool);

    const report: ReleaseReport = {
      migrations: { applied: pendingCount(before) - pendingCount(after), onDisk: after.onDisk },
      queues: [...jobs.queues],
      tookMs: Date.now() - started
    };
    logger.info({ release: report }, 'release: done');
    return report;
  } finally {
    await jobs?.stop().catch((err: unknown) => logger.warn({ err }, 'release: pg-boss did not stop cleanly'));
    await db.pool.end().catch(() => {});
  }
}

/**
 * `ensure`'s second look (chassis 2.3.0): one forced pass of the caller's own
 * reconcile, at most once per person per five seconds on this replica, and
 * with it the organization's whole team list, read again at most once per
 * second per organization (`orgTeamsEnsureFloorMs`). The pass itself never
 * throws (it answers its outcome); a caller inside the window gets no pass
 * and reads the rows the last one left.
 */
function throttledRefresh(reconciler: HubOrgReconciler): (userId: string) => Promise<void> {
  const last = new Map<string, number>();
  const WINDOW_MS = 5_000;
  return async (userId) => {
    const now = Date.now();
    const at = last.get(userId);
    if (at !== undefined && now - at < WINDOW_MS) return;
    pruneOversized(last, (value) => now - value >= WINDOW_MS);
    last.set(userId, now);
    // The organization's whole team list too, whatever its window says: the
    // team may have been made a moment ago with nobody seated in it, and an
    // owner's own seats would never carry it.
    await reconciler.forceReconcile(userId, undefined, { freshOrgTeams: true });
  };
}
