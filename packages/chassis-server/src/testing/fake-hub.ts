import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  entitlementProfileSchema,
  usageCheckRequestSchema,
  usageCheckSchema,
  usageEventSchema,
  usageEventsBatchSchema,
  usageIngestResultSchema,
  meAppsSchema,
  toolOriginsSchema
} from '@antasphere/chassis-contract';
import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

/**
 * A minimal in-process Antasphere-hub stand-in for tests, faithful to the
 * USER-SCOPED federation contract (internal/federation.md; verified against the
 * hub's Stage A `api/orgs.ts` + the pinned oauth-provider plugin):
 *
 *  - OIDC discovery + JWKS + token endpoint. The token endpoint honors
 *    `grant_type=authorization_code` (one-shot codes via `mintCode`) AND
 *    `grant_type=refresh_token` with ROTATION + RFC 9700 REUSE DETECTION:
 *    every refresh rotates the token; presenting a rotated-out token
 *    answers 400 `invalid_grant` and tears down the whole (sub, client)
 *    family — the single most important fixture of the grant suite.
 *  - RFC 8707 `resource` controls JWT minting on BOTH grants: with it the
 *    access token is an RS256 JWT audienced `[<resource>, <userinfo>]`;
 *    without it the token is OPAQUE (and dies at the fake's /api/v1 exactly
 *    like at the real hub's).
 *  - `GET /api/v1/orgs` is CALLER-SCOPED: the presented bearer must be a
 *    live JWT this fake minted whose `aud` includes the HUB's own resource
 *    (`<issuer>/mcp`) — pinning the tokenResource seam: a tool-audienced
 *    token is refused 401. The answer is the token's SUBJECT's org list
 *    (`setUserOrg`/`removeUserOrg`; a `mintCode` fixture seeds its own org).
 *    There is NO target-user parameter anywhere.
 *  - `POST /api/v1/auth/oauth2/introspect` (RFC 7662, client-credentialed)
 *    answers `active` for a refresh token exactly like the pinned plugin:
 *    unknown / rotated-out / torn-down → `active:false`, and — the property
 *    the grant service's probe relies on — introspection is READ-ONLY: it
 *    never rotates and never tears a family down.
 *  - `GET /api/v1/teams` (PRDCT-2813): the org's whole team list for any
 *    member of the org `X-Workspace-Id` names (`setOrgTeams`, else the
 *    union of the members' own teams), paged; `teamsMode` adds `http404`
 *    (an older hub without the route), `teamsRequests` logs each read.
 *  - failure injection per surface: `orgsMode`/`tokenMode` ∈ ok | http500 |
 *    network (+ token-only: invalid_grant | invalid_client | hang |
 *    commit_then_hang — the latter ROTATES, then never answers: the
 *    slow-but-alive hub of PRDCT-1370), `introspectMode`, plus delays.
 *  - The billing rail's machine surface (`/api/v1/usage/*`, a
 *    client_credentials token with `usage:write` only): the event ingest
 *    (per-element judgement, dedupe by id), the plan read (`upgradeUrl`
 *    included since phase 2) and, since phase 2 (PRDCT-2663/2664), the
 *    credit check `POST /usage/check` over a price book (`setPrice`) and
 *    per-organization balances (`setBalance`, `grant`, `balanceOf`, a
 *    known organization holding the 5,000-credit sign-up grant like the
 *    real hub). Ingest DEBITS: an accepted event is priced by the same rule
 *    as the check, its `credits` returned on its result, the balance moved
 *    and a `debit` appended to `ledger` with the event id as its source.
 *    The check answers the hub's three reasons in the hub's order
 *    (`account_suspended`, then `unpriceable` for a price past
 *    `Number.MAX_SAFE_INTEGER`, `credits` clamped to it, then
 *    `insufficient_credits`), and every answer of the three usage routes
 *    goes through the chassis's own schema before it is sent (PRDCT-2677):
 *    a fake answer the chassis could not parse throws in the test that
 *    produced it.
 *  - Declared routes (PRDCT-6096): `route(method, path, handler, { scope })`
 *    lets a suite (the chassis's own, or a tool's) stand up any route of the
 *    hub's `/api/v1` the fake does not model, behind the same bearer check as
 *    `/orgs` and, with `scope`, the hub's 403 `insufficient_scope`; every
 *    request one received lands in `routeRequests`, refused ones included,
 *    and `clearRoutes()` forgets them all. A route the fake models always
 *    wins over a declared one. `expireAccessTokens(sub)` forgets a subject's
 *    live access tokens and keeps their refresh families: the next request
 *    answers 401 and a refresh heals it.
 *
 * WHICH HUB it plays (`start({ hub })`, PRDCT-3824): the one on Better Auth
 * 1.7.30 by default, or `'1.6.22'`, the hub a rollback brings back. The two
 * differ where a tool can tell: how a Basic header is read (form-decoded, with
 * the raw reading kept for older tools, against raw only) and which return
 * addresses are registered for a tool (`answerAuthorize`: both of its two
 * callback paths, against the registry's own list alone). Both put the
 * person's claims in the ID token. Started with a `clientSecret`, every grant
 * checks it.
 *
 * Access tokens still carry the TRANSITIONAL advisory org claims the real
 * hub emits through the compat window ({role, workspace_id, …}) — the tool
 * must ignore them, and the suites prove nothing reads them.
 */

export interface HubTokenOverrides {
  /** Replace the access token's aud entirely (wrong-resource tests). */
  accessAud?: string | string[] | undefined;
  /** Replace iss on both tokens (wrong-issuer tests). */
  iss?: string | undefined;
  /** Seconds from now for exp; negative = already expired. */
  expiresInSeconds?: number | undefined;
  /** Return a non-JWT access token even when `resource` was sent. */
  forceOpaque?: boolean | undefined;
  /** Give the id_token a different sub (cross-pin tests). */
  idTokenSub?: string | undefined;
  /**
   * Put a `sid` claim on the id_token — what the real hub mints once its
   * tool client carries `enableEndSession` (RP-initiated logout). Absent by
   * default: the pre-flip token shape, which the tool's logout must degrade
   * on (sid-less hints hard-fail at the end-session endpoint).
   */
  idTokenSid?: string | undefined;
  /** Leave the person's claims (`name`, `email`, `email_verified`) out of the id_token: a hub that does not re-emit them. */
  idTokenOmitsPerson?: boolean | undefined;
  /**
   * The scope string this user's grant carries, whatever the sign-in
   * requested — e.g. `LEGACY_GRANT_SCOPE` for a person who signed in before
   * the tool asked for `orgs:create`.
   */
  scope?: string | undefined;
}

/** What the tool requested before PRDCT-2443 — and what the hub's H3 connect grant carries. */
export const LEGACY_GRANT_SCOPE = 'openid profile email offline_access account:read';
/** The hub's DEDICATED scope for POST /api/v1/orgs. `account:write` does NOT open it. */
export const ORG_CREATE_SCOPE = 'orgs:create';

export interface HubUserFixture {
  sub: string;
  email: string;
  emailVerified?: boolean | undefined;
  name?: string | undefined;
  /** The user's (first) hub org — seeded into the org registry at mintCode. */
  workspaceId: string;
  role: string;
  /** Org display name; set null to simulate a hub without names. */
  workspaceName?: string | null | undefined;
  overrides?: HubTokenOverrides | undefined;
}

/** One tool of the fake's catalogue (what GET /me/apps serves, PRDCT-3493). */
export interface FakeHubTool {
  slug: string;
  name: string;
  launchUrl: string;
  /** The tool's resource URL (`<launch origin>/mcp` when absent): what /tool-origins lists and /sso/connect-token audiences (PRDCT-3774). */
  resourceUrl?: string | undefined;
  descriptor?: Record<string, unknown> | undefined;
}

/** The hub's scope for `POST /api/v1/sso/connect-token` (PRDCT-3774, ADR 028). */
export const SSO_CONNECT_SCOPE = 'sso:connect';

/**
 * One team as the fake hub serves it. `kind` and `projectKey` (chassis 2.3.0)
 * are served only when given: a fixture without them stands for a hub that
 * predates project teams.
 */
export interface FakeHubTeam {
  id: string;
  slug: string;
  name: string;
  kind?: 'team' | 'project' | undefined;
  projectKey?: string | null | undefined;
}

/** One entry of a user's org registry (what GET /orgs serves). */
export interface HubOrgEntry {
  name: string | null;
  role: string;
  status?: 'active' | 'suspended' | undefined;
  isDefault?: boolean | undefined;
  /** The caller's own teams in this org (served as the entry's `teams`; none when absent). */
  teams?: FakeHubTeam[] | undefined;
}

interface HubKey {
  kid: string;
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  publicJwk: JWK;
}

interface AccessTokenRecord {
  sub: string;
  aud: string[];
  expMs: number;
  /** Space-separated granted scopes — what POST /api/v1/orgs is judged on. */
  scope: string;
}

interface RefreshTokenRecord {
  sub: string;
  clientId: string;
  family: string;
  rotatedOut: boolean;
  /** The grant's scopes: a refresh re-mints EXACTLY these, never more. */
  scope: string;
  /** The sign-in's fixture, carried along the rotations: a refresh's id_token names the same person and `sid`. */
  fixture?: HubUserFixture | undefined;
}

/** One row of the fake's price book (the hub's `tool_prices`, reduced to what the price rule reads). */
export interface FakePriceRow {
  creditsPerUnit: number;
  unit: string;
  /** How many units one `creditsPerUnit` buys; 1 when absent. */
  per?: number | undefined;
  /** The quantity each account uses free every month before the price applies; 0 when absent. */
  freeQuantityPerMonth?: number | undefined;
}

