import type {
  ApiKeyCreateOf,
  ApiKeyCreatedOf,
  ApiKeyInfoOf,
  AuditEntry,
  AuditVia,
  BreakGlassClaimOwnership,
  BreakGlassClaimOwnershipRequest,
  BreakGlassResetTwoFactor,
  BreakGlassResetTwoFactorRequest,
  ChassisContract,
  CliAuthComplete,
  CliAuthCompletedOf,
  CliAuthRequest,
  CliAuthRequested,
  CliAuthRevoked,
  CliPackageRequest,
  DefaultWorkspace,
  DemoPass,
  DemoPassesList,
  DemoPassMint,
  DemoPassMinted,
  DemoPassRedeemed,
  DirectUpload,
  DirectUploadComplete,
  DirectUploadInit,
  FileInfo,
  InstanceInfo,
  InvitationAccept,
  InvitationCreate,
  InvitationCreated,
  InvitationInfo,
  InvitationLookup,
  MeResponseOf,
  Member,
  MemberChangeEmailLink,
  MemberChangeEmailLinkRequest,
  MemberResetLink,
  MemberUpdate,
  OnboardingDismissed,
  Project,
  ProjectCreate,
  ProjectEnsureResult,
  ProjectReleaseResult,
  ProjectMember,
  ProjectMemberAdd,
  ProjectMembersList,
  ProjectPersonMember,
  ProjectRole,
  ProjectsArchivedFilter,
  ProjectsList,
  ProjectTeamMember,
  ProjectUpdate,
  SetupRequest,
  SetupResponse,
  SsoCliConnect,
  SsoLogoutResponse,
  Team,
  TeamCreate,
  TeamMemberAdd,
  TeamMemberInfo,
  TeamMembersList,
  TeamsList,
  TeamUpdate,
  WebhookCatalog,
  WebhookDeliveriesList,
  WebhookDelivery,
  WebhookDeliveryStatus,
  WebhookEndpoint,
  WebhookEndpointCreate,
  WebhookEndpointCreated,
  WebhookEndpointUpdate,
  WebhooksList,
  WebhookSecretRotated,
  WebhookTestResult,
  Connection,
  ConnectionDeliveriesList,
  ConnectionFieldsUpdate,
  ConnectionSecret,
  ConnectionsList,
  ConnectionTestResult,
  ConnectionUrlMade,
  WorkspaceCreated,
  WorkspaceLook,
  WorkspaceRole,
  WorkspaceUpdate,
  WorkspaceUpdated,
  AppsList
} from '@antasphere/chassis-contract';

/**
 * The scope-carrying wire types, read off the chassis contract a tool instantiates
 * with its own scopes: `ChassisClient<Scope>` types them exactly as the tool's own
 * `ApiKeyInfo`, `MeResponse`… (same `z.infer` over the same `ChassisContract<Scope>`).
 */
type ApiKeyInfo<TScope extends string> = ApiKeyInfoOf<ChassisContract<TScope>>;
type ApiKeyCreate<TScope extends string> = ApiKeyCreateOf<ChassisContract<TScope>>;
type ApiKeyCreated<TScope extends string> = ApiKeyCreatedOf<ChassisContract<TScope>>;
type CliAuthCompleted<TScope extends string> = CliAuthCompletedOf<ChassisContract<TScope>>;
type MeResponse<TScope extends string> = MeResponseOf<ChassisContract<TScope>>;

/**
 * Thin typed client over /api/v1. Isomorphic: in the dashboard it rides the
 * same-origin session cookie; in Node/CLI contexts pass an API key.
 */

export class PlatformApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'PlatformApiError';
  }
}

export interface ClientOptions {
  /** Origin of the instance; '' (default) = same-origin (dashboard). */
  baseUrl?: string;
  /** API key (`<prefix>_<keyid>_<secret>`) for machine callers. */
  apiKey?: string;
  /**
   * Active workspace for EVERY credential kind (sent as X-Workspace-Id —
   * the user-scoped credential model): a caller in several workspaces names
   * which one their requests target; absent, the user's default membership
   * applies. Meaningful with the session cookie AND with user-scoped API
   * keys/OAuth tokens; a PINNED key rejects a mismatching value server-side
   * (403 workspace_mismatch). Mutable later via setWorkspace().
   */
  workspaceId?: string;
  fetch?: typeof globalThis.fetch;
  /**
   * Deadline for the JSON API calls, in milliseconds (default 30 000; 0
   * disables). Without one, a hung or throttling instance parks a CLI
   * invocation — or a dashboard request — forever: `fetch` has no default
   * timeout in Node or the browser.
   */
  timeoutMs?: number;
  /**
   * Deadline for the byte-streaming calls — a tool's assets, file content, the
   * workspace export (default 600 000; 0 disables). Separate because it
   * covers the whole body transfer, and an export is legitimately slow.
   */
  downloadTimeoutMs?: number;
  /**
   * Headers sent on EVERY call, merged in before the credential and the
   * workspace are set (so they can never replace either). For a Node caller
   * that holds a browser-style session: the CLI's owner-only commands send
   * the session `cookie` and the `origin` the server checks, and no key.
   */
  headers?: Record<string, string>;
}

