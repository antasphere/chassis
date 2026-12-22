import type { Db, DbHandle } from '@antasphere/chassis-db';
import type {
  Connection,
  ConnectionFields,
  ToolIdentity,
  UsageDownstream
} from '@antasphere/chassis-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Hono, MiddlewareHandler, Context } from 'hono';
import type { RateLimiterAbstract } from 'rate-limiter-flexible';
import type { z } from 'zod';
import type { ExportEntriesFn } from './api/export.js';
import type { FileRouteDeps } from './api/files.js';
import type { ScopeRoutes } from './api/scope-routes.js';
import type { PepperRegistry } from './apikeys/peppers.js';
import type { AuditService } from './audit/service.js';
import type { EmailDriver } from './email/driver.js';
import type { ToolEntitlementDeclaration } from './entitlements/slot.js';
import type { CreditCheckDials } from './entitlements/check.js';
import type { EntitlementProfileDials } from './entitlements/profiles.js';
import type { UsageRetry } from './jobs/pgboss.js';
import type { EnvExtension, ToolEnv } from './env.js';
import type { FileService } from './files/service.js';
import type { Auth } from './identity/better-auth.js';
import type { HubFederationDials } from './identity/hub-reconcile.js';
import type { DemoSessionRefusedApiRoute } from './identity/demo-pass-rules.js';
import type { HubSsoService } from './identity/hub-sso.js';
import type { HubOrgCreator } from './identity/hub-user-client.js';
import type { ToolHub } from './identity/hub-request.js';
import type { JobDeclaration, Jobs } from './jobs/pgboss.js';
import type { Timers } from './jobs/timers.js';
import type { Logger } from './logger.js';
import type { MembershipRemovalHook } from './members/removal.js';
import type { McpToolDefinition } from './mcp/server.js';
import type { BucketDeclaration, ClientIpFn, RateLimiters } from './middleware/rate-limit.js';
import type { Otel } from './observability/otel.js';
import type { EventBus } from './platform/events.js';
import type {
  WebhookCatalogDeclaration,
  WebhookDials,
  WebhookEmitter,
  WebhookService
} from './webhooks/index.js';
import type { SafeFetchOptions } from './webhooks/safe-fetch.js';
import type { FleetOrigins, FleetOriginsDials } from './webhooks/fleet-origins.js';
import type { DocsSource } from './docs-source/index.js';
import type {
  ConnectionCatalogDeclaration,
  ConnectionService,
  SiblingDeclaration,
  ToolSiblings
} from './connections/index.js';
import type { PlatformRegistry } from './platform/registry.js';
import type { ProjectTeamsDeclaration, ToolProjects } from './projects/declaration.js';
import type { RuntimeState } from './state.js';
import type { StorageDriver } from './storage/driver.js';

/**
 * The tool definition: everything a product plugs into the chassis, as NAMED
 * SLOTS. The chassis owns the locked boot order (boot.ts), the locked
 * middleware and route registration order of the API app (api/create-api.ts)
 * and the mount order of the root app (app.ts); a tool never reorders
 * anything. Each positional hook below is invoked at one fixed place of those
 * sequences, named in its comment.
 */

/** A tool's bucket declarations: a tool bucket can never take a chassis bucket's name. */
export type ToolBuckets<TBuckets extends string> = {
  [K in TBuckets]: K extends keyof RateLimiters ? never : BucketDeclaration;
};

/** The limiters boot hands around: the chassis buckets plus the tool's own. */
export type ToolRateLimiters<TBuckets extends string> = RateLimiters & Record<TBuckets, RateLimiterAbstract>;

/**
 * What the `services` slot receives: the generic services that exist once the
 * storage is probed, before the rate limiters and the auth-dependent assembly.
 */