/** What a declared route's handler is told of the request (`FakeHub.route`, PRDCT-6096). */
export interface FakeHubRouteRequest {
  method: string;
  /** The path under `/api/v1`, like `/probes`. */
  path: string;
  query: URLSearchParams;
  /** The subject and the scopes of the bearer that asked. */
  sub: string;
  scopes: string[];
  /** The `X-Workspace-Id` header, null when absent. */
  workspaceId: string | null;
  /** The JSON body, null when absent or not JSON. */
  body: unknown;
}
/** What a declared route answers: a status and a JSON body, or `'drop'` to cut the connection without answering. */
export type FakeHubRouteAnswer = { status: number; body?: unknown } | 'drop';
export type FakeHubRouteHandler = (
  request: FakeHubRouteRequest
) => FakeHubRouteAnswer | Promise<FakeHubRouteAnswer>;

/** The credits a new organization is granted at the hub (the sign-up grant). */
const SIGNUP_GRANT = 5_000;

/** The hub's `z.uuid()` on an account reference, as zod 4 spells it (the nil and max uuids included). */
const UUID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

/** The hub a fake plays: the current one, or the one a rollback brings back. */
export type FakeHubVersion = '1.7.30' | '1.6.22';

/** A tool's two callback paths at the sign-in library: before 1.7, and since. */
const LEGACY_CALLBACK = /\/api\/v1\/auth\/oauth2\/callback\/([^/]+)$/;
const CALLBACK = /\/api\/v1\/auth\/callback\/([^/]+)$/;

export class FakeHub {
  readonly codes = new Map<string, HubUserFixture>();
  /** code → what the authorize request bound it to (`answerAuthorize`): the exchange must say the same. */
  private readonly codeBindings = new Map<string, { redirectUri: string; nonce: string | null }>();
  /** code → the scope string the grant will carry (see mintCode). */
  private readonly codeScopes = new Map<string, string>();
  /** Body of the most recent token request — pins the `resource` passthrough. */
  lastTokenRequest: URLSearchParams | null = null;

  /** sub → orgId → entry: the caller-scoped truth GET /orgs serves. */
  private readonly userOrgs = new Map<string, Map<string, HubOrgEntry>>();
  /**
   * orgId → the organization's WHOLE team list (what GET /teams serves,
   * PRDCT-2813). An org with no entry here serves the union of the teams its
   * members' `GET /orgs` entries carry (the real hub's list always holds
   * every team a member sits in), so a suite that seats teams through
   * `setUserOrg` alone never sees them swept by the team-list read.
   */
  private readonly orgTeamRegistry = new Map<string, FakeHubTeam[]>();
  /** sub → the orgs that do NOT open the tool to them (GET /orgs' top-level `denied`). */
  private readonly userDenied = new Map<string, Array<{ id: string; name: string }>>();
  /** The catalogue GET /me/apps serves (PRDCT-3493): the registry's tools, in order, with their descriptor. */
  private tools: FakeHubTool[] = [];
  /** Per user and tool, the organizations that do NOT open the tool to them (absent = open everywhere). */
  private readonly userToolClosed = new Map<string, Set<string>>();
  readonly meAppsRequests: Array<{ auth: string | null; orgId: string | null }> = [];
  /** GET /api/v1/tool-origins (PRDCT-3772): `ok` answers the registry's origins, `http500` a 500, `network` destroys the socket. */
  toolOriginsMode: 'ok' | 'http500' | 'network' = 'ok';
  /** GET /api/v1/tool-origins answers after this many milliseconds (a slow hub, PRDCT-6525). 0 = at once. */
  toolOriginsDelayMs = 0;
  /** Every read of GET /api/v1/tool-origins: the authorization header presented (the chassis sends none). */
  readonly toolOriginsRequests: Array<{ auth: string | null }> = [];
  /** POST /api/v1/sso/connect-token (PRDCT-3774): `ok` mints, `http500` a 500, `network` destroys the socket. */
  connectTokenMode: 'ok' | 'http500' | 'network' = 'ok';
  /** Every POST /api/v1/sso/connect-token: the bearer's subject (null when unresolved) and the resource asked. */
  readonly connectTokenRequests: Array<{ sub: string | null; resource: string | null }> = [];
  /** sub → the fixture last minted a token for: what /sso/connect-token signs the connect token from. */
  private readonly fixturesBySub = new Map<string, HubUserFixture>();
  /** Every JWT access token this fake minted (bearer lookup for /api/v1). */
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  /** Live + rotated-out refresh tokens (rotation families). */
  private readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  /** Families torn down by reuse detection (or `revokeGrants`). */
  private readonly deadFamilies = new Set<string>();

  // ── Failure injection ─────────────────────────────────────────────────
  /** GET /api/v1/orgs behavior. */
  orgsMode: 'ok' | 'http500' | 'network' = 'ok';
  /**
   * How many more /orgs answers `orgsMode` applies to before the hub answers
   * `ok` again; null = every answer (the default). A transient outage: set
   * the mode and the count, and the count comes down one per answer.
   */
  orgsFailuresLeft: number | null = null;
  /** GET /api/v1/teams behavior (`http404` = an older hub without the route). */
  teamsMode: 'ok' | 'http500' | 'network' | 'http404' = 'ok';
  /** Hold every /orgs answer this long (single-flight/race tests). */
  orgsDelayMs = 0;
  /** Hold every GET /api/v1/teams answer this long (the stale-delete race). */
  teamsDelayMs = 0;
  /**
   * The real hub's answer when the cursor's team was deleted between two page
   * reads: an unknown keyset cursor answers an EMPTY page with no cursor. When
   * true, every GET /api/v1/teams carrying a `cursor` answers exactly that;
   * the first page is unaffected.
   */
  teamsCursorLost = false;
  /**
   * POST /api/v1/orgs behavior (the as-the-user org creation, PRDCT-2443).
   * `limit` = the hub's per-user cap (403 org_limit_reached, the real hub's
   * answer); `forbidden` = a hub that does not open creation to this grant;
   * `commit_then_500` creates the org and THEN answers 500 — the ambiguity
   * the tool must never resolve by re-posting.
   */
  orgCreateMode: 'ok' | 'limit' | 'forbidden' | 'http500' | 'network' | 'commit_then_500' = 'ok';
  /** Every POST /api/v1/orgs: the presented Authorization header + parsed body. */
  readonly orgCreateRequests: Array<{ auth: string | null; body: unknown }> = [];
  /**
   * Token endpoint behavior (both grants). `hang` never answers (the request
   * is parked, nothing consumed); `commit_then_hang` consumes the presented
   * refresh token — rotation committed hub-side — and THEN never answers.
   */
  tokenMode: 'ok' | 'http500' | 'network' | 'invalid_grant' | 'invalid_client' | 'hang' | 'commit_then_hang' =
    'ok';
  /** Hold every token answer this long (refresh-race tests). */
  tokenDelayMs = 0;
  /** How long a `hang` / `commit_then_hang` request is parked before the fake gives up on it. */
  tokenHangMs = 30_000;
  /** Introspection endpoint behavior. */
  introspectMode: 'ok' | 'http500' | 'network' | 'invalid_client' | 'malformed' = 'ok';
  /** Hold every introspection answer this long (lock-hold tests). */
  introspectDelayMs = 0;
  /** Lifetime of newly minted access tokens (seconds). */
  accessTokenTtlSeconds = 900;
  /**
   * Lifetime of newly minted id_tokens (seconds), both grants. Unset: the fixture's `expiresInSeconds`,
   * else 3600 — so a test can make a sign-in's id_token expire without touching the access token's.
   */
  idTokenTtlSeconds: number | undefined = undefined;
  /** The refresh grant answers without an id_token even when the grant's scope holds `openid`. */
  refreshOmitsIdToken = false;

  /** Every GET /api/v1/teams request: the presented Authorization header and the org it named. */
  readonly teamsRequests: Array<{ auth: string | null; orgId: string | null }> = [];
  /** Every /api/v1/orgs request: the presented Authorization header. */
  readonly orgsRequests: Array<{ auth: string | null }> = [];
  /** Every refresh-grant presentation (single-flight/rotation pins). */
  readonly refreshRequests: Array<{
    refreshToken: string;
    resource: string | null;
    clientId: string | null;
  }> = [];
  /** Every introspection call (the grant service's probe pins). */
  readonly introspectRequests: Array<{ token: string; hint: string | null; clientId: string | null }> = [];