/** Cursor-pagination params shared by every list endpoint. */
export interface ListParams {
  /** `nextCursor` from the previous page; omit for page 1. */
  cursor?: string;
  /** Page size (server default 50, max 100). */
  limit?: number;
}

export interface AuditListResponse {
  entries: AuditEntry[];
  nextCursor: string | null;
  /** How many entries match in all; counted on the first page only, null after it. */
  total: number | null;
}

/** Cursor pagination + the audit log's filters (every one optional, combined with AND). */
export interface AuditListParams extends ListParams {
  /** Free text, matched case-insensitively against the actor's email and the action. */
  q?: string;
  /** Actions or families: an item ending in `.` matches the family (`apikey.`). */
  action?: string[];
  /** How the actor authenticated. */
  actorVia?: AuditVia[];
  /** One user id, or `system` for the rows nobody signed. */
  actor?: string;
  resourceType?: string;
  resourceId?: string;
  /** ISO datetime: entries created at or after this instant. */
  from?: string;
  /** ISO datetime: entries created at or before this instant. */
  to?: string;
}

export interface InvitationAccepted {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

export interface FileUploaded {
  file: FileInfo;
  deduplicated: boolean;
}

/**
 * Options for the non-idempotent create calls. Setting `idempotencyKey`
 * (any client-chosen string ≤200 chars, e.g. a UUID) makes a retried create
 * replay the original response instead of double-creating (docs/security/security.md).
 */
export interface IdempotentRequestOptions {
  idempotencyKey?: string;
}

export function idempotencyHeader(opts: IdempotentRequestOptions): Record<string, string> | undefined {
  return opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : undefined;
}

/** Default deadline for the JSON API calls (ms). */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** Default deadline for the streaming download calls (ms). */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;

export class ChassisClient<TScope extends string> {
  protected readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private workspaceId: string | undefined;
  protected readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = options.baseUrl?.replace(/\/$/, '') ?? '';
    this.apiKey = options.apiKey;
    this.workspaceId = options.workspaceId;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.extraHeaders = { ...options.headers };
  }

  /**
   * The abort signal every call carries. `fetch` never times out on its
   * own, so a silent peer (or a hostile one holding the socket open) would
   * otherwise hang the caller indefinitely.
   */
  protected signal(kind: 'api' | 'download'): AbortSignal | undefined {
    const ms = kind === 'download' ? this.downloadTimeoutMs : this.timeoutMs;
    return ms > 0 ? AbortSignal.timeout(ms) : undefined;
  }

  /** Set (or clear) the active workspace all subsequent requests target. */
  setWorkspace(workspaceId: string | null): void {
    this.workspaceId = workspaceId ?? undefined;
  }