export interface ServiceCore<TEnvShape extends z.ZodRawShape, TEvents, TToolOverrides> {
  db: Db;
  env: ToolEnv<TEnvShape>;
  logger: Logger;
  storage: StorageDriver;
  fileService: FileService;
  pepperRegistry: PepperRegistry;
  email: EmailDriver;
  events: EventBus<TEvents>;
  authSecret: string;
  /** One-off timers on the queues the `jobs` slot declared (`jobs/timers.ts`): a service arms and withdraws them. */
  timers: Timers;
  /**
   * The outbound webhooks' emitter (PRDCT-3482): a service calls
   * `webhooks.emit(tx, …)` INSIDE the transaction of the write it reports,
   * with a type the tool's `webhooks` slot declared. Costs one lookup when
   * no endpoint of the workspace listens.
   */
  webhooks: WebhookEmitter;
  /**
   * The tool's own connections (PRDCT-3773): what a sync reads of a source
   * the tool declared, through the chassis's store and never a table of its
   * own: the key opened, the stored fields, and a check the tool made itself.
   */
  connections: ToolConnections;
  /**
   * The sibling call (PRDCT-4393): run requests on a sibling tool the
   * `siblings` slot declares, AS THE PERSON of the request being served (a
   * session, an API key or an OAuth bearer), with the person's own rights
   * there and nothing more. Every refusal is answered, never thrown; a local
   * instance answers `not_on_hub`, a call outside a request `no_person`.
   */
  siblings: ToolSiblings;
  /**
   * The hub call (PRDCT-6096): one request on the hub's `/api/v1` AS A PERSON
   * the service names by user id, with that person's own grant on this tool
   * (the scopes of the sign-in: the fixed list and the `hubScopes` slot).
   * Whatever the hub answers comes back as an answer, status and body; every
   * refusal is a value, never thrown: `not_on_hub` on a local instance,
   * `no_grant`, `dead`, `transient`.
   */
  hub: ToolHub;
  /**
   * The projects, for a tool that handles one in its own code (chassis
   * 2.3.0): resolve a reference (an id or a slug) to an id, and run the
   * binding to the hub's project teams after the tool wrote a slug itself.
   */
  projects: ToolProjects;
  /** The tool's own test seams (`BootOverrides.tool`); undefined in production. */
  overrides: TToolOverrides | undefined;
}

/** What a tool's services read and record of the connections the chassis stores for it. */
export interface ToolConnections {
  /** The source's state as the page reads it (connected, who set the key and when, the fields, the last check); never a secret. */
  connection(workspaceId: string, source: string): Promise<Connection>;
  /** The source's secret or key, opened; null when none is set or it no longer opens. */
  secret(workspaceId: string, source: string): Promise<string | null>;
  /** The stored fields of the source; empty when nothing is connected. */
  fields(workspaceId: string, source: string): Promise<ConnectionFields>;
  /** Store declared fields the tool learned or changed (a key absent keeps its value, null clears it). */
  setFields(workspaceId: string, source: string, patch: ConnectionFields): Promise<ConnectionFields>;
  /** A check the tool made (a sync's read of the source), kept as the card's last check. */
  recordCheck(workspaceId: string, source: string, ok: boolean, detail: string): Promise<void>;
}

/** The same, once the rate limiters exist: what the `publicRoutes` slot receives. */
export interface PlatformCore<
  TEnvShape extends z.ZodRawShape,
  TBuckets extends string,
  TEvents,
  TToolOverrides
> extends ServiceCore<TEnvShape, TEvents, TToolOverrides> {
  limiters: ToolRateLimiters<TBuckets>;
}

/** What the `jobs` slot receives. It runs BEFORE the services exist: the domain is read lazily. */
export interface JobsContext<TEnvShape extends z.ZodRawShape, TDomain> {
  env: ToolEnv<TEnvShape>;
  db: Db;
  logger: Logger;
  /** The `services` result, or null until that slot has run. Read it at RUN time, inside a handler. */
  getTool: () => TDomain | null;
}

/** What every positional hook of the API app receives. */
export interface ApiContext<TEnvShape extends z.ZodRawShape, TBuckets extends string, TEvents> {
  db: Db;
  env: ToolEnv<TEnvShape>;
  auth: Auth;
  registry: PlatformRegistry<TEvents>;
  logger: Logger;
  audit: AuditService;
  email: EmailDriver;
  limiters: ToolRateLimiters<TBuckets>;
  storage: StorageDriver;
  fileService: FileService;
  authSecret: string;
  /** Cloud presence switch (internal/federation.md): undefined on oss. */
  hubSso: HubSsoService | undefined;
}