  // ── The billing rail's machine channel (the spec, §5 and §6) ──────────
  /**
   * `grant_type=client_credentials` on a registry tool client, scope
   * `usage:write`: the token carries a client and no subject, and the fake
   * refuses it on every route but `/api/v1/usage/*` — exactly the hub's
   * stance. Client auth is basic or post; the secret is checked when the
   * fake was started with one.
   */
  private readonly machineTokens = new Map<string, { expMs: number; scope: string }>();
  /** How many machine tokens were minted (single-flight and refresh pins). */
  machineTokenMints = 0;
  /** Lifetime of a machine token (seconds; the real hub mints 900). */
  machineTokenTtlSeconds = 900;
  /** `POST /api/v1/usage/events` behavior; `http401_once` refuses the first post with 401 (a dead token), then answers. */
  usageMode: 'ok' | 'http404' | 'http500' | 'network' | 'http400' | 'http401_once' = 'ok';
  /** Every usage post: the presented Authorization header + the parsed body. */
  readonly usageRequests: Array<{ auth: string | null; body: unknown }> = [];
  /** id → the event as ingested (the dedupe table). */
  readonly usageEvents = new Map<string, Record<string, unknown>>();
  /** `GET /api/v1/usage/entitlements` behavior. */
  entitlementsMode: 'ok' | 'http404' | 'http500' | 'network' = 'ok';
  /** Every entitlements read: the accountRef asked and the Authorization header. */
  readonly entitlementsRequests: Array<{ accountRef: string | null; auth: string | null }> = [];
  /** accountRef → the profile the hub answers; an account not set here is `free` with no overrides. */
  private readonly entitlementProfiles = new Map<
    string,
    { plan: 'free' | 'pro'; limits?: Record<string, number | boolean>; features?: string[] }
  >();
  /** `POST /api/v1/usage/check` behavior; `hang` parks the request (`tokenHangMs`). */
  checkMode: 'ok' | 'http404' | 'http500' | 'network' | 'hang' = 'ok';
  /** Hold every check answer this long. */
  checkDelayMs = 0;
  /** Every credit check: the presented Authorization header + the parsed body. */
  readonly checkRequests: Array<{ auth: string | null; body: unknown }> = [];
  /** actionKey → its price row (the hub's price book for this tool). */
  private readonly prices = new Map<string, FakePriceRow>();
  /** accountRef → credits; a known organization with no entry holds the sign-up grant. */
  private readonly balances = new Map<string, number>();
  /** Every balance movement, in order: the sign-up grant, manual grants, ingest debits. */
  readonly ledger: Array<{
    accountRef: string;
    kind: 'signup' | 'manual' | 'debit';
    amount: number;
    sourceRef: string;
  }> = [];

  // ── Declared routes (PRDCT-6096) ──────────────────────────────────────
  /** `<METHOD> /api/v1<path>` → the handler and the scope it requires. */
  private readonly declaredRoutes = new Map<string, { handler: FakeHubRouteHandler; scope?: string }>();
  /** Every request a declared route received, refused ones included, in order. */
  readonly routeRequests: Array<{
    method: string;
    path: string;
    auth: string | null;
    workspaceId: string | null;
    contentType: string | null;
    body: unknown;
  }> = [];

  private constructor(
    private readonly server: Server,
    readonly issuer: string,
    private keys: HubKey[],
    private readonly configuredClientId: string | undefined,
    private readonly configuredClientSecret: string | undefined,
    private readonly configuredToolSlug: string | undefined,
    readonly version: FakeHubVersion,
    private readonly redirectUris: readonly string[]
  ) {}

  /**
   * `clientId` is the TOOL's OAuth client id at the hub (its `HUB_CLIENT_ID`):
   * the client the fake mints a connect grant for, stamps as `azp`, and keys a
   * grant family on when the request names none. The fake spells no tool's id:
   * a suite that reaches one of those paths passes it, one that only needs an
   * issuer may omit it.
   */
  static async start(
    options: {
      clientId?: string | undefined;
      clientSecret?: string | undefined;
      /**
       * The tool's REGISTRY slug at the hub (`TOOL_REGISTRY[].slug`, the
       * name the hub records on every usage row and judges a body's
       * `toolSlug` against). Defaults to the client id without its `tool-`
       * prefix (`tool-things-cloud` → `things-cloud`), which is what
       * the production recipe and the drill harness name it — and NOT the
       * tool's identity slug, so a body that stamps its own name is refused
       * here exactly as the real hub refuses it (PRDCT-2629).
       */
      toolSlug?: string | undefined;
      /** The hub to play; the current one when absent. */
      hub?: FakeHubVersion | undefined;
      /** The return addresses the registry lists for the tool (`TOOL_REGISTRY[].redirectUris`), read by `answerAuthorize`. */
      redirectUris?: readonly string[] | undefined;
      /** Listen on this port (a hub that comes back where it was); any free one when absent. */
      port?: number | undefined;
    } = {}
  ): Promise<FakeHub> {
    const key = await newKey();
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fake hub failed to bind');
    const hub = new FakeHub(
      server,
      `http://127.0.0.1:${address.port}`,
      [key],
      options.clientId,
      options.clientSecret,
      options.toolSlug,
      options.hub ?? '1.7.30',
      options.redirectUris ?? []
    );
    server.on('request', (req, res) => void hub.handle(req, res));
    return hub;
  }