  /** Base headers shared by every call: the caller's own, then credential + active workspace. */
  protected baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...this.extraHeaders };
    if (this.apiKey) headers['authorization'] = `Bearer ${this.apiKey}`;
    if (this.workspaceId) headers['x-workspace-id'] = this.workspaceId;
    return headers;
  }

  protected async parse<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as T;

    const json = (await res.json().catch(() => null)) as
      { error?: { code?: string; message?: string; details?: unknown } } | T | null;

    if (!res.ok) {
      const errBody = (json ?? {}) as { error?: { code?: string; message?: string; details?: unknown } };
      throw new PlatformApiError(
        res.status,
        errBody.error?.code ?? 'unknown_error',
        errBody.error?.message ?? `Request failed with ${res.status}`,
        errBody.error?.details
      );
    }
    return json as T;
  }

  /** Append cursor-pagination params to a list path. */
  protected pathWithQuery(
    base: string,
    params: ListParams,
    extra: Record<string, string | undefined> = {}
  ): string {
    const query = new URLSearchParams();
    if (params.cursor) query.set('cursor', params.cursor);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    for (const [key, value] of Object.entries(extra)) if (value !== undefined) query.set(key, value);
    const qs = query.toString();
    return qs ? `${base}?${qs}` : base;
  }

  protected async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    const headers: Record<string, string> = { ...this.baseHeaders(), ...extraHeaders };
    if (body !== undefined) headers['content-type'] = 'application/json';

    const res = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      signal: this.signal('api'),
      // Always see live state: /instance flips setupRequired the moment the
      // wizard completes but is served with public max-age for CLI/MCP
      // discovery — the browser HTTP cache must not answer for the app.
      // (`cache` is a browser-only field; cast keeps this isomorphic under a
      // Node lib where RequestInit omits it.)
      cache: 'no-store',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    } as RequestInit);
    return this.parse<T>(res);
  }

  instance(): Promise<InstanceInfo> {
    return this.request('GET', '/instance');
  }

  setup(req: SetupRequest): Promise<SetupResponse> {
    return this.request('POST', '/setup', req);
  }

  me(): Promise<MeResponse<TScope>> {
    return this.request('GET', '/me');
  }

  /**
   * CLOUD EDITION only (404 on oss); sessions only (machines 403): record
   * the explicit first-run-welcome dismissal — flips /me's
   * `firstRunPending` to false, permanently. Idempotent.
   */
  dismissOnboarding(): Promise<OnboardingDismissed> {
    return this.request('POST', '/me/onboarding/dismiss');
  }

  /**
   * Choose the workspace a request naming none resolves to, or clear the
   * choice with `null` (the oldest active membership answers again). The
   * person's own setting, open to their keys under the write scope; a key
   * pinned to one workspace answers 403 `key_pinned`. On the cloud edition
   * the default is set on the account site: 403 `hub_managed` with
   * `details.manageUrl`. 404 for a workspace the caller is no active member of.
   */
  setDefaultWorkspace(workspaceId: string | null): Promise<DefaultWorkspace> {
    return this.request('PUT', '/me/default-workspace', { workspaceId });
  }

  /**
   * Create ANOTHER workspace with the caller as its owner. Sessions only
   * (API keys and OAuth bearers answer 403); offer it only while `/me`'s
   * `canCreateWorkspace` is true. Self-hosted creates it locally under the
   * operator's per-person cap; cloud creates the organization at Antasphere
   * as the caller. Either way `workspace.id` is the id to pass as
   * `X-Workspace-Id` (`setWorkspace`). Refusals (403 unless noted):
   * `session_required`, `guest_forbidden`, `workspace_creation_disabled`,
   * `workspace_limit_reached`, `hub_link_required`, `hub_unavailable`,
   * `hub_refused`, 401 `hub_grant_expired`, 401 `hub_reauth_required` (both
   * healed by signing in again), 400 `validation_error`, 429 `rate_limited`.
   */
  createWorkspace(
    name: string,
    opts: IdempotentRequestOptions & { look?: Partial<WorkspaceLook> } = {}
  ): Promise<WorkspaceCreated> {
    const { look, ...rest } = opts;
    return this.request('POST', '/workspaces', look ? { name, look } : { name }, idempotencyHeader(rest));
  }

  /**
   * PATCH /workspace — the ACTIVE workspace's name and look (owner/admin,
   * sessions only). A rename of a hub-origin workspace answers 403
   * `hub_managed` with `details.manageUrl`; its look is accepted.
   */
  updateWorkspace(body: WorkspaceUpdate): Promise<WorkspaceUpdated> {
    return this.request('PATCH', '/workspace', body);
  }

  /** Better Auth session probe — null when signed out. */
  async session(): Promise<{ user: { id: string; email: string; name: string } } | null> {
    return this.request('GET', '/auth/get-session');
  }

  signInEmail(email: string, password: string): Promise<{ user: { id: string } }> {
    return this.request('POST', '/auth/sign-in/email', { email, password });
  }

  signOut(): Promise<void> {
    return this.request('POST', '/auth/sign-out', {});
  }

  // ── CLI auth (browserless email-OTP → API key) ────────────────────────────

  /** Public: email a sign-in code. Generic success — silent about account existence. */
  cliAuthRequest(req: CliAuthRequest): Promise<CliAuthRequested> {
    return this.request('POST', '/cli/auth/request', req);
  }

  /**
   * Public: verify the code and mint an API key (the tool's read + write
   * scopes). The returned `key` appears only here.
   */
  cliAuthComplete(req: CliAuthComplete): Promise<CliAuthCompleted<TScope>> {
    return this.request('POST', '/cli/auth/complete', req);
  }

  /**
   * Revoke the PRESENTING API key (CLI logout). Self-revocation only: the
   * route names no key, so the credential can kill exactly itself. Requires
   * an API-key credential with the tool's write scope (sessions and OAuth
   * bearers are refused — the dashboard is their key-management surface).
   */
  cliAuthRevoke(): Promise<CliAuthRevoked> {
    return this.request('DELETE', '/cli/auth/key');
  }

  /**
   * Public, CLOUD EDITION only (404 on oss): exchange a hub-minted 120 s
   * connect JWT (the hub's /sso/tool-token response) for an API key
   * bound to the projected workspace — same grant and one-shot response
   * shape as cliAuthComplete. Each token works exactly once (jti).
   */
  ssoCliConnect(req: SsoCliConnect): Promise<CliAuthCompleted<TScope>> {
    return this.request('POST', '/sso/cli-connect', req);
  }

  /**
   * Public, CLOUD EDITION only (404 on oss): download the tool's own CLI
   * package (a gzipped tarball, `instance().cli` names it) on a hub-minted
   * exchange token, the same token and the same one-time rule as
   * ssoCliConnect. The token rides in the body and the client's API key is
   * NEVER sent: the route refuses a machine credential (403
   * `endpoint_not_allowed`). Raw Response so the caller can stream it; a
   * non-2xx answer throws PlatformApiError (401 `invalid_token`, 404
   * `cli_not_packaged`, 404 `not_found` on an instance without the route).
   */
  async downloadCliPackage(req: CliPackageRequest): Promise<Response> {
    const { authorization: _credential, ...headers } = this.baseHeaders();
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/cli/package`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      credentials: 'same-origin',
      signal: this.signal('download'),
      // Browser-only field; cast keeps this isomorphic under a Node lib.
      cache: 'no-store',
      body: JSON.stringify(req)
    } as RequestInit);
    if (!res.ok) {
      await this.parse(res); // throws PlatformApiError with the wire shape
    }
    return res;
  }

  /**
   * CLOUD EDITION only (404 on oss); sessions only (machines 403 — the
   * path is unlisted in the scope allowlist): single logout. The server
   * revokes the local session and clears the SSO hint cookie in this very
   * response; `url` is the hub end-session URL the browser must then VISIT
   * to end the hub anchor session (null = local signout only — go straight
   * to /login?signed_out=1).
   */
  ssoLogout(): Promise<SsoLogoutResponse> {
    return this.request('POST', '/sso/logout');
  }

  // ── Members ───────────────────────────────────────────────────────────────

  members(params: ListParams = {}): Promise<{ members: Member[]; nextCursor: string | null }> {
    return this.request('GET', this.pathWithQuery('/members', params));
  }

  updateMember(id: string, patch: MemberUpdate): Promise<Member> {
    return this.request('PATCH', `/members/${encodeURIComponent(id)}`, patch);
  }

  /**
   * Admin: delete a member's account (GDPR erasure). Sessions only — the
   * endpoint is unlisted in the machine scope allowlist, so API keys 403.
   * Files the member uploaded stay with the workspace.
   */
  deleteMember(id: string): Promise<Member> {
    return this.request('DELETE', `/members/${encodeURIComponent(id)}`);
  }

  /**
   * Remove a member from the workspace (admin+, sessions only): the
   * membership is switched off and their project grants and team seats are
   * deleted; the account stays. Invited back, the person starts with none.
   * Refused `hub_managed` on a hub-origin workspace (removal is the hub's).
   */
  removeMember(id: string): Promise<Member> {
    return this.request('POST', `/members/${encodeURIComponent(id)}/remove`);
  }

  /**
   * Owner: mint a one-time password reset link for a member (SMTP-free
   * recovery). Refused for a per-resource guest and for anyone who also belongs
   * to another workspace — the minted credential is global (PRDCT-1354).
   */
  createMemberResetLink(id: string, opts: IdempotentRequestOptions = {}): Promise<MemberResetLink> {
    return this.request(
      'POST',
      `/members/${encodeURIComponent(id)}/reset-link`,
      undefined,
      idempotencyHeader(opts)
    );
  }

  /**
   * Owner: mint a one-time email change link for a member (SMTP-free email
   * change). ⚠️ The link updates the email AND signs the member in — share
   * it with the target member only. Same refusals as the reset link (guest
   * targets, cross-workspace targets), plus the cloud edition closure.
   */
  createMemberChangeEmailLink(
    id: string,
    req: MemberChangeEmailLinkRequest,
    opts: IdempotentRequestOptions = {}
  ): Promise<MemberChangeEmailLink> {
    return this.request(
      'POST',
      `/members/${encodeURIComponent(id)}/change-email-link`,
      req,
      idempotencyHeader(opts)
    );
  }

  // ── Projects ──────────────────────────────────────────────────────────────
  // A project is a subgroup of the workspace with its own members and three
  // roles (viewer, editor, manager). A project the caller cannot read answers
  // 404; an archived one answers 409 `project_archived` to every change but
  // `unarchiveProject`. A project is never deleted.
  //
  // Every `id` below takes the project's id OR its slug (chassis 2.3.0): the
  // server tells them apart by shape, a slug is never shaped like an id.

  /** The caller's projects (every project for a workspace owner or admin). `archived`: `false` by default. */
  projects(params: ListParams & { archived?: ProjectsArchivedFilter } = {}): Promise<ProjectsList> {
    return this.request('GET', this.pathWithQuery('/projects', params, { archived: params.archived }));
  }

  /** The caller becomes the project's first manager. */
  createProject(req: ProjectCreate, opts: IdempotentRequestOptions = {}): Promise<Project> {
    return this.request('POST', '/projects', req, idempotencyHeader(opts));
  }

  project(id: string): Promise<Project> {
    return this.request('GET', `/projects/${encodeURIComponent(id)}`);
  }

  /**
   * The project a reference names, an id or a slug: the one resolver a tool's
   * own commands use before they call the tool's routes with `project.id`.
   * The same read as `project`, under the name that says what it is for; a
   * reference that names nothing the caller reads answers 404.
   */
  resolveProject(ref: string): Promise<Project> {
    return this.project(ref);
  }

  /**
   * The project of a slug, created when it is missing and the tool allows it
   * (`projectTeams.createOnDemand`, from the slug's project team at the hub,
   * for who sits in that team or runs the workspace). `created` says which.
   * 404 when there is no such project and none may be made for the caller.
   * Safe to repeat: two callers at once get the same project.
   */
  ensureProject(slug: string): Promise<ProjectEnsureResult> {
    return this.request('POST', '/projects/ensure', { slug });
  }

  updateProject(id: string, patch: ProjectUpdate): Promise<Project> {
    return this.request('PATCH', `/projects/${encodeURIComponent(id)}`, patch);
  }

  archiveProject(id: string): Promise<Project> {
    return this.request('POST', `/projects/${encodeURIComponent(id)}/archive`);
  }

  unarchiveProject(id: string): Promise<Project> {
    return this.request('POST', `/projects/${encodeURIComponent(id)}/unarchive`);
  }

  /**
   * Release a bound project from its project team (workspace owner or admin;
   * `id` is the project's id or its slug). The team's entry is dropped and the
   * slug cleared, so nothing binds the project again until it is given the
   * slug again; the project and its content stay. The team is free from then
   * on: on a tool that creates on demand, the slug may be taken by a new
   * project the next time a seated person asks for it (`ensureProject`), and
   * giving it back to this one then answers 409 `slug_taken`, whose
   * `details.heldBy` names the project that holds it. 409 `project_not_bound`
   * on a project bound to no team.
   */
  releaseProject(id: string): Promise<ProjectReleaseResult> {
    return this.request('POST', `/projects/${encodeURIComponent(id)}/release`);
  }

  projectMembers(id: string, params: ListParams = {}): Promise<ProjectMembersList> {
    return this.request('GET', this.pathWithQuery(`/projects/${encodeURIComponent(id)}/members`, params));
  }

  /**
   * Adds one of the workspace's own active members, by user id or by email,
   * or one of its teams by `teamId`: exactly one of the three. A team entry
   * gives every member of the team the role.
   */
  addProjectMember(
    id: string,
    req: ProjectMemberAdd,
    opts: IdempotentRequestOptions = {}
  ): Promise<ProjectMember> {
    return this.request('POST', `/projects/${encodeURIComponent(id)}/members`, req, idempotencyHeader(opts));
  }

  setProjectMemberRole(id: string, userId: string, role: ProjectRole): Promise<ProjectPersonMember> {
    return this.request(
      'PATCH',
      `/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
      { role }
    );
  }

  /** A manager removes anyone; any member removes themselves. */
  removeProjectMember(id: string, userId: string): Promise<ProjectPersonMember> {
    return this.request(
      'DELETE',
      `/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`
    );
  }

  /** Changes the role a team holds on a project (manager). */
  setProjectTeamRole(projectId: string, teamId: string, role: ProjectRole): Promise<ProjectTeamMember> {
    return this.request(
      'PATCH',
      `/projects/${encodeURIComponent(projectId)}/teams/${encodeURIComponent(teamId)}`,
      { role }
    );
  }

  /** Removes a team from a project (manager); its people keep their own entries. */
  removeProjectTeam(projectId: string, teamId: string): Promise<ProjectTeamMember> {
    return this.request(
      'DELETE',
      `/projects/${encodeURIComponent(projectId)}/teams/${encodeURIComponent(teamId)}`
    );
  }

  // ── Teams ─────────────────────────────────────────────────────────────────
  // A team is a named group of the workspace's own members, on both editions.
  // Every non-guest member reads them; owners and admins shape them. In a
  // workspace managed by the account site every write answers 403
  // `hub_managed` with `details.manageUrl`.

  /** The workspace's teams, newest first. */
  teams(params: ListParams = {}): Promise<TeamsList> {
    return this.request('GET', this.pathWithQuery('/teams', params));
  }

  team(id: string): Promise<Team> {
    return this.request('GET', `/teams/${encodeURIComponent(id)}`);
  }

  /** Owner or admin. The slug is derived from the name when absent. */
  createTeam(req: TeamCreate, opts: IdempotentRequestOptions = {}): Promise<Team> {
    return this.request('POST', '/teams', req, idempotencyHeader(opts));
  }

  updateTeam(id: string, patch: TeamUpdate): Promise<Team> {
    return this.request('PATCH', `/teams/${encodeURIComponent(id)}`, patch);
  }

  /** The memberships stay; answers the team's final snapshot. */
  deleteTeam(id: string): Promise<Team> {
    return this.request('DELETE', `/teams/${encodeURIComponent(id)}`);
  }

  teamMembers(id: string, params: ListParams = {}): Promise<TeamMembersList> {
    return this.request('GET', this.pathWithQuery(`/teams/${encodeURIComponent(id)}/members`, params));
  }

  /** Seats one of the workspace's own active members, by user id or by email. */
  addTeamMember(
    id: string,
    req: TeamMemberAdd,
    opts: IdempotentRequestOptions = {}
  ): Promise<TeamMemberInfo> {
    return this.request('POST', `/teams/${encodeURIComponent(id)}/members`, req, idempotencyHeader(opts));
  }

  /** Unseats a member; the workspace membership stays. */
  removeTeamMember(id: string, userId: string): Promise<TeamMemberInfo> {
    return this.request('DELETE', `/teams/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`);
  }

  // ── Webhooks ──────────────────────────────────────────────────────────────
  // URLs the workspace registers to be told, by a signed POST, when one of the
  // tool's events happens. Owners and admins manage them (a guest gets 403
  // `guest_forbidden`, a member 403 `forbidden`); every non-guest member reads
  // the catalog. A machine credential needs the tool's webhooks scope (the
  // catalog: its read scope). The signing secret is in two answers only, the
  // create and the rotation, and never again.

  /** The workspace's endpoints, newest first. */
  webhooks(params: ListParams = {}): Promise<WebhooksList> {
    return this.request('GET', this.pathWithQuery('/webhooks', params));
  }

  /** The event catalog: every event type, its subjects and the JSON Schema of its data. */
  webhookEvents(): Promise<WebhookCatalog> {
    return this.request('GET', '/webhooks/events');
  }

  // ── The Apps page (PRDCT-3493) ─────────────────────────────────────────────
  // The other tools of the organization: a browser session's alone (an API key
  // or an OAuth token is refused 403).

  /** The tools the caller may open, the account that signs them in, and where the list came from. */
  apps(): Promise<AppsList> {
    return this.request('GET', '/apps');
  }

  /** Owner or admin. The answer carries the signing secret (`whsec_…`), shown once. */
  createWebhook(
    req: WebhookEndpointCreate,
    opts: IdempotentRequestOptions = {}
  ): Promise<WebhookEndpointCreated> {
    return this.request('POST', '/webhooks', req, idempotencyHeader(opts));
  }

  webhook(id: string): Promise<WebhookEndpoint> {
    return this.request('GET', `/webhooks/${encodeURIComponent(id)}`);
  }

  /** Only the fields named change; at least one is required. */
  updateWebhook(id: string, req: WebhookEndpointUpdate): Promise<WebhookEndpoint> {
    return this.request('PATCH', `/webhooks/${encodeURIComponent(id)}`, req);
  }

  /** Deletes the endpoint and its delivery history; answers its final snapshot. */
  deleteWebhook(id: string): Promise<WebhookEndpoint> {
    return this.request('DELETE', `/webhooks/${encodeURIComponent(id)}`);
  }

  /** A new signing secret, shown once; the previous one signs until `previousSecretExpiresAt`. */
  rotateWebhookSecret(id: string): Promise<WebhookSecretRotated> {
    return this.request('POST', `/webhooks/${encodeURIComponent(id)}/rotate-secret`);
  }

  /** Sends a signed `webhook.ping` now; the outcome is on the answered delivery. */
  testWebhook(id: string): Promise<WebhookTestResult> {
    return this.request('POST', `/webhooks/${encodeURIComponent(id)}/test`);
  }

  /** An endpoint's deliveries, newest first, optionally by status. */
  webhookDeliveries(
    id: string,
    params: ListParams & { status?: WebhookDeliveryStatus } = {}
  ): Promise<WebhookDeliveriesList> {
    return this.request(
      'GET',
      this.pathWithQuery(`/webhooks/${encodeURIComponent(id)}/deliveries`, params, { status: params.status })
    );
  }

  webhookDelivery(id: string, deliveryId: string): Promise<WebhookDelivery> {
    return this.request(
      'GET',
      `/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}`
    );
  }

  // ── Connections ───────────────────────────────────────────────────────────
  // Every inbound webhook source and outbound key the tool declares, with its
  // state in the workspace (PRDCT-3773). The reads are every non-guest
  // member's; the writes an owner's or an admin's, and for a machine
  // credential under the tool's webhooks scope. No answer carries a secret;
  // the receiving URL is answered once, by `connectSource`.

  connections(): Promise<ConnectionsList> {
    return this.request('GET', '/connections');
  }

  connection(source: string): Promise<Connection> {
    return this.request('GET', `/connections/${encodeURIComponent(source)}`);
  }

  /** Makes or rotates the receiving URL of an inbound source: answered this once. */
  connectSource(source: string, opts: IdempotentRequestOptions = {}): Promise<ConnectionUrlMade> {
    return this.request(
      'POST',
      `/connections/${encodeURIComponent(source)}`,
      undefined,
      idempotencyHeader(opts)
    );
  }

  /** Stores the source's secret or key, sealed; a key source is probed first. */
  setConnectionSecret(source: string, req: ConnectionSecret): Promise<Connection> {
    return this.request('PUT', `/connections/${encodeURIComponent(source)}/secret`, req);
  }

  setConnectionFields(source: string, req: ConnectionFieldsUpdate): Promise<Connection> {
    return this.request('PATCH', `/connections/${encodeURIComponent(source)}`, req);
  }

  testConnection(source: string): Promise<ConnectionTestResult> {
    return this.request('POST', `/connections/${encodeURIComponent(source)}/test`);
  }

  disconnectSource(source: string): Promise<Connection> {
    return this.request('DELETE', `/connections/${encodeURIComponent(source)}`);
  }

  /**
   * Connects a sibling tool of the same hub AS THE PERSON (PRDCT-3774): the
   * receiving URL is registered on the sibling and the secret stored, in one
   * call, nothing answered but the connection; a re-run replaces both.
   */
  connectSibling(source: string): Promise<Connection> {
    return this.request('POST', `/connections/${encodeURIComponent(source)}/sibling`);
  }

  /** Disconnects a sibling source as the person: the endpoint deleted on the sibling, then the connection here. */
  disconnectSibling(source: string): Promise<Connection> {
    return this.request('DELETE', `/connections/${encodeURIComponent(source)}/sibling`);
  }

  /** The deliveries the door took for a source, newest first. */
  connectionDeliveries(source: string, params: ListParams = {}): Promise<ConnectionDeliveriesList> {
    return this.request(
      'GET',
      this.pathWithQuery(`/connections/${encodeURIComponent(source)}/deliveries`, params)
    );
  }

  /** Queues the same event again (same `eventId`, same payload) as a new delivery. */
  redeliverWebhook(id: string, deliveryId: string): Promise<WebhookDelivery> {
    return this.request(
      'POST',
      `/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`
    );
  }

  // ── Demo passes ───────────────────────────────────────────────────────────
  // A link that signs one member in without a password, for a demonstration.
  // The routes exist only while `instance().demoSignIn` is true (a self-hosted
  // instance whose operator turned DEMO_SIGN_IN on); otherwise they answer
  // 404 like any unknown path. Owner and session only: an admin or a member
  // gets 403 `forbidden`, an API key 403 before the route.

  /** Owner: the workspace's passes, newest first. Never carries a secret. */
  demoPasses(): Promise<DemoPassesList> {
    return this.request('GET', '/demo/passes');
  }

  /**
   * Owner: mint a pass for a member by address. The `secret` and the `url`
   * (`<instance>/demo#pass=…&to=…`) appear in this answer only. Refusals, in
   * this order: 404 `no_such_member`, 403 `owner_target`,
   * `demo_address_required`, `two_factor_enrolled`, `guest_target`,
   * `cross_workspace_target`, then 400 `invalid_demo_path` or
   * `validation_error` (a lifetime outside 1 to 10080 minutes).
   */
  mintDemoPass(req: DemoPassMint): Promise<DemoPassMinted> {
    return this.request('POST', '/demo/passes', req);
  }

  /** Owner: revoke a pass; revoking a revoked pass answers it again. */
  revokeDemoPass(id: string): Promise<DemoPass> {
    return this.request('DELETE', `/demo/passes/${encodeURIComponent(id)}`);
  }

  /**
   * Anyone holding a pass's secret: sign in as its person. Served by the
   * sign-in library (like `signInEmail`, no route contract), which sets the
   * session cookie on this very answer; in a browser, call it same-origin.
   * Every refusal of a pass is one 401 `invalid_demo_pass`, whatever the
   * reason; 429 `rate_limited` past 20 REFUSED tries in 15 minutes from one address.
   */
  redeemDemoPass(secret: string): Promise<DemoPassRedeemed> {
    return this.request('POST', '/auth/demo/redeem', { pass: secret });
  }

  // ── Break-glass (superadmin recovery, ADR 010) ────────────────────────────

  /**
   * Superadmin: make the caller (or a named existing user) an ACTIVE OWNER
   * of the workspace — creating, reactivating, or promoting the membership.
   * Adds an owner, never removes one. Sessions only: the endpoint is
   * unlisted in the machine scope allowlist (API keys/tokens 403), and the
   * calling session's VERIFIED email must be on SUPERADMIN_EMAILS.
   */
  breakGlassClaimOwnership(req: BreakGlassClaimOwnershipRequest = {}): Promise<BreakGlassClaimOwnership> {
    return this.request('POST', '/admin/break-glass/claim-ownership', req);
  }

  /** Superadmin: clear a locked-out user's 2FA (sessions only, audited). */
  breakGlassResetTwoFactor(req: BreakGlassResetTwoFactorRequest): Promise<BreakGlassResetTwoFactor> {
    return this.request('POST', '/admin/break-glass/reset-2fa', req);
  }

  // ── API keys ──────────────────────────────────────────────────────────────

  apiKeys(params: ListParams = {}): Promise<{ apiKeys: ApiKeyInfo<TScope>[]; nextCursor: string | null }> {
    return this.request('GET', this.pathWithQuery('/api-keys', params));
  }

  /** The returned `key` is the full secret — shown once, never retrievable. */
  createApiKey(
    req: ApiKeyCreate<TScope>,
    opts: IdempotentRequestOptions = {}
  ): Promise<ApiKeyCreated<TScope>> {
    return this.request('POST', '/api-keys', req, idempotencyHeader(opts));
  }

  revokeApiKey(id: string): Promise<ApiKeyInfo<TScope>> {
    return this.request('DELETE', `/api-keys/${encodeURIComponent(id)}`);
  }

  // ── Invitations ───────────────────────────────────────────────────────────

  invitations(
    params: ListParams = {}
  ): Promise<{ invitations: InvitationInfo[]; nextCursor: string | null }> {
    return this.request('GET', this.pathWithQuery('/invitations', params));
  }

  /** `acceptUrl` is always returned — email delivery is best-effort on top. */
  createInvitation(req: InvitationCreate, opts: IdempotentRequestOptions = {}): Promise<InvitationCreated> {
    return this.request('POST', '/invitations', req, idempotencyHeader(opts));
  }

  revokeInvitation(id: string): Promise<InvitationInfo> {
    return this.request('DELETE', `/invitations/${encodeURIComponent(id)}`);
  }

  /** Public: resolves an invitation token for the acceptance page. */
  lookupInvitation(token: string): Promise<InvitationLookup> {
    return this.request('GET', `/invitations/lookup?token=${encodeURIComponent(token)}`);
  }

  /** Public: accepts an invitation (creates the account when needed). */
  acceptInvitation(req: InvitationAccept): Promise<InvitationAccepted> {
    return this.request('POST', '/invitations/accept', req);
  }

  // ── Audit ─────────────────────────────────────────────────────────────────

  audit(params: AuditListParams = {}): Promise<AuditListResponse> {
    const query = new URLSearchParams();
    if (params.cursor) query.set('cursor', params.cursor);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.q) query.set('q', params.q);
    if (params.action?.length) query.set('action', params.action.join(','));
    if (params.actorVia?.length) query.set('actorVia', params.actorVia.join(','));
    if (params.actor) query.set('actor', params.actor);
    if (params.resourceType) query.set('resourceType', params.resourceType);
    if (params.resourceId) query.set('resourceId', params.resourceId);
    if (params.from) query.set('from', params.from);
    if (params.to) query.set('to', params.to);
    const qs = query.toString();
    return this.request('GET', qs ? `/audit?${qs}` : '/audit');
  }

  // ── Files ─────────────────────────────────────────────────────────────────

  files(params: ListParams = {}): Promise<{ files: FileInfo[]; nextCursor: string | null }> {
    return this.request('GET', this.pathWithQuery('/files', params));
  }

  /** Uploads raw bytes; the filename travels as a query param. */
  async uploadFile(
    name: string,
    body: Blob | ArrayBuffer | Uint8Array,
    contentType?: string
  ): Promise<FileUploaded> {
    const type =
      contentType ??
      (typeof Blob !== 'undefined' && body instanceof Blob && body.type
        ? body.type
        : 'application/octet-stream');
    const headers: Record<string, string> = { ...this.baseHeaders(), 'content-type': type };

    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/files?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      signal: this.signal('download'),
      body: body as unknown as RequestInit['body']
    } as RequestInit);
    return this.parse<FileUploaded>(res);
  }

  /**
   * Uploads bytes straight to the instance's bucket (PRDCT-6525; the instance
   * runs `FILES_DIRECT_UPLOAD=true`, else 404 `direct_upload_unavailable`):
   * the SHA-256 is computed here (Web Crypto), the start answers a presigned
   * PUT, the bytes go to the bucket with exactly the headers it signed (never
   * this client's credential or workspace headers), and the completion checks
   * and records them. Answers what `uploadFile` answers.
   */
  async uploadFileDirect(name: string, bytes: Uint8Array | Blob, contentType: string): Promise<FileUploaded> {
    const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(await bytes.arrayBuffer());
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buffer as BufferSource));
    const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    const started = await this.startDirectUpload({
      originalName: name,
      contentType,
      sizeBytes: buffer.byteLength,
      sha256
    });
    const put = await this.fetchImpl(started.url, {
      method: started.method,
      headers: started.headers,
      credentials: 'omit',
      signal: this.signal('download'),
      body: buffer as unknown as RequestInit['body']
    } as RequestInit);
    if (!put.ok) {
      throw new PlatformApiError(
        put.status,
        'direct_upload_put_failed',
        `The bucket refused the bytes (${put.status})`
      );
    }
    return this.completeDirectUpload({ token: started.token });
  }

  /** The first half of `uploadFileDirect`: the presigned PUT and the completion token. */
  startDirectUpload(req: DirectUploadInit): Promise<DirectUpload> {
    return this.request('POST', '/files/direct-uploads', req);
  }

  /** The last half of `uploadFileDirect`: check the bytes the PUT left and record the file. */
  completeDirectUpload(req: DirectUploadComplete): Promise<FileUploaded> {
    return this.request('POST', '/files/direct-uploads/complete', req);
  }

  deleteFile(id: string): Promise<FileInfo> {
    return this.request('DELETE', `/files/${encodeURIComponent(id)}`);
  }

  file(id: string): Promise<FileInfo> {
    return this.request('GET', `/files/${encodeURIComponent(id)}`);
  }

  /** URL of the streamed (Range-capable) content endpoint for a file. */
  fileContentUrl(id: string): string {
    return `${this.baseUrl}/api/v1/files/${encodeURIComponent(id)}/content`;
  }

  /**
   * Downloads a file's bytes with the client's own headers (credential and
   * active workspace). Raw Response so callers can stream it; a non-2xx
   * answer throws PlatformApiError like every other method. A browser anchor
   * on `fileContentUrl` cannot carry `X-Workspace-Id` (PRDCT-2426).
   */
  async downloadFileContent(id: string): Promise<Response> {
    return this.rawDownload(this.fileContentUrl(id));
  }

  /** The shared body of the streamed-download methods (the asset download's shape). */
  protected async rawDownload(url: string): Promise<Response> {
    const headers: Record<string, string> = this.baseHeaders();
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers,
      credentials: 'same-origin',
      signal: this.signal('download'),
      // Browser-only field; cast keeps this isomorphic under a Node lib.
      cache: 'no-store'
    } as RequestInit);
    if (!res.ok) {
      await this.parse(res); // throws PlatformApiError with the wire shape
    }
    return res;
  }

  // ── Workspace export ──────────────────────────────────────────────────────

  /** URL of the workspace export endpoint (admin+; keys need the tool's export scope). */
  workspaceExportUrl(): string {
    return `${this.baseUrl}/api/v1/workspace/export`;
  }

  /**
   * Downloads the full workspace export. Returns the raw Response so callers
   * can stream the zip (exports can be large — never buffer by default);
   * a non-2xx answer throws PlatformApiError like every other method.
   */
  async downloadExport(): Promise<Response> {
    const headers: Record<string, string> = this.baseHeaders();
    const res = await this.fetchImpl(this.workspaceExportUrl(), {
      method: 'GET',
      headers,
      credentials: 'same-origin',
      signal: this.signal('download'),
      // Browser-only field; cast keeps this isomorphic under a Node lib.
      cache: 'no-store'
    } as RequestInit);
    if (!res.ok) {
      await this.parse(res); // throws PlatformApiError with the wire shape
    }
    return res;
  }
}