/** The rate-limit hook also gets the client-identity function the chassis walls key on. */
export interface ApiRateLimitContext<
  TEnvShape extends z.ZodRawShape,
  TBuckets extends string,
  TEvents
> extends ApiContext<TEnvShape, TBuckets, TEvents> {
  clientIp: ClientIpFn;
}

/** The routes hook also gets the cached instance id for usage-event sources. */
export interface ApiRoutesContext<
  TEnvShape extends z.ZodRawShape,
  TBuckets extends string,
  TEvents
> extends ApiRateLimitContext<TEnvShape, TBuckets, TEvents> {
  instanceId: () => Promise<string>;
}

/** The answer of the body-limit slot for one path: no cap here, this cap, or (undefined) the 1 MiB default. */
/**
 * A body-size cap the tool declares for a path (PRDCT-2632): the ceiling in
 * bytes and the refusal it answers. The chassis builds the middleware from it
 * (hono's `bodyLimit`: a declared Content-Length over the cap is refused
 * before a byte is read, an undeclared body is counted and cut mid-stream),
 * and DEFERS the declared-size refusal on a route that declares a plan limit
 * so the entitlement gate judges the size first — a metered account meets
 * the plan refusal with its upgrade link, the cap answers only when the
 * plan allows the size. Declare the object ONCE (the slot's factory runs
 * once at boot; the middleware is built per object).
 */
export interface BodyCap {
  maxBytes: number;
  onError: (c: Context) => Response;
}
export type BodyLimitVerdict = 'exempt' | BodyCap | undefined;

/** The generic files surface's per-blob policy (SL-B1): the tool owns what references a blob. */
export type FilePolicy = Pick<FileRouteDeps, 'blobInUse' | 'blobReadScope'>;

/**
 * The tool's WORDING of the chassis refusals that name its domain (slot 21).
 * Not identity: these sentences say what the tool's resource is called, where
 * the chassis only knows "a guest" and "a blob in use". Every field is the
 * complete sentence, sent as written. REQUIRED, no chassis default.
 */
export interface ToolCopy {
  /** 403 `guest_forbidden`, from both sources: the `requireNonGuest()` guard and the workspace creation refusal. */
  guestForbidden: string;
  /** 403 `guest_target`: the credential mints under `/members` refuse a guest target. */
  guestTarget: string;
  /** 409 `file_in_use`: the message of `DELETE /files/{id}` when the tool's `blobInUse` says yes. */
  fileInUse: string;
  /**
   * The words of the account mails that are the tool's own. The layout
   * (email/shell.ts) and every other sentence of those five mails are the
   * chassis's; these three say what the tool IS, which the chassis cannot know.
   */
  mail: {
    /** One line under the footer's name: what this product is. */
    tagline: string;
    /** Workspace invitation, the sentence after "…a workspace on <name>.": what joining gives. */
    invitePitch: string;
    /** Workspace invitation's inbox preview, the end of "Join <workspace> on <name>: …". */
    invitePreheader: string;
  };
}