  /** The tool's client id, for the paths that need one the request did not carry. */
  private get clientId(): string {
    if (!this.configuredClientId) {
      throw new Error(
        'FakeHub: this path needs the tool client id — start it with FakeHub.start({ clientId })'
      );
    }
    return this.configuredClientId;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => this.server.close((err) => (err ? reject(err) : resolve())));
  }

  /** Rotate the signing key: new tokens sign with the new key; old key drops out of the JWKS. */
  async rotateKey(): Promise<void> {
    this.keys = [await newKey()];
  }

  /** The hub's own API resource identifier — the aud /api/v1 requires. */
  get apiResource(): string {
    return `${this.issuer}/mcp`;
  }

  /** The tool's registry slug: what every usage row carries, from the token, never from the body. */
  get toolSlug(): string {
    return this.configuredToolSlug ?? this.clientId.replace(/^tool-/, '');
  }

  // ── The org registry (what GET /orgs serves per sub) ──────────────────

  setUserOrg(sub: string, orgId: string, entry: HubOrgEntry): void {
    let orgs = this.userOrgs.get(sub);
    if (!orgs) {
      orgs = new Map();
      this.userOrgs.set(sub, orgs);
    }
    orgs.set(orgId, entry);
  }

  removeUserOrg(sub: string, orgId: string): void {
    this.userOrgs.get(sub)?.delete(orgId);
  }

  clearUserOrgs(sub: string): void {
    this.userOrgs.delete(sub);
  }

  /** The organization's whole team list, as GET /teams serves it. */
  setOrgTeams(orgId: string, teams: FakeHubTeam[]): void {
    this.orgTeamRegistry.set(orgId, teams);
  }

  /** Back to the default: the union of the members' own teams. */
  clearOrgTeams(orgId: string): void {
    this.orgTeamRegistry.delete(orgId);
  }

  /** The orgs GET /orgs names in `denied` for this sub (default none). */
  setUserDenied(sub: string, denied: Array<{ id: string; name: string }>): void {
    this.userDenied.set(sub, denied);
  }

  /**
   * The hub-side "revoke this tool's access" action: tears down the user's
   * refresh families AND forgets their live access tokens (emulating expiry
   * — real JWTs die at their 15-minute exp; tests shouldn't wait).
   */
  revokeGrants(sub: string): void {
    for (const [, record] of this.refreshTokens) {
      if (record.sub === sub) this.deadFamilies.add(record.family);
    }
    for (const [token, record] of this.accessTokens) {
      if (record.sub === sub) this.accessTokens.delete(token);
    }
  }

  /**
   * Forget a subject's live access tokens and keep their refresh families:
   * the next request with one answers 401 and a refresh heals it (an access
   * token that reached its expiry while the tool still held it).
   */
  expireAccessTokens(sub: string): void {
    for (const [token, record] of this.accessTokens) {
      if (record.sub === sub) this.accessTokens.delete(token);
    }
  }

  /**
   * Declare a route of the hub's `/api/v1` the fake does not model
   * (`path` like `/probes`, without the `/api/v1` prefix). Its requests pass
   * the bearer check of `/orgs` (401 `invalid_token`) and, when `opts.scope`
   * is set, need that scope on the bearer (403 `insufficient_scope`) before
   * the handler is asked. A route the fake models always wins. Declaring the
   * same method and path again replaces the handler.
   */
  route(method: string, path: string, handler: FakeHubRouteHandler, opts: { scope?: string } = {}): void {
    this.declaredRoutes.set(`${method.toUpperCase()} /api/v1${path}`, {
      handler,
      ...(opts.scope !== undefined ? { scope: opts.scope } : {})
    });
  }

  /** Forget every declared route (`routeRequests` is kept). */
  clearRoutes(): void {
    this.declaredRoutes.clear();
  }

  /**
   * A grant the fake did not mint, taken over as a live one (a refresh token
   * read back from a fixture an earlier version of the tool stored).
   */
  adoptRefreshToken(token: string, fixture: HubUserFixture, scope = LEGACY_GRANT_SCOPE): void {
    this.refreshTokens.set(token, {
      sub: fixture.sub,
      clientId: this.clientId,
      family: `${fixture.sub}:${this.clientId}`,
      rotatedOut: false,
      scope,
      fixture
    });
  }

  /** Number of refresh-grant presentations seen so far (single-flight pins). */
  /** Whether reuse detection (or `revokeGrants`) tore this (sub, client) family down. */
  isFamilyDead(sub: string, clientId = this.clientId): boolean {
    return this.deadFamilies.has(`${sub}:${clientId}`);
  }

  refreshCount(): number {
    return this.refreshRequests.length;
  }

  /** Register a one-shot authorization code for the given user fixture. */
  /**
   * `requestedScope` is the `scope` parameter of the tool's authorize URL
   * (sso-helpers reads it off the real sign-in leg): like the real hub, the
   * grant carries WHAT WAS REQUESTED and nothing else. A caller that skips
   * it gets the legacy grant — the fake never hands out `orgs:create`
   * unasked, so a tool that stops requesting it turns the create suites red.
   */
  mintCode(fixture: HubUserFixture, requestedScope?: string | null): string {
    const code = `code_${randomUUID()}`;
    this.codes.set(code, fixture);
    this.codeScopes.set(code, fixture.overrides?.scope ?? requestedScope ?? LEGACY_GRANT_SCOPE);
    return code;
  }

  /** The return addresses this hub accepts for the tool: the registry's, and on the current hub the twin of each. */
  returnAddresses(): string[] {
    if (this.version === '1.6.22') return [...this.redirectUris];
    const twins = this.redirectUris.flatMap((uri) => [
      uri,
      uri.replace(LEGACY_CALLBACK, '/api/v1/auth/callback/$1'),
      uri.replace(CALLBACK, '/api/v1/auth/oauth2/callback/$1')
    ]);
    return [...new Set(twins)];
  }

  /**
   * What the hub answers an authorize URL for a signed-in person: the address
   * the browser is sent back to, with a one-shot code (or null when the hub
   * keeps the person on its own error page: an unregistered return address).
   */
  answerAuthorize(authorizeUrl: string, fixture: HubUserFixture): string | null {
    const url = new URL(authorizeUrl);
    if (url.origin !== this.issuer || url.pathname !== '/api/v1/auth/oauth2/authorize') return null;
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    if (url.searchParams.get('client_id') !== this.clientId) return null;
    if (!this.returnAddresses().includes(redirectUri)) return null;
    const code = this.mintCode(fixture, url.searchParams.get('scope'));
    this.codeBindings.set(code, { redirectUri, nonce: url.searchParams.get('nonce') });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state') ?? '');
    back.searchParams.set('iss', this.issuer);
    return back.toString();
  }

  /** Whether a token or introspection request carries the tool's credentials, read as this hub reads them. */
  private clientAuthenticated(req: IncomingMessage, body: URLSearchParams): boolean {
    const readings = presentedCredentials(req.headers.authorization, body, this.version);
    return readings.some(
      ({ clientId, clientSecret }) =>
        clientId === this.configuredClientId &&
        (this.configuredClientSecret === undefined || clientSecret === this.configuredClientSecret)
    );
  }

  /** Sign an access token directly (no HTTP dance); recorded as a live bearer. */
  async signAccessToken(fixture: HubUserFixture, resource: string): Promise<string> {
    return this.accessToken(fixture, resource, fixture.overrides?.scope ?? LEGACY_GRANT_SCOPE);
  }

  /**
   * Sign an H3 exchange token — what the real hub's `POST /sso/tool-token`
   * mints for the tool's `/sso/cli-connect` (the P5 pinned contract): a
   * 120 s RS256 JWT, `aud` = the TOOL's resource URL (single string, no
   * userinfo entry — this is not an OIDC access token), the transitional
   * org-claims payload (the tool must IGNORE it — suites prove nothing
   * reads it), `purpose: 'sso-connect'`, and a unique `jti`. Like the real
   * H3 response, a `hubRefreshToken` rides along: a RAW one-time
   * offline-grant refresh token in the ordinary (sub, client) rotation
   * family — redeemable at this fake's token endpoint under the TOOL
   * CLIENT's credentials, rotation + reuse detection included. And like
   * the real hub (whose H3 mint proves a live membership of the target
   * org), the fixture's org is seeded into the sub's registry so a
   * subsequent as-the-user `GET /orgs` asserts it. `opts` bends the
   * connect-specific claims for negative tests; `fixture.overrides` still
   * bends iss/exp/aud like everywhere else.
   */
  async signConnectToken(
    fixture: HubUserFixture,
    resource: string,
    opts: {
      /** Explicit jti (replay tests share one); default = fresh unique. */
      jti?: string | undefined;
      /** true = omit the jti claim entirely. */
      omitJti?: boolean | undefined;
      /** Replacement purpose; null = omit the claim. Default 'sso-connect'. */
      purpose?: string | null | undefined;
      /**
       * The `name` claim the hub signs from the name the person gave it;
       * absent = no claim (an older hub). Typed `unknown` so a negative test
       * can sign a claim of the wrong type.
       */
      name?: unknown;
    } = {}
  ): Promise<{ token: string; jti: string; hubRefreshToken: string }> {
    const key = this.signingKey();
    const o = fixture.overrides ?? {};
    const now = Math.floor(Date.now() / 1000);
    const jti = opts.jti ?? `jti_${randomUUID()}`;
    const purpose = opts.purpose === undefined ? 'sso-connect' : opts.purpose;
    const token = await new SignJWT({
      role: fixture.role,
      workspace_id: fixture.workspaceId,
      ...(fixture.workspaceName === null ? {} : { workspace_name: fixture.workspaceName ?? 'Fake Org' }),
      email: fixture.email,
      ...(opts.name === undefined ? {} : { name: opts.name }),
      ...(purpose === null ? {} : { purpose }),
      ...(opts.omitJti ? {} : { jti }),
      aud: o.accessAud ?? resource
    })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid })
      .setSubject(fixture.sub)
      .setIssuer(o.iss ?? this.issuer)
      .setIssuedAt(now)
      .setExpirationTime(now + (o.expiresInSeconds ?? 120))
      .sign(key.privateKey);
    // The org registry mirror of the real H3 membership precondition —
    // registry-level extras survive, exactly like the code-exchange seed.
    const previous = this.userOrgs.get(fixture.sub)?.get(fixture.workspaceId);
    this.setUserOrg(fixture.sub, fixture.workspaceId, {
      name: fixture.workspaceName === null ? null : (fixture.workspaceName ?? 'Fake Org'),
      role: fixture.role,
      ...(previous?.status !== undefined ? { status: previous.status } : {}),
      ...(previous?.isDefault !== undefined ? { isDefault: previous.isDefault } : {}),
      ...(previous?.teams !== undefined ? { teams: previous.teams } : {})
    });
    // A fresh H3 exchange is a FRESH grant, like a fresh consent: a past
    // reuse-detection teardown must not shadow a new connect.
    this.deadFamilies.delete(`${fixture.sub}:${this.clientId}`);
    // The hub mints the H3 grant itself: the tool requests nothing here, so
    // it carries the legacy scopes — never orgs:create.
    const hubRefreshToken = this.mintRefreshToken(
      fixture.sub,
      this.clientId,
      fixture.overrides?.scope ?? LEGACY_GRANT_SCOPE
    );
    return { token, jti, hubRefreshToken };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer);
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      return sendJson(res, 200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/api/v1/auth/oauth2/authorize`,
        token_endpoint: `${this.issuer}/api/v1/auth/oauth2/token`,
        userinfo_endpoint: `${this.issuer}/api/v1/auth/oauth2/userinfo`,
        jwks_uri: `${this.issuer}/api/v1/auth/jwks`,
        // RP-initiated logout (SL-2): the real hub's oauth-provider plugin
        // advertises this once end-session ships; the tool discovers it here
        // and builds ?id_token_hint&post_logout_redirect_uri URLs against it.
        end_session_endpoint: `${this.issuer}/api/v1/auth/oauth2/end-session`,
        code_challenge_methods_supported: ['S256'],
        id_token_signing_alg_values_supported: ['RS256']
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/jwks') {
      return sendJson(res, 200, { keys: this.keys.map((k) => ({ ...k.publicJwk, kid: k.kid })) });
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/orgs') {
      return this.handleOrgs(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/teams') {
      return this.handleTeams(req, res, url);
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/me/apps') {
      return this.handleMeApps(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/sso/connect-token') {
      return this.handleConnectToken(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/tool-origins') {
      return this.handleToolOrigins(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/orgs') {
      return this.handleOrgCreate(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/oauth2/token') {
      return this.handleToken(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/oauth2/introspect') {
      return this.handleIntrospect(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/usage/events') {
      return this.handleUsageEvents(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/usage/entitlements') {
      return this.handleUsageEntitlements(req, res, url);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/usage/check') {
      return this.handleUsageCheck(req, res);
    }
    const declared = this.declaredRoutes.get(`${req.method ?? ''} ${url.pathname}`);
    if (declared) return this.handleDeclaredRoute(req, res, url, declared);
    sendJson(res, 404, { error: 'not_found' });
  }

  // ── A declared route (PRDCT-6096): the bearer, the scope, the handler ──
  private async handleDeclaredRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    declared: { handler: FakeHubRouteHandler; scope?: string }
  ): Promise<void> {
    let body: unknown = null;
    const raw = await readBody(req);
    if (raw !== '') {
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
    }
    const header = req.headers['x-workspace-id'];
    const workspaceId = (Array.isArray(header) ? header[0] : header) ?? null;
    const method = req.method ?? '';
    const path = url.pathname.slice('/api/v1'.length);
    this.routeRequests.push({
      method,
      path,
      auth: req.headers.authorization ?? null,
      workspaceId,
      contentType: req.headers['content-type'] ?? null,
      body
    });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.accessTokens.get(bearer) : undefined;
    if (!record || record.expMs <= Date.now() || !record.aud.includes(this.apiResource)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    const scopes = record.scope.split(' ').filter(Boolean);
    if (declared.scope !== undefined && !scopes.includes(declared.scope)) {
      return sendJson(res, 403, {
        error: {
          code: 'insufficient_scope',
          message: `This credential was not granted "${declared.scope}"`
        }
      });
    }
    const answer = await declared.handler({
      method,
      path,
      query: url.searchParams,
      sub: record.sub,
      scopes,
      workspaceId,
      body
    });
    if (answer === 'drop') {
      // The socket, not the request: once the body has been read,
      // `req.destroy()` leaves the connection open and the caller waits out
      // its own timeout instead of seeing a cut connection.
      req.socket.destroy();
      return;
    }
    if (answer.body !== undefined) return sendJson(res, answer.status, answer.body);
    res.writeHead(answer.status).end();
  }

  /** Set what `GET /usage/entitlements` answers for one account (the tier's defaults plus overrides). */
  setEntitlements(
    accountRef: string,
    profile: { plan: 'free' | 'pro'; limits?: Record<string, number | boolean>; features?: string[] }
  ): void {
    this.entitlementProfiles.set(accountRef, profile);
  }

  // ── The price book and the balances (phase 2, PRDCT-2663) ─────────────

  /** Set the price row of an action: `creditsPerUnit` credits per `per` units, after a monthly free allowance. */
  setPrice(actionKey: string, row: FakePriceRow): void {
    this.prices.set(actionKey, row);
  }

  clearPrices(): void {
    this.prices.clear();
  }

  /** Set an organization's balance outright (no ledger entry). */
  setBalance(accountRef: string, credits: number): void {
    this.balances.set(accountRef, credits);
  }

  /** Add (or, negative, take) credits by hand: a `manual` ledger entry. */
  grant(accountRef: string, delta: number): void {
    this.balances.set(accountRef, this.balanceOf(accountRef) + delta);
    this.ledger.push({
      accountRef,
      kind: 'manual',
      amount: delta,
      sourceRef: `manual-${this.ledger.length + 1}`
    });
  }

  /**
   * An organization's balance. One the fake knows (an org registry entry)
   * with no balance set holds the sign-up grant, 5,000 credits, recorded as
   * a `signup` ledger entry the first time it is read — like the real hub,
   * which grants it at the organization's creation. Unknown: 0.
   */
  balanceOf(accountRef: string): number {
    const held = this.balances.get(accountRef);
    if (held !== undefined) return held;
    if (!this.knownOrgs().has(accountRef)) return 0;
    this.balances.set(accountRef, SIGNUP_GRANT);
    this.ledger.push({ accountRef, kind: 'signup', amount: SIGNUP_GRANT, sourceRef: 'signup' });
    return SIGNUP_GRANT;
  }

  private knownOrgs(): Set<string> {
    const known = new Set<string>();
    for (const orgs of this.userOrgs.values()) for (const id of orgs.keys()) known.add(id);
    return known;
  }

  /**
   * The price of a quantity of an action for an account, by the hub's rule:
   * `ceil(max(0, quantity − freeLeft) / per) × creditsPerUnit`, where
   * `freeLeft` is the monthly allowance minus the quantities already
   * ingested for that account and action. The fake has NO month rollover:
   * every event it ever ingested counts against the allowance.
   */
  private priceOf(
    accountRef: string,
    actionKey: string,
    quantity: number
  ): { credits: number; priced: boolean; unit: string | null } {
    const row = this.prices.get(actionKey);
    if (!row) return { credits: 0, priced: false, unit: null };
    let used = 0;
    for (const e of this.usageEvents.values()) {
      if (
        e.accountRef === accountRef &&
        (e.actionKey ?? e.meter) === actionKey &&
        typeof e.quantity === 'number'
      ) {
        used += e.quantity;
      }
    }
    const freeLeft = Math.max(0, (row.freeQuantityPerMonth ?? 0) - used);
    const billable = Math.max(0, quantity - freeLeft);
    return {
      credits: Math.ceil(billable / (row.per ?? 1)) * row.creditsPerUnit,
      priced: true,
      unit: row.unit
    };
  }

  /**
   * Forget every machine token: the next post answers 401 until re-minted.
   * Models a REGISTRY REMOVAL or a rotated client secret, not a restart —
   * the real hub persists its signing keys and never refuses a live JWT on
   * restart (proven on the pair, lane C of the billing rail wave).
   */
  revokeMachineTokens(): void {
    this.machineTokens.clear();
  }

  /** The machine-token check of `/api/v1/usage/*`: a live client_credentials token with `usage:write`. */
  private machineBearer(req: IncomingMessage): boolean {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.machineTokens.get(bearer) : undefined;
    return Boolean(record && record.expMs > Date.now() && record.scope.split(' ').includes('usage:write'));
  }

  // ── POST /api/v1/usage/events: at-least-once in, exactly-once by id ─────
  private async handleUsageEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = null;
    }
    this.usageRequests.push({ auth: req.headers.authorization ?? null, body });
    if (this.usageMode === 'network') {
      req.destroy();
      return;
    }
    if (this.usageMode === 'http404') return sendJson(res, 404, { error: { code: 'not_found' } });
    if (this.usageMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (this.usageMode === 'http400') {
      return sendJson(res, 400, { error: { code: 'validation_error', message: 'injected' } });
    }
    if (this.usageMode === 'http401_once') {
      this.usageMode = 'ok';
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    if (!this.machineBearer(req)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    const batch = usageEventsBatchSchema.safeParse(body);
    if (!batch.success) {
      return sendJson(res, 400, { error: { code: 'validation_error', message: '1 to 500 events' } });
    }
    const { events } = batch.data;
    // The real hub's per-element judgement (PRDCT-2625, `classifyBatch` in
    // its api/usage.ts), in its order: each element parses on its own
    // against the hub's schema (the chassis-contract copy, checked against the hub's wire snapshot: the
    // uuid account reference, the maximum lengths, the action key or its
    // alias — PRDCT-2629), a body that names a tool other than the token's
    // registry slug is `tool_mismatch`, the account must be an organization
    // this hub holds, a named user must be a hub user, a duplicate id is
    // never an error.
    const knownOrgs = this.knownOrgs();
    const results = events.map((raw: unknown) => {
      const parsed = usageEventSchema.safeParse(raw);
      if (!parsed.success) {
        const rawId = (raw as { id?: unknown } | null)?.id;
        return {
          id: typeof rawId === 'string' ? rawId : null,
          status: 'rejected' as const,
          reason: 'invalid_event',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message
          }))
        };
      }
      const e = parsed.data;
      const id = e.id;
      if (e.toolSlug !== undefined && e.toolSlug !== this.toolSlug) {
        return { id, status: 'rejected' as const, reason: 'tool_mismatch' };
      }
      if (!knownOrgs.has(e.accountRef)) return { id, status: 'rejected' as const, reason: 'unknown_account' };
      if (e.userId != null && !this.userOrgs.has(e.userId)) {
        return { id, status: 'rejected' as const, reason: 'unknown_user' };
      }
      if (this.usageEvents.has(id)) return { id, status: 'duplicate' as const };
      // Priced BEFORE it is recorded, so its own quantity is not counted
      // against the free allowance twice; the debit lands with it.
      const { credits } = this.priceOf(e.accountRef, e.actionKey ?? e.meter!, e.quantity);
      this.usageEvents.set(id, { ...(raw as Record<string, unknown>), toolSlug: this.toolSlug });
      if (credits > 0) {
        this.balances.set(e.accountRef, this.balanceOf(e.accountRef) - credits);
        this.ledger.push({ accountRef: e.accountRef, kind: 'debit', amount: -credits, sourceRef: id });
      }
      return { id, status: 'accepted' as const, credits };
    });
    const count = (status: string) => results.filter((r) => r.status === status).length;
    return sendJson(
      res,
      200,
      usageIngestResultSchema.parse({
        results,
        accepted: count('accepted'),
        duplicate: count('duplicate'),
        rejected: count('rejected')
      })
    );
  }

  // ── GET /api/v1/usage/entitlements?accountRef=: the account's plan ─────
  private async handleUsageEntitlements(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const accountRef = url.searchParams.get('accountRef');
    this.entitlementsRequests.push({ accountRef, auth: req.headers.authorization ?? null });
    if (this.entitlementsMode === 'network') {
      req.destroy();
      return;
    }
    if (this.entitlementsMode === 'http404') return sendJson(res, 404, { error: { code: 'not_found' } });
    if (this.entitlementsMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (!this.machineBearer(req)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    // The real hub validates the query (`accountRef` a uuid): 400, not 404.
    if (!accountRef || !UUID_RE.test(accountRef))
      return sendJson(res, 400, {
        error: { code: 'validation_error', message: 'accountRef must be a uuid' }
      });
    if (!this.knownOrgs().has(accountRef) && !this.entitlementProfiles.has(accountRef)) {
      return sendJson(res, 404, {
        error: { code: 'unknown_account', message: 'no organization holds this id' }
      });
    }
    const profile = this.entitlementProfiles.get(accountRef) ?? { plan: 'free' as const };
    return sendJson(
      res,
      200,
      entitlementProfileSchema.parse({
        accountRef,
        plan: profile.plan,
        planUntil: null,
        limits: profile.limits ?? {},
        features: profile.features ?? [],
        upgradeUrl: `${this.issuer}/billing/upgrade?org=${accountRef}&tool=${this.toolSlug}&plan=${profile.plan}`
      })
    );
  }

  // ── POST /api/v1/usage/check: the price and the balance, no side effect ─
  private async handleUsageCheck(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = null;
    }
    this.checkRequests.push({ auth: req.headers.authorization ?? null, body });
    if (this.checkDelayMs > 0) await new Promise((r) => setTimeout(r, this.checkDelayMs));
    if (this.checkMode === 'network') {
      req.destroy();
      return;
    }
    if (this.checkMode === 'hang') return this.park(res);
    if (this.checkMode === 'http404') return sendJson(res, 404, { error: { code: 'not_found' } });
    if (this.checkMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (!this.machineBearer(req)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    const parsed = usageCheckRequestSchema.safeParse(body);
    if (!parsed.success) {
      return sendJson(res, 400, {
        error: {
          code: 'validation_error',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
        }
      });
    }
    const { accountRef, actionKey, quantity } = parsed.data;
    const orgKnown = this.knownOrgs().has(accountRef);
    if (!orgKnown && !this.balances.has(accountRef)) {
      return sendJson(res, 404, {
        error: { code: 'unknown_account', message: 'no organization holds this id' }
      });
    }
    let suspended = false;
    for (const orgs of this.userOrgs.values()) {
      if (orgs.get(accountRef)?.status === 'suspended') suspended = true;
    }
    const priced = this.priceOf(accountRef, actionKey, quantity);
    const { unit } = priced;
    // The hub's rule (its api/usage.ts): a price past the exactly
    // representable range is answered as `unpriceable`, the credits clamped
    // to the bound (PRDCT-2677).
    const unpriceableNow = priced.credits > Number.MAX_SAFE_INTEGER;
    const credits = unpriceableNow ? Number.MAX_SAFE_INTEGER : priced.credits;
    const balance = this.balanceOf(accountRef);
    // The hub's rule since its fix round (lane A, 23 September, ce2ce1b): a
    // 0-credit action is allowed whatever the balance, negative included; an
    // unpriced action is never refused. Suspension is tested first.
    const covered = credits === 0 || balance >= credits;
    const reason = suspended
      ? ('account_suspended' as const)
      : unpriceableNow
        ? ('unpriceable' as const)
        : covered
          ? null
          : ('insufficient_credits' as const);
    return sendJson(
      res,
      200,
      usageCheckSchema.parse({
        accountRef,
        actionKey,
        quantity,
        allowed: reason === null,
        credits,
        balance,
        unit,
        priced: priced.priced,
        plan: this.entitlementProfiles.get(accountRef)?.plan ?? 'free',
        reason,
        topUpUrl: `${this.issuer}/billing/top-up?org=${accountRef}&credits=${credits}&balance=${balance}&tool=${this.toolSlug}&action=${actionKey}`
      })
    );
  }

  // ── GET /api/v1/orgs: the caller-scoped org list ──────────────────────
  /** The tools GET /me/apps lists, in this order. */
  setTools(tools: FakeHubTool[]): void {
    this.tools = tools;
  }

  /** Close one tool to one user in one organization (the real hub's teams rule, reduced to its verdict). */
  setToolClosed(sub: string, slug: string, orgId: string, closed = true): void {
    const key = `${sub}:${slug}`;
    const set = this.userToolClosed.get(key) ?? new Set<string>();
    if (closed) set.add(orgId);
    else set.delete(orgId);
    this.userToolClosed.set(key, set);
  }

  // ── GET /api/v1/me/apps: the catalogue as one person sees it (PRDCT-3493) ─
  // Mirrors the hub's api/me-apps.ts: the same bearer rule as /orgs, the
  // organization the `X-Workspace-Id` header names (else the user's first org,
  // the real hub's default), every registered tool with `open` from the
  // per-user closures, `connected` false (the fake keeps no connection facts).
  private handleMeApps(req: IncomingMessage, res: ServerResponse): void {
    const header = req.headers['x-workspace-id'];
    const orgId = (Array.isArray(header) ? header[0] : header) ?? null;
    this.meAppsRequests.push({ auth: req.headers.authorization ?? null, orgId });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.accessTokens.get(bearer) : undefined;
    if (!record || record.expMs <= Date.now() || !record.aud.includes(this.apiResource)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    const orgs = this.userOrgs.get(record.sub) ?? new Map<string, HubOrgEntry>();
    const resolved = orgId ?? orgs.keys().next().value ?? null;
    if (!resolved || !orgs.has(resolved)) {
      return sendJson(res, 401, { error: { code: 'unauthenticated', message: 'Authentication required' } });
    }
    const tools = this.tools.map((tool) => ({
      slug: tool.slug,
      clientId: `tool-${tool.slug}`,
      name: tool.name,
      launchUrl: tool.launchUrl,
      returnOrigins: [new URL(tool.launchUrl).origin],
      connected: false,
      connectedAt: null,
      lastUsedAt: null,
      ...(tool.descriptor ? { descriptor: tool.descriptor } : {}),
      open: !(this.userToolClosed.get(`${record.sub}:${tool.slug}`)?.has(resolved) ?? false)
    }));
    const entry = orgs.get(resolved);
    const body = {
      organization: { id: resolved, name: entry?.name ?? '', status: entry?.status ?? 'active' },
      tools
    };
    // The fake answers the hub's published shape and nothing else: a body the
    // real hub would never send is a test proving nothing, so it is refused
    // here, as a 500 naming the drift (a thrown error would only hang the socket).
    const checked = meAppsSchema.safeParse(body);
    if (!checked.success) {
      return sendJson(res, 500, {
        error: {
          code: 'fake_hub_drift',
          message: `/me/apps body is off the hub contract: ${checked.error.message}`
        }
      });
    }
    return sendJson(res, 200, body);
  }

  // ── GET /api/v1/tool-origins: the registry's origins, public (PRDCT-3772) ─
  // Mirrors the hub's handler: no credential read, every registered tool's
  // client id, name and launch URL ORIGIN, in registry order, validated
  // against the hub's contract before it is sent.
  private handleToolOrigins(req: IncomingMessage, res: ServerResponse): void {
    this.toolOriginsRequests.push({ auth: req.headers.authorization ?? null });
    if (this.toolOriginsDelayMs > 0) {
      const delayMs = this.toolOriginsDelayMs;
      setTimeout(() => this.answerToolOrigins(res), delayMs).unref();
      return;
    }
    this.answerToolOrigins(res);
  }

  private answerToolOrigins(res: ServerResponse): void {
    if (this.toolOriginsMode === 'network') {
      res.socket?.destroy();
      return;
    }
    if (this.toolOriginsMode === 'http500') {
      return sendJson(res, 500, { error: { code: 'internal', message: 'boom' } });
    }
    const body = {
      tools: this.tools.map((tool) => ({
        slug: tool.slug,
        clientId: `tool-${tool.slug}`,
        name: tool.name,
        origin: new URL(tool.launchUrl).origin,
        resourceUrl: toolResourceUrl(tool)
      }))
    };
    const checked = toolOriginsSchema.safeParse(body);
    if (!checked.success) {
      return sendJson(res, 500, {
        error: {
          code: 'fake_hub_drift',
          message: `/tool-origins body is off the hub contract: ${checked.error.message}`
        }
      });
    }
    return sendJson(res, 200, body);
  }

  // ── POST /api/v1/sso/connect-token: the sibling connect (PRDCT-3774) ──────
  // Mirrors the hub's api/sso.ts under ADR 028: a person's OAuth bearer
  // (every token this fake mints is one) carrying `sso:connect`, a
  // `resource` that is a registry tool's resource URL, and the same 120 s
  // connect JWT `signConnectToken` signs for the CLI exchange, with NO
  // offline grant in the answer: `{ token, expiresAt }` and nothing else.
  private async handleConnectToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = null;
    }
    const resource =
      body && typeof body === 'object' && typeof (body as { resource?: unknown }).resource === 'string'
        ? (body as { resource: string }).resource
        : null;
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.accessTokens.get(bearer) : undefined;
    this.connectTokenRequests.push({ sub: record?.sub ?? null, resource });
    if (this.connectTokenMode === 'network') {
      req.destroy();
      return;
    }
    if (this.connectTokenMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (!record || record.expMs <= Date.now() || !record.aud.includes(this.apiResource)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    if (!record.scope.split(' ').includes(SSO_CONNECT_SCOPE)) {
      return sendJson(res, 403, {
        error: {
          code: 'insufficient_scope',
          message: `This credential was not granted "${SSO_CONNECT_SCOPE}"`
        }
      });
    }
    if (resource === null) {
      return sendJson(res, 400, { error: { code: 'validation_error', message: 'resource is required' } });
    }
    const tool = this.tools.find((t) => toolResourceUrl(t) === resource);
    if (!tool) {
      return sendJson(res, 400, {
        error: { code: 'unknown_resource', message: 'This resource is not a registered tool' }
      });
    }
    const fixture = this.fixturesBySub.get(record.sub);
    if (!fixture) {
      return sendJson(res, 500, {
        error: { code: 'fake_hub_drift', message: 'no fixture for this subject' }
      });
    }
    // The real hub refuses a person the sibling is closed to (tool_access_denied); the fake's closures are per org.
    const closed = this.userToolClosed.get(`${record.sub}:${tool.slug}`);
    if (closed && closed.has(fixture.workspaceId)) {
      return sendJson(res, 403, {
        error: { code: 'tool_access_denied', message: 'No organization lets this account use this tool' }
      });
    }
    const { token } = await this.signConnectToken(fixture, resource);
    return sendJson(res, 200, { token, expiresAt: new Date(Date.now() + 120_000).toISOString() });
  }

  private async handleOrgs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.orgsRequests.push({ auth: req.headers.authorization ?? null });
    if (this.orgsDelayMs > 0) await new Promise((r) => setTimeout(r, this.orgsDelayMs));
    // A bounded outage counts down to `ok`; an unbounded one never does.
    let mode = this.orgsMode;
    if (this.orgsFailuresLeft !== null) {
      if (this.orgsFailuresLeft > 0) this.orgsFailuresLeft -= 1;
      else mode = 'ok';
    }
    if (mode === 'network') {
      req.destroy(); // mid-request connection failure, no HTTP answer
      return;
    }
    if (mode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.accessTokens.get(bearer) : undefined;
    // The real hub's OauthJwtVerifier: JWT it minted, unexpired, aud pinned
    // to ITS OWN resource. An opaque/unknown/expired/foreign-aud bearer is
    // one uniform 401 — exactly what a tool-audienced token gets.
    if (!record || record.expMs <= Date.now() || !record.aud.includes(this.apiResource)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    const orgs = [...(this.userOrgs.get(record.sub) ?? new Map<string, HubOrgEntry>())].map(
      ([id, entry]) => ({
        id,
        name: entry.name,
        role: entry.role,
        personal: false,
        status: entry.status ?? 'active',
        isDefault: entry.isDefault ?? false,
        createdAt: new Date(0).toISOString(),
        teams: entry.teams ?? []
      })
    );
    return sendJson(res, 200, { orgs, denied: this.userDenied.get(record.sub) ?? [] });
  }

  // ── GET /api/v1/teams: the organization's whole team list ─────────────
  // Mirrors the hub's api/teams.ts: the org is the one `X-Workspace-Id`
  // names, any member of it reads the list, paged by `limit` / `cursor`.
  private async handleTeams(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const header = req.headers['x-workspace-id'];
    const orgId = (Array.isArray(header) ? header[0] : header) ?? null;
    this.teamsRequests.push({ auth: req.headers.authorization ?? null, orgId });
    if (this.teamsDelayMs > 0) await new Promise((r) => setTimeout(r, this.teamsDelayMs));
    if (this.teamsMode === 'network') {
      req.destroy();
      return;
    }
    if (this.teamsMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (this.teamsMode === 'http404') return sendJson(res, 404, { error: 'not_found' });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.accessTokens.get(bearer) : undefined;
    if (!record || record.expMs <= Date.now() || !record.aud.includes(this.apiResource)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    if (!orgId || !this.userOrgs.get(record.sub)?.has(orgId)) {
      return sendJson(res, 403, { error: { code: 'workspace_mismatch' } });
    }
    let all = this.orgTeamRegistry.get(orgId);
    if (!all) {
      const union = new Map<string, FakeHubTeam>();
      for (const orgs of this.userOrgs.values()) {
        for (const team of orgs.get(orgId)?.teams ?? []) if (!union.has(team.id)) union.set(team.id, team);
      }
      all = [...union.values()];
    }
    if (this.teamsCursorLost && url.searchParams.has('cursor')) {
      return sendJson(res, 200, { teams: [], nextCursor: null });
    }
    const rawLimit = Number(url.searchParams.get('limit') ?? 50);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 50;
    const start = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const page = all.slice(start, start + limit);
    const stamp = new Date(0).toISOString();
    return sendJson(res, 200, {
      teams: page.map((team) => ({
        id: team.id,
        slug: team.slug,
        name: team.name,
        // The kind and the key ride only when the fixture gave them: a team
        // without them is served as a hub that predates kinds serves it.
        ...(team.kind !== undefined ? { kind: team.kind } : {}),
        ...(team.projectKey !== undefined ? { projectKey: team.projectKey } : {}),
        membersCount: 0,
        isMember: false,
        createdAt: stamp,
        updatedAt: stamp
      })),
      nextCursor: start + limit < all.length ? String(start + limit) : null
    });
  }

  // ── POST /api/v1/orgs: create an org AS THE BEARER ────────────────────
  // Mirrors the hub's api/orgs.ts: the bearer's subject becomes the owner —
  // the body carries a name and nothing that could name another user.
  private async handleOrgCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = null;
    }
    this.orgCreateRequests.push({ auth: req.headers.authorization ?? null, body });
    if (this.orgCreateMode === 'network') {
      req.destroy();
      return;
    }
    if (this.orgCreateMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const record = bearer ? this.accessTokens.get(bearer) : undefined;
    if (!record || record.expMs <= Date.now() || !record.aud.includes(this.apiResource)) {
      return sendJson(res, 401, { error: { code: 'invalid_token', message: 'Unauthorized' } });
    }
    // The real hub's entrance rule (api/orgs.ts `orgCreateRefusal`): a tool
    // grant creates an organization ONLY with the dedicated scope. A legacy
    // grant (account:read), and one carrying account:write, are refused the
    // same way — 403 insufficient_scope, before the cap is even looked at.
    if (!record.scope.split(' ').includes(ORG_CREATE_SCOPE)) {
      return sendJson(res, 403, {
        error: {
          code: 'insufficient_scope',
          message: `This credential was not granted "${ORG_CREATE_SCOPE}"`
        }
      });
    }
    if (this.orgCreateMode === 'limit') {
      return sendJson(res, 403, { error: { code: 'org_limit_reached', message: 'cap' } });
    }
    if (this.orgCreateMode === 'forbidden') {
      return sendJson(res, 403, { error: { code: 'forbidden', message: 'sessions only' } });
    }
    const name = (body as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !name.trim()) {
      return sendJson(res, 400, { error: { code: 'validation_error', message: 'name' } });
    }
    const id = randomUUID();
    this.setUserOrg(record.sub, id, { name: name.trim(), role: 'owner' });
    if (this.orgCreateMode === 'commit_then_500') {
      return sendJson(res, 500, { error: { code: 'internal' } });
    }
    return sendJson(res, 201, {
      org: {
        id,
        name: name.trim(),
        role: 'owner',
        personal: false,
        status: 'active',
        isDefault: false,
        createdAt: new Date().toISOString()
      }
    });
  }

  /** The org ids the hub holds for a subject (what a test asserts creation against). */
  orgIdsOf(sub: string): string[] {
    return [...(this.userOrgs.get(sub)?.keys() ?? [])];
  }

  // ── POST /api/v1/auth/oauth2/token: both grants ───────────────────────
  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = new URLSearchParams(await readBody(req));
    this.lastTokenRequest = body;
    if (this.tokenDelayMs > 0) await new Promise((r) => setTimeout(r, this.tokenDelayMs));
    if (this.tokenMode === 'network') {
      req.destroy();
      return;
    }
    if (this.tokenMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (this.tokenMode === 'invalid_grant') {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'injected' });
    }
    if (this.tokenMode === 'invalid_client') {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'injected' });
    }
    if (this.tokenMode === 'hang') return this.park(res);

    const grantType = body.get('grant_type') ?? (body.get('code') ? 'authorization_code' : '');
    if (grantType === 'client_credentials') return this.handleClientCredentials(req, body, res);
    if (this.configuredClientSecret !== undefined && !this.clientAuthenticated(req, body)) {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'bad client credentials' });
    }
    if (grantType === 'refresh_token') return this.handleRefreshGrant(body, res);

    const fixture = this.codes.get(body.get('code') ?? '');
    if (!fixture) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'unknown code' });
    }
    const binding = this.codeBindings.get(body.get('code')!);
    this.codeBindings.delete(body.get('code')!);
    if (binding && binding.redirectUri !== body.get('redirect_uri')) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }
    const grantScope = this.codeScopes.get(body.get('code')!) ?? LEGACY_GRANT_SCOPE;
    this.codes.delete(body.get('code')!); // one-shot, like the real thing
    this.codeScopes.delete(body.get('code')!);
    // The code's fixture seeds the sub's org registry (the hub knows the
    // orgs its own users SSO from) — name/role from the fixture, while the
    // registry-level extras (`status`, `isDefault`, `teams` — managed via
    // `setUserOrg`) survive a re-login's re-seed.
    const previous = this.userOrgs.get(fixture.sub)?.get(fixture.workspaceId);
    this.setUserOrg(fixture.sub, fixture.workspaceId, {
      name: fixture.workspaceName === null ? null : (fixture.workspaceName ?? 'Fake Org'),
      role: fixture.role,
      ...(previous?.status !== undefined ? { status: previous.status } : {}),
      ...(previous?.isDefault !== undefined ? { isDefault: previous.isDefault } : {}),
      ...(previous?.teams !== undefined ? { teams: previous.teams } : {})
    });
    const clientId = body.get('client_id') ?? this.clientId;
    // A fresh code exchange is a FRESH grant: the real hub's new consent
    // mints a new family — a past reuse-detection teardown does not shadow
    // a re-login (the hub_grant_expired → browser-re-login heal path).
    this.deadFamilies.delete(`${fixture.sub}:${clientId}`);
    const resource = body.get('resource');
    // JWT iff the token request carries `resource` (checkResource →
    // isJwtAccessToken on the real hub); otherwise opaque.
    const accessToken =
      resource && !fixture.overrides?.forceOpaque
        ? await this.accessToken(fixture, resource, grantScope)
        : `opaque_${randomUUID()}`;
    const refreshToken = this.mintRefreshToken(fixture.sub, clientId, grantScope, fixture);
    return sendJson(res, 200, {
      access_token: accessToken,
      id_token: await this.idToken(fixture, clientId, binding?.nonce ?? null),
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: fixture.overrides?.expiresInSeconds ?? this.accessTokenTtlSeconds,
      scope: grantScope
    });
  }

  /**
   * The registry client's machine grant (the billing rail, §6): client auth
   * (basic, or client_id + client_secret in the body) on THIS tool's client,
   * scope `usage:write` only. Answers a bearer with no subject.
   */
  private handleClientCredentials(req: IncomingMessage, body: URLSearchParams, res: ServerResponse): void {
    const readings = presentedCredentials(req.headers.authorization, body, this.version);
    if (!readings.some(({ clientId }) => clientId === this.clientId)) {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'client auth required' });
    }
    if (!this.clientAuthenticated(req, body)) {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'bad secret' });
    }
    // The real hub (PRDCT-2625): the scope must be EXACTLY usage:write, and
    // the RFC 8707 resource must be the hub's own API resource.
    if (body.get('scope') !== 'usage:write') {
      return sendJson(res, 400, { error: 'invalid_scope', error_description: 'usage:write only' });
    }
    if (body.get('resource') !== this.apiResource) {
      return sendJson(res, 400, { error: 'invalid_target', error_description: 'resource must be the hub' });
    }
    this.machineTokenMints += 1;
    const token = `mach_${randomUUID()}`;
    this.machineTokens.set(token, {
      expMs: Date.now() + this.machineTokenTtlSeconds * 1000,
      scope: 'usage:write'
    });
    return sendJson(res, 200, {
      access_token: token,
      token_type: 'Bearer',
      expires_in: this.machineTokenTtlSeconds,
      scope: 'usage:write'
    });
  }

  private handleRefreshGrant(body: URLSearchParams, res: ServerResponse): void {
    const presented = body.get('refresh_token') ?? '';
    const clientId = body.get('client_id');
    this.refreshRequests.push({
      refreshToken: presented,
      resource: body.get('resource'),
      clientId
    });
    if (!clientId || !body.get('client_secret')) {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'client auth required' });
    }
    const record = this.refreshTokens.get(presented);
    if (!record) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'unknown refresh token' });
    }
    if (this.deadFamilies.has(record.family)) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'grant family revoked' });
    }
    if (record.rotatedOut) {
      // RFC 9700 REUSE DETECTION: presenting a rotated-out token is treated
      // as theft — the WHOLE (sub, client) family dies, current token
      // included. The single most important behavior this fake models.
      this.deadFamilies.add(record.family);
      return sendJson(res, 400, {
        error: 'invalid_grant',
        error_description: 'reuse detected — family revoked'
      });
    }
    record.rotatedOut = true;
    const rotated = this.mintRefreshToken(record.sub, record.clientId, record.scope, record.fixture);
    // The slow-but-alive hub: the rotation above is committed and the
    // answer never leaves. Whoever presented `presented` now holds a
    // rotated-out token without knowing it.
    if (this.tokenMode === 'commit_then_hang') return this.park(res);
    const resource = body.get('resource');
    const respond = async () => {
      const accessToken = resource
        ? await this.accessToken(
            { sub: record.sub, email: 'refresh@fake.hub', workspaceId: '', role: 'member' },
            resource,
            record.scope
          )
        : `opaque_${randomUUID()}`;
      // The real hub answers an id_token beside the access token when the grant holds `openid`, naming the
      // sign-in's session (`sid`) again.
      const withIdToken = !this.refreshOmitsIdToken && record.scope.split(/\s+/).includes('openid');
      const idToken = withIdToken
        ? await this.idToken(
            record.fixture ?? { sub: record.sub, email: 'refresh@fake.hub', workspaceId: '', role: 'member' },
            record.clientId
          )
        : undefined;
      sendJson(res, 200, {
        access_token: accessToken,
        ...(idToken ? { id_token: idToken } : {}),
        refresh_token: rotated,
        token_type: 'Bearer',
        expires_in: this.accessTokenTtlSeconds,
        scope: record.scope
      });
    };
    void respond();
  }

  /** Never answer; give up with a 504 long after any client timeout (nothing observes it). */
  private park(res: ServerResponse): void {
    const t = setTimeout(() => {
      if (!res.writableEnded) sendJson(res, 504, { error: 'parked' });
    }, this.tokenHangMs);
    t.unref();
  }

  // ── POST /api/v1/auth/oauth2/introspect: RFC 7662, read-only ──────────
  private async handleIntrospect(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = new URLSearchParams(await readBody(req));
    const token = body.get('token') ?? '';
    const clientId = body.get('client_id');
    this.introspectRequests.push({ token, hint: body.get('token_type_hint'), clientId });
    if (this.introspectDelayMs > 0) await new Promise((r) => setTimeout(r, this.introspectDelayMs));
    if (this.introspectMode === 'invalid_client') {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'injected' });
    }
    if (this.introspectMode === 'malformed') return sendJson(res, 200, { hello: 'world' });
    if (this.introspectMode === 'network') {
      req.destroy();
      return;
    }
    if (this.introspectMode === 'http500') return sendJson(res, 500, { error: { code: 'internal' } });
    if (!clientId || !body.get('client_secret')) {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'client auth required' });
    }
    // Refresh tokens only (the grant service's probe always hints it); an
    // access token is out of scope for this fake's introspection.
    const record = this.refreshTokens.get(token);
    if (
      !record ||
      record.clientId !== clientId ||
      record.rotatedOut ||
      this.deadFamilies.has(record.family)
    ) {
      return sendJson(res, 200, { active: false });
    }
    return sendJson(res, 200, {
      active: true,
      client_id: clientId,
      sub: record.sub,
      token_type: 'refresh_token'
    });
  }

  private mintRefreshToken(sub: string, clientId: string, scope: string, fixture?: HubUserFixture): string {
    const token = `rt_${randomUUID()}`;
    this.refreshTokens.set(token, {
      sub,
      clientId,
      family: `${sub}:${clientId}`,
      rotatedOut: false,
      scope,
      fixture
    });
    return token;
  }

  private signingKey(): HubKey {
    const key = this.keys[0];
    if (!key) throw new Error('fake hub has no signing key');
    return key;
  }

  private async accessToken(fixture: HubUserFixture, resource: string, scope: string): Promise<string> {
    const key = this.signingKey();
    const o = fixture.overrides ?? {};
    const rawAud = o.accessAud ?? [resource, `${this.issuer}/api/v1/auth/oauth2/userinfo`];
    const aud = Array.isArray(rawAud) ? rawAud : [rawAud];
    const now = Math.floor(Date.now() / 1000);
    const exp = now + (o.expiresInSeconds ?? this.accessTokenTtlSeconds);
    const token = await new SignJWT({
      // TRANSITIONAL advisory org claims (compat window) — never read by
      // the new login path; suites prove it.
      role: fixture.role,
      ...(fixture.workspaceId ? { workspace_id: fixture.workspaceId } : {}),
      ...(fixture.workspaceName === null ? {} : { workspace_name: fixture.workspaceName ?? 'Fake Org' }),
      email: fixture.email,
      azp: this.clientId,
      scope,
      aud
    })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid })
      .setSubject(fixture.sub)
      .setIssuer(o.iss ?? this.issuer)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .sign(key.privateKey);
    // Recorded so /api/v1/orgs can resolve the bearer to its subject —
    // with the REAL exp/aud so wrong-audience and expiry refuse honestly.
    this.accessTokens.set(token, { sub: fixture.sub, aud, expMs: exp * 1000, scope });
    this.fixturesBySub.set(fixture.sub, fixture);
    return token;
  }

  private async idToken(
    fixture: HubUserFixture,
    clientId: string,
    nonce: string | null = null
  ): Promise<string> {
    const key = this.signingKey();
    const o = fixture.overrides ?? {};
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      ...(o.idTokenOmitsPerson
        ? {}
        : {
            name: fixture.name ?? 'Fake Hub User',
            email: fixture.email,
            email_verified: fixture.emailVerified ?? true
          }),
      ...(nonce ? { nonce } : {}),
      ...(o.idTokenSid ? { sid: o.idTokenSid } : {}),
      aud: clientId
    })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid })
      .setSubject(o.idTokenSub ?? fixture.sub)
      .setIssuer(o.iss ?? this.issuer)
      .setIssuedAt(now)
      .setExpirationTime(now + (this.idTokenTtlSeconds ?? o.expiresInSeconds ?? 3600))
      .sign(key.privateKey);
  }
}