export interface ToolApiSlots<TEnvShape extends z.ZodRawShape, TDomain, TBuckets extends string, TEvents> {
  /**
   * Origins that are never trusted (slot 9). ONE source for both the
   * cross-site guard's `deniedOrigins` and Better Auth's `untrustedOrigins`.
   * Empty = nothing installed.
   */
  untrustedOrigins?: (env: ToolEnv<TEnvShape>) => string[];
  /** Paths the cross-site guard lets through (slot 10): token-authed, cookie-less surfaces only. */
  csrfExempt?: (path: string) => boolean;
  /** Paths exempt from the generic audit row (slot 10), beside the chassis ones. */
  auditExempt?: (path: string) => boolean;
  /** The tool's Idempotency-Key targets (POST only), beside the chassis ones. */
  idempotencyTargets?: (path: string) => boolean;
  /** Positional hook (slot 11): right after `noStoreAuthenticated()`, before the body caps. */
  early?: (api: OpenAPIHono, ctx: ApiContext<TEnvShape, TBuckets, TEvents>) => void;
  /**
   * Body-size caps (slot 12). Called ONCE at registration (build the limit
   * middlewares here, never per request); the returned function is consulted
   * per request AFTER the chassis `/files` rule and BEFORE the 1 MiB default.
   */
  bodyLimit?: (ctx: ApiContext<TEnvShape, TBuckets, TEvents>) => (path: string) => BodyLimitVerdict;
  /** Paths exempt from the JSON nesting cap (slot 13): bodies that are never parsed. */
  jsonDepthExempt?: (path: string) => boolean;
  /** Positional hook (slot 14): between the `/invitations/*` walls and the `/admin/break-glass/*` wall. */
  rateLimits?: (api: OpenAPIHono, ctx: ApiRateLimitContext<TEnvShape, TBuckets, TEvents>) => void;
  /**
   * The files routes' blob policy (slot 15). REQUIRED: what references a blob,
   * and who may read one, is the tool's to state — the chassis has no default
   * (a blob read is never authorized on `workspace_id` alone, SL-B1).
   */
  filePolicy: (tool: TDomain) => FilePolicy;
  /**
   * The tool's entries of `GET /workspace/export` (slot 15b). OPTIONAL: absent,
   * the bundle is the chassis sections and the blobs, byte for byte. Called
   * ONCE at registration with the tool's domain; the returned function runs
   * per export, with the handle the route reads with (`db`, not a transaction)
   * and the workspace id, and filters on that workspace ITSELF. Each entry is
   * written as `<sanitized name>.json`, after `files.json` and before the
   * blobs, in the order returned; an empty list writes nothing. Every entry is
   * computed before the first byte: a throw, a name of
   * `RESERVED_EXPORT_ENTRY_NAMES` or the same name twice answers 500, never a
   * truncated zip. The manifest does not list them. Select the columns to
   * export: a secret left in a row leaves the instance.
   */
  exportEntries?: (tool: TDomain) => ExportEntriesFn;
  /**
   * Positional hook (slot 16): AFTER the files routes, BEFORE the OpenAPI
   * document and the JSON 404. The tool keeps its own internal order.
   */
  routes?: (api: OpenAPIHono, ctx: ApiRoutesContext<TEnvShape, TBuckets, TEvents>, tool: TDomain) => void;
}

export interface ToolAppSlots<TEnvShape extends z.ZodRawShape, TDomain, TBuckets extends string, TEvents> {
  /**
   * Positional hook (slot 17): after the metrics middleware, before `onError`
   * and every mount. Return undefined to install NOTHING.
   */
  rootMiddleware?: (env: ToolEnv<TEnvShape>) => MiddlewareHandler | undefined;
  /** Extra `frame-src` origins of the dashboard CSP (slot 18). */
  cspFrameSrc?: (env: ToolEnv<TEnvShape>) => string[];
  /** Extra `img-src` sources of the dashboard CSP (slot 18, the same place): `blob:` for a dashboard that shows images it fetched through the API. */
  cspImgSrc?: (env: ToolEnv<TEnvShape>) => string[];
  /** A public Hono app (slot 19), mounted after well-known, before static and the SPA fallback. */
  publicRoutes?: (core: PlatformCore<TEnvShape, TBuckets, TEvents, never>, tool: TDomain) => Hono;
}

export interface ToolDefinition<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  TBuckets extends string = never,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  TEvents = {},
  TToolOverrides = never
> {
  /**
   * Slot 0: the tool's identity, the ONE value that names it (`ToolIdentity`,
   * written in the tool's contract package). REQUIRED, and the chassis has no
   * default for any of its fields: a tool that leaves one out fails to compile,
   * and fails to boot (`assertToolIdentity`).
   */
  identity: ToolIdentity;
  /** Slot 1: facts of the APP's packaging, computed from the app's own entry file. */
  runtime: {
    /** The tool's package version: the default of APP_VERSION. */
    version: string;
    /** Resolves the committed migrations folder; throws when none exists. Called once, at the migration stage. */
    findMigrationsDir: () => string;
    /** Directory holding the built dashboard SPA. */
    publicDir: string;
  };
  /**
   * Slot 2: the pool + drizzle handle over the tool's merged schema.
   * `options.poolMax` is `DATABASE_POOL_MAX` (PRDCT-6525): forward it to
   * `createDb`'s `max`. A tool whose function ignores it still gets the size
   * when the variable is set: boot sets the built pool's `max` itself.
   */
  db: (url: string, options?: { poolMax?: number }) => DbHandle;
  /** Slot 3: the tool's own environment keys, merged into the chassis schema. */
  env?: EnvExtension<TEnvShape>;
  /** Slot 4: the scope vocabulary and the machine allowlist. */
  scopes: {
    /** The published OAuth scope list (order included). */
    oauth: readonly string[];
    /** The CLI key's fixed grant. */
    cliKey: readonly string[];
    /** The composed fail-closed allowlist: chassis rules first, then the tool's; null = 403. */
    requiredScopeFor: (path: string, method: string) => string | null;
    /** The generic routes that carry the tool's scopes or wording (`defineChassisRoutes(contract, identity, copy)`). */
    contractRoutes: ScopeRoutes;
  };
  /**
   * Slot 5 (and 6): called ONCE, right after the storage probe and before the
   * rate limiters and the auth-dependent assembly. The returned object is
   * `BootResult.tool`. A tool subscribes to `core.events` here.
   */
  services: (core: ServiceCore<TEnvShape, TEvents, TToolOverrides>) => TDomain;
  /** Slot 7: declared BEFORE the pg-boss install lock opens; handlers read the domain lazily. */
  jobs?: (ctx: JobsContext<TEnvShape, TDomain>) => JobDeclaration[];
  /** Slot 8: extra named buckets built by the chassis factory. */
  rateLimiters?: ToolBuckets<TBuckets>;
  /** Slots 9-16. */
  api: ToolApiSlots<TEnvShape, TDomain, TBuckets, TEvents>;
  /** Slots 17-19. */
  app?: ToolAppSlots<TEnvShape, TDomain, TBuckets, TEvents>;
  /**
   * Slot 20: the MCP definition. (The server's name, the tool names' prefix and
   * the name of an instance that is not set up yet come from `identity`.)
   */
  mcp: McpToolDefinition;
  /** Slot 21: the tool's wording of the chassis refusals that name its domain. */
  copy: ToolCopy;
  /**
   * Slot 23: the tool's half of a member's removal (PRDCT-2816). The chassis
   * deletes the person's project grants and team seats; what the TOOL hangs
   * on a person in a workspace (an invite waiting for them, a grant on one of
   * its resources) is ended here, in the same transaction, on both editions:
   * `POST /members/{id}/remove` and the hub reconcile's sweep call it. A tool
   * with nothing of the kind leaves the slot out.
   */
  membershipRemoval?: MembershipRemovalHook;
  /**
   * Slot 24: the tool's own API routes a session opened by a demo link is
   * refused, appended to `DEMO_SESSION_REFUSED_API_ROUTES` at the one mount
   * (`api/create-api.ts`), the same 403 `demo_session`. A pass's session is a
   * visit: a product route that answers a credential (an invite link, a claim
   * link, a key) joins this list, and the tool's own contract walk test fails
   * on one that does not. Absent = the chassis list alone.
   */
  demoSessionRefusedRoutes?: readonly DemoSessionRefusedApiRoute[];
  /**
   * Slot 22: the billing rail's declarations (the pay-per-use billing rail
   * spec, §7 and §8b) — the priced actions with their default credits, the
   * limits and the features per tier, and the routes that carry a meter, a
   * limit or a feature (declared ONCE, in the tool's contract, beside the
   * route). A function of the environment so an oss value can be the
   * operator's env cap. Shown on `GET /instance`; enforced by the chassis'
   * one entitlement gate, after the scope gate and before the handler.
   * Absent = nothing declared: no route gated, empty lists in discovery.
   */
  entitlements?: (env: ToolEnv<TEnvShape>, ctx: EntitlementsContext<TDomain>) => ToolEntitlementDeclaration;
  /**
   * Slot 25: the tool's event catalog for outbound webhooks (PRDCT-3482):
   * the subjects an endpoint may filter on (each with the envelope field it
   * is written under) and the event types the tool emits, each with the zod
   * schema of its `data`. Checked at boot (`buildWebhookCatalog`), merged
   * with the chassis's own events, served on `GET /webhooks/events`. Absent
   * = the chassis events alone; the routes exist on every instance.
   */
  webhooks?: WebhookCatalogDeclaration;
  /**
   * The connections slot (PRDCT-3773): every inbound webhook source the tool
   * receives from and every key it holds, declared once (a key, a name, a
   * kind, a verifier, the fields, a handler, a probe). The chassis stores
   * them, serves Settings › Connections, the `connections` CLI group, the
   * MCP tools and the door `POST /hooks/<source>/<token>`; what a delivery
   * means stays the tool's handler, read lazily through `tool()` at request
   * time. Absent: no source, no door.
   */
  connections?: ConnectionCatalogDeclaration<TDomain>;
  /**
   * The siblings slot (PRDCT-4393): the sibling tools of the same hub this
   * tool's services may call as the person (`core.siblings.call`), by their
   * registry slug. A call to any other slug is refused before anything is
   * asked of the hub. Declaring one makes the sign-in ask the hub for
   * `sso:connect`, as a sibling connection source does. Absent: no sibling.
   */
  siblings?: readonly SiblingDeclaration[];
  /**
   * The hub scopes slot (PRDCT-6096): the scopes the sign-in asks the hub for
   * BESIDE the fixed list (`HUB_SSO_SCOPES`), so that the person's grant on
   * this tool carries them and `core.hub.request` may use them. Checked at
   * boot (`buildHubScopes`): a name of the fixed list, or `sso:connect`
   * (which only the `siblings` slot earns), stops the boot like a malformed one. Absent or
   * empty: the sign-in asks exactly what it asks without the slot.
   *
   * DEPLOY ORDER, THE HUB FIRST: the hub refuses a sign-in that asks a scope
   * it does not list for this tool's client (`invalid_scope`), for every
   * person. The hub lists the scope for the client before a build that
   * declares it can reach that hub. A grant minted before the declaration
   * lacks the scope (the hub answers 403 `insufficient_scope`); one browser
   * sign-in mints a grant that has it.
   */
  hubScopes?: readonly string[];
  /**
   * The project teams slot (chassis 2.3.0): whether this tool's projects take
   * the hub's PROJECT TEAMS, and how. In a workspace the hub manages, a
   * project whose slug is the key of a project team is bound to that team by
   * the chassis, which gives the team ONE managed entry on the project at
   * `role` (`projects/binding.ts`); being seated in a project's team then
   * means reaching that project in this tool, with no grant written here.
   *
   *  - Absent: binds at `editor`, creates nothing on demand.
   *  - `false`: binds nothing (the tool that writes the project teams itself,
   *    or one where a project grants nothing).
   *  - `{ role, createOnDemand, guard }`: `role` (default `editor`) is what
   *    the team holds; `createOnDemand` (default false) lets `POST
   *    /projects/ensure` create a missing project from an existing project
   *    team, for whoever sits in that team and for owners and admins; `guard`
   *    is asked before every binding and may refuse one.
   *
   * Checked at boot (`resolveProjectTeams`). A self-hosted instance and a
   * cloud-local workspace have slugs and no binding, whatever the slot says.
   */
  projectTeams?: ProjectTeamsDeclaration<TDomain>;
}