/**
 * The credentials a request presents, in the order the hub tries them. The
 * form is read the same by both hubs. A Basic header is raw to 1.6.22; the
 * current hub reads it form-decoded (RFC 6749 §2.3.1), then raw, for the tools
 * that still send it as 1.6.22 read it.
 */
function presentedCredentials(
  authorization: string | undefined,
  body: URLSearchParams,
  version: FakeHubVersion
): Array<{ clientId: string; clientSecret: string }> {
  const encoded = /^Basic\s+(.+)$/i.exec(authorization ?? '')?.[1];
  if (!encoded) {
    const clientId = body.get('client_id');
    const clientSecret = body.get('client_secret');
    return clientId && clientSecret ? [{ clientId, clientSecret }] : [];
  }
  const text = Buffer.from(encoded, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  if (colon <= 0 || colon === text.length - 1) return [];
  const raw = { clientId: text.slice(0, colon), clientSecret: text.slice(colon + 1) };
  if (version === '1.6.22') return [raw];
  try {
    const decode = (value: string) => decodeURIComponent(value.replace(/\+/g, ' '));
    return [{ clientId: decode(raw.clientId), clientSecret: decode(raw.clientSecret) }, raw];
  } catch {
    return [raw];
  }
}

async function newKey(): Promise<HubKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  return { kid: `kid_${randomUUID()}`, privateKey, publicJwk };
}

/** A fake tool's resource URL: the explicit one, else `<launch origin>/mcp` as a chassis derives its own. */
function toolResourceUrl(tool: FakeHubTool): string {
  return tool.resourceUrl ?? `${new URL(tool.launchUrl).origin}/mcp`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