/**
 * What the `entitlements` slot receives beside the env (PRDCT-2634): the
 * database and the domain, LATE-BOUND like the jobs slot's, because the slot
 * runs before `services` and an `actor` hook of an anonymous surface (a form
 * response through a share link: the share secret → the deck → its owner →
 * the owner's workspace and account) resolves at REQUEST time through the
 * domain's own services. Read `getTool()` inside the hook, never at
 * declaration time.
 */
export interface EntitlementsContext<TDomain> {
  db: Db;
  /** The `services` result, or null until that slot has run. Read it at RUN time, inside a hook. */
  getTool: () => TDomain | null;
}

/** Test seams only — production boot never passes overrides. */
export interface BootOverrides<TToolOverrides = never> {
  /** Downstream sink the pg-boss worker hands batches to (default: no-op on oss, the hub poster on cloud). */
  usageDownstream?: UsageDownstream;
  /**
   * The usage queue's retry budget (`retryLimit`, `retryDelay` in seconds,
   * exponential backoff) and the hold before a held batch is re-driven:
   * production runs ten retries from thirty seconds, about eight hours in
   * all, then holds and re-drives hourly; a test shrinks them to watch a
   * retried or a held batch land in milliseconds.
   */
  usageRetry?: Partial<UsageRetry>;
  /** Shrinks the entitlement profile cache dials (30 s TTL, 15 min stale window) for the cloud tests. */
  entitlementDials?: Partial<EntitlementProfileDials>;
  /**
   * Shrinks the credit check dials (30 s allowed / 5 s denied cache, 15 min
   * fail-open window, 5 s hub budget, entitlements/check.ts) for the cloud
   * tests. Production always runs the fixed defaults.
   */
  entitlementCheckDials?: Partial<CreditCheckDials> | undefined;
  /**
   * Replaces the env-derived email driver. Exists because change-email tokens
   * are stateless JWTs (never stored) — tests can only observe them by
   * recording the outbound mail.
   */
  email?: EmailDriver;
  /**
   * Shrinks the live-federation dials (reconcile TTL / stale window /
   * timeouts, identity/hub-reconcile.ts) so integration tests can watch
   * suspension/removal/grant-death propagate in milliseconds. Production
   * always runs the fixed defaults.
   */
  hubDials?: Partial<HubFederationDials>;
  /**
   * The hub reconciler's clock (its TTL, retry throttle and team-list
   * window, identity/hub-reconcile.ts), so a test moves time forward
   * instead of sleeping against those windows. Production always reads
   * `Date.now`.
   */
  hubNow?: () => number;
  /**
   * Replaces the ONE hub call POST /workspaces makes on cloud
   * (`HubUserClient.createOrg`) — the function boundary its tests fake to
   * drive every hub answer without a hub. Ignored on oss.
   */
  hubCreateOrg?: HubOrgCreator;
  /**
   * Replaces the tool's `projectTeams` slot (chassis 2.3.0), so the chassis
   * suite proves each declaration (binds, binds nothing, creates on demand, a
   * guard) on whatever host runs it, whatever that tool declares for itself.
   */
  projectTeams?: ProjectTeamsDeclaration<unknown> | undefined;
  /** The tool's own test seams, handed to its `services` slot as `core.overrides`. */
  tool?: TToolOverrides;
  /** Shrinks the webhooks' retry budget, hold, auto-disable streak, listener cache and overlap for the tests. */
  webhookDials?: Partial<WebhookDials> | undefined;
  /** The guarded fetch's seams (a lookup, a transport) so a suite delivers to a loopback receiver. */
  webhookFetch?: SafeFetchOptions | undefined;
  /** Shrinks the fleet origins' refresh, retry and read budget (webhooks/fleet-origins.ts) for the cloud tests. */
  fleetOriginsDials?: Partial<FleetOriginsDials> | undefined;
  /** The sibling connect's transport to the hub and the sibling (connections/sibling.ts), for a suite that stands in for either. */
  siblingFetch?: typeof fetch | undefined;
  /** The transport of the hub call (`core.hub.request`, identity/hub-request.ts) to the hub's `/api/v1`, for a suite that stands in for the hub's answers. */
  hubRequestFetch?: typeof fetch | undefined;
  /** How the process ends under `UNCAUGHT_EXCEPTION=exit` (state.ts), for a suite that watches the exit without ending its runner. */
  uncaughtExit?: ((code: number) => void) | undefined;
}

export interface BootResult<
  TEnvShape extends z.ZodRawShape,
  TDomain,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  TEvents = {}
> {
  app: Hono;
  env: ToolEnv<TEnvShape>;
  logger: Logger;
  state: RuntimeState;
  db: DbHandle;
  auth: Auth;
  /** What the tool's `services` slot returned. */
  tool: TDomain;
  registry: PlatformRegistry<TEvents>;
  jobs: Jobs;
  email: EmailDriver;
  otel: Otel;
  authSecret: string;
  /** The outbound webhooks (PRDCT-3482): the emitter, the fan-out and the delivery, for a suite to drive directly. */
  webhooks: WebhookService;
  /** The fleet (PRDCT-3772): the hub's registry origins the delivery guard reads; null on an oss boot. */
  fleetOrigins: FleetOrigins | null;
  /** The docs source (PRDCT-4098): what the boot read of the docs folder, null when the route is off or the folder absent; read-only, for a suite to see the boot's decision. */
  docsSource: DocsSource | null;
  /** The connections (PRDCT-3773): the store, the door's logic and the log, for a suite to drive directly. */
  connections: ConnectionService<TDomain>;
  /** The sibling call (PRDCT-4393): what the services got as `core.siblings`, for a suite to read the declaration and call outside a request. */
  siblings: ToolSiblings;
  /** The hub call (PRDCT-6096): what the services got as `core.hub`, for a suite to read the declared scopes and send a request as a person. */
  hub: ToolHub;
}

/**
 * The boot-time half of "identity is required": a definition that reached the
 * chassis untyped (plain JS, a cast) with a field missing or empty stops the
 * boot here, naming the field. Never a silent fallback name.
 */
export function assertToolCopy(copy: ToolCopy | undefined): asserts copy is ToolCopy {
  if (!copy) throw new Error('tool definition: the `copy` slot is required');
  for (const name of ['guestForbidden', 'guestTarget', 'fileInUse'] as const) {
    if (typeof copy[name] !== 'string' || copy[name] === '') {
      throw new Error(`tool definition: copy.${name} is required (a non-empty sentence)`);
    }
  }
  for (const name of ['tagline', 'invitePitch', 'invitePreheader'] as const) {
    if (typeof copy.mail?.[name] !== 'string' || copy.mail[name] === '') {
      throw new Error(`tool definition: copy.mail.${name} is required (non-empty words)`);
    }
  }
}

export function assertToolIdentity(identity: ToolIdentity | undefined): asserts identity is ToolIdentity {
  if (!identity) throw new Error('tool definition: the `identity` slot is required');
  const i = identity as unknown as Record<string, Record<string, unknown> | undefined> &
    Record<string, unknown>;
  const fields: Array<[string, unknown]> = [
    ['slug', i.slug],
    ['displayName', i.displayName],
    ['apiKeyPrefix', i.apiKeyPrefix],
    ['scopes.read', i.scopes?.read],
    ['scopes.write', i.scopes?.write],
    ['scopes.dataExport', i.scopes?.dataExport],
    ['cliKeyScopesLabel', i.cliKeyScopesLabel],
    ['cli.bin', i.cli?.bin],
    ['cli.envPrefix', i.cli?.envPrefix],
    ['cli.legacyConfigDir', i.cli?.legacyConfigDir],
    ['mcp.serverName', i.mcp?.serverName],
    ['mcp.toolPrefix', i.mcp?.toolPrefix],
    ['otelServiceName', i.otelServiceName],
    ['imageName', i.imageName]
  ];
  for (const [name, value] of fields) {
    if (typeof value !== 'string' || value === '') {
      throw new Error(`tool definition: identity.${name} is required (a non-empty string)`);
    }
  }
}
