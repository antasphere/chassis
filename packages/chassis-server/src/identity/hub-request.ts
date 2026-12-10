import type { Logger } from '../logger.js';
import type { GrantAccess, HubGrantService } from './hub-grant.js';
import { HUB_SSO_CONNECT_SCOPE, HUB_SSO_SCOPES } from './hub-sso.js';

/**
 * The hub call (PRDCT-6096): a tool's service sends one request to the hub's
 * `/api/v1` AS A PERSON, with that person's own hub grant on this tool and
 * nothing more. It is what `POST /workspaces` does for one route
 * (`HubUserClient.createOrg`), opened to the tool's code for any route:
 *
 *  1. the instance must be on a hub (a cloud boot): a local instance answers
 *     `not_on_hub` and asks nobody;
 *  2. the token is the person's own, read through boot's ONE
 *     `HubGrantService` (its cache, its single-flighted refresh, its
 *     cross-replica lock and its presentation ledger): no second token path,
 *     no service key (the no-service-key rule of identity/hub-grant.ts);
 *  3. ONLY a 401 earns the one forced refresh and the one retry (the hub
 *     refused the token before it did anything). No other answer is sent a
 *     second time, and neither is a request that got no answer: the hub
 *     commits before it answers, so a blind second POST could do the act
 *     twice;
 *  4. whatever the hub answers comes back AS AN ANSWER, its status and its
 *     body: a 403, a 404, a 409 or a 500 is the tool's to read, the chassis
 *     gives none of them a meaning;
 *  5. everything that is not an answer is a REFUSAL, a value and never an
 *     exception: `not_on_hub`, `no_grant`, `dead`, `transient`.
 *
 * What the grant may do at the hub is decided at sign-in: the fixed scopes
 * (`HUB_SSO_SCOPES`) and the ones the tool declares in its `hubScopes` slot.
 * A grant minted before the tool declared a scope does not carry it: the hub
 * answers 403 `insufficient_scope`, which comes back as an answer, and one
 * browser sign-in mints a grant that does.
 *
 * Nothing here logs a token, a body or a query string.
 */

/** The methods a hub request may use. */
export type HubMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export const HUB_METHODS: ReadonlySet<string> = new Set<HubMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** One request on the hub's API. */
export interface HubRequest {
  method: HubMethod;
  /**
   * Relative to the hub's `/api/v1` (`/service-accounts`, `/teams?limit=50`).
   * A path that would leave it (an absolute URL, `//host`, a `..` segment) is
   * a programming error and is thrown, as a `TypeError`.
   */
  path: string;
  /** Sent as JSON. Not on a GET (a `TypeError`). */
  body?: unknown;
  /**
   * The hub organization the request runs in, sent as `X-Workspace-Id`: the
   * `centralAccountId` of one of the tool's workspaces. Absent, the hub
   * applies its own default for the person.
   */
  hubOrgId?: string | undefined;
  /**
   * The budget of ONE send, at most `MAX_HUB_REQUEST_TIMEOUT_MS`; the
   * instance's default otherwise. It is not the whole call's: reading the
   * person's token, and the renewal and the second send a 401 earns, each
   * run on their own budget.
   */
  timeoutMs?: number | undefined;
}

/** What the hub answered, whatever the status: the tool decides what a 403 or a 404 means. */
export interface HubAnswer {
  kind: 'answer';
  /** The hub's HTTP status, 2xx, 4xx and 5xx alike. */
  status: number;
  /** The answer's JSON body; null when it has none or when it is not JSON. */
  body: unknown;
}

/**
 * Why no answer came back. Always a value, never thrown.
 *
 *  - `not_on_hub`: this instance is not on a hub (a local stack, password
 *    accounts). Nothing was asked of anyone.
 *  - `no_grant`: the person holds no hub identity on this instance (an
 *    account that never signed in through the hub), so there is no grant to
 *    act with. Nothing was sent.
 *  - `dead`: the person's grant is gone (revoked, expired, refused at the
 *    hub's token endpoint, or never stored). One browser sign-in mints a new
 *    one. Nothing was done at the hub by this request.
 *  - `transient`: nothing definitive. `mayHaveLanded` says which side of the
 *    send it failed on: false when the hub's API did nothing (no token could
 *    be obtained, or the hub refused the token and the refresh did not
 *    answer); true when the send was attempted and no whole answer came back
 *    (a network failure, the timeout, an answer cut mid-body): the chassis
 *    cannot tell a request that never left from one the hub carried out, so
 *    a request that changes something may have landed all the same. The
 *    chassis never sends it again by itself.
 */
export type HubRequestRefusal =
  | { kind: 'not_on_hub' }
  | { kind: 'no_grant' }
  | { kind: 'dead' }
  | { kind: 'transient'; mayHaveLanded: boolean };

export type HubRequestOutcome = HubAnswer | HubRequestRefusal;

/** What a tool's services receive as `core.hub`. */
export interface ToolHub {
  /** The scopes the tool declared in its `hubScopes` slot, in order: what its sign-in asks the hub beside the fixed list. */
  readonly scopes: readonly string[];
  /**
   * One request on the hub's `/api/v1` as the person `userId` (the tool's own
   * user id, the `userId` of a principal). The person is named by the caller,
   * so that a job or a resumed step can act for the person who asked: name
   * the person who asked, never another.
   */
  request(userId: string, request: HubRequest): Promise<HubRequestOutcome>;
}

/** One send's default budget when boot names none: one deliberate act, awaited once. */
export const DEFAULT_HUB_REQUEST_TIMEOUT_MS = 5_000;
/** The ceiling of a request's own `timeoutMs`. */
export const MAX_HUB_REQUEST_TIMEOUT_MS = 60_000;

/** An OAuth scope token (RFC 6749 §3.3): printable ASCII without the space, the double quote and the backslash. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/** What every sign-in asks already: the fixed list, and the scope the `siblings` slot earns. */
const ALREADY_ASKED: ReadonlySet<string> = new Set<string>([...HUB_SSO_SCOPES, HUB_SSO_CONNECT_SCOPE]);

/**
 * The `hubScopes` slot checked once at boot, on every edition: a list of
 * scope tokens, none twice, none that the sign-in asks already (the fixed
 * list, or `sso:connect`, which the `siblings` slot earns). A wrong
 * declaration stops the boot naming the slot, never a sign-in that fails
 * later; what comes back is exactly what the tool ADDS to the sign-in.
 * Whether the hub lists a scope for this tool's client is the hub's to say,
 * at the authorize step.
 */
export function buildHubScopes(declared: unknown): readonly string[] {
  if (declared === undefined) return Object.freeze([]);
  if (!Array.isArray(declared)) {
    throw new Error('tool definition: `hubScopes` must be a list of scope names');
  }
  const seen = new Set<string>();
  for (const [i, scope] of declared.entries()) {
    if (typeof scope !== 'string' || !SCOPE_TOKEN.test(scope)) {
      throw new Error(
        `tool definition: \`hubScopes[${i}]\` must be a scope name (no space, quote or backslash)`
      );
    }
    if (ALREADY_ASKED.has(scope)) {
      throw new Error(
        `tool definition: \`hubScopes[${i}]\` names "${scope}", which every sign-in asks already or the \`siblings\` slot earns; declare only what the tool adds`
      );
    }
    if (seen.has(scope)) throw new Error(`tool definition: \`hubScopes\` declares "${scope}" twice`);
    seen.add(scope);
  }
  return Object.freeze([...seen]);
}

/** The request path checked against the hub's API: relative to `/api/v1`, never leaving it (the rule of the sibling call). */
function checkedPath(path: unknown): string {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    path.includes('#') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f\s]/.test(path)
  ) {
    throw new TypeError('hub request: the path must be a path of the hub’s /api/v1, like "/teams"');
  }
  const bare = path.split('?', 1)[0]!;
  for (const segment of bare.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new TypeError('hub request: the path is not a valid URL path');
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new TypeError('hub request: the path may not leave the hub’s /api/v1');
    }
  }
  return path;
}

/** A path without its query string: what a log line may carry. */
function pathOnly(path: string): string {
  return path.split('?', 1)[0]!;
}

/** A value fit for the `X-Workspace-Id` header: an id, never a line of its own. */
const HUB_ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface HubRequestsDeps {
  /** The scopes the tool declared (`buildHubScopes`). */
  scopes: readonly string[];
  /**
   * The hub side; null on an instance that is not on a hub. `grant` is boot's
   * ONE `HubGrantService`, never a second one.
   */
  hub: {
    grant: Pick<HubGrantService, 'accessToken' | 'invalidateAccess' | 'refresh'>;
    /** The hub's issuer URL (`HUB_ISSUER_URL`): its `/api/v1` lives under it. */
    issuerUrl: string;
  } | null;
  logger: Logger;
  /** The default per-request budget (DEFAULT_HUB_REQUEST_TIMEOUT_MS). */
  timeoutMs?: number | undefined;
  /** Test seam (`BootOverrides.hubRequestFetch`). */
  fetchImpl?: typeof fetch | undefined;
}

type Sent = { kind: 'answered'; status: number; body: unknown } | { kind: 'lost' };

export class HubRequests implements ToolHub {
  readonly scopes: readonly string[];
  private readonly base: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly deps: HubRequestsDeps) {
    this.scopes = Object.freeze([...deps.scopes]);
    this.base = deps.hub ? deps.hub.issuerUrl.replace(/\/+$/, '') + '/api/v1' : null;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_HUB_REQUEST_TIMEOUT_MS;
  }

  async request(userId: string, request: HubRequest): Promise<HubRequestOutcome> {
    // The programming errors first, on every edition: a wrong call is thrown
    // where it is written, never answered as a refusal that reads like the hub's.
    if (typeof userId !== 'string' || userId === '') {
      throw new TypeError('hub request: the person is named by their user id');
    }
    const { method, hubOrgId } = request;
    if (!HUB_METHODS.has(method)) {
      throw new TypeError(`hub request: ${String(method)} is not one of GET, POST, PUT, PATCH, DELETE`);
    }
    const path = checkedPath(request.path);
    if (method === 'GET' && request.body !== undefined) {
      throw new TypeError('hub request: a GET carries no body');
    }
    if (hubOrgId !== undefined && (typeof hubOrgId !== 'string' || !HUB_ORG_ID.test(hubOrgId))) {
      throw new TypeError('hub request: hubOrgId must be a hub organization id');
    }
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('hub request: timeoutMs must be a positive number of milliseconds');
    }
    let payload: string | undefined;
    if (request.body !== undefined) {
      payload = JSON.stringify(request.body);
      if (payload === undefined) throw new TypeError('hub request: the body must be a JSON value');
    }

    const hub = this.deps.hub;
    if (!hub || this.base === null) return { kind: 'not_on_hub' };

    const outcome = await this.converse(hub.grant, userId, {
      method,
      url: this.base + path,
      payload,
      hubOrgId,
      timeoutMs: Math.min(timeoutMs, MAX_HUB_REQUEST_TIMEOUT_MS)
    });
    const line = {
      method,
      path: pathOnly(path),
      outcome: outcome.kind,
      ...(outcome.kind === 'answer' ? { status: outcome.status } : {}),
      ...(outcome.kind === 'transient' ? { mayHaveLanded: outcome.mayHaveLanded } : {})
    };
    this.deps.logger[outcome.kind === 'answer' ? 'info' : 'warn'](line, 'hub: a request as the person ended');
    return outcome;
  }

  private async converse(
    grant: NonNullable<HubRequestsDeps['hub']>['grant'],
    userId: string,
    wire: Wire
  ): Promise<HubRequestOutcome> {
    const access = await grant.accessToken(userId);
    if (access.kind !== 'ok') return refusalOf(access, false);

    let sent = await this.send(access.accessToken, wire);
    if (sent.kind === 'lost') return { kind: 'transient', mayHaveLanded: true };
    if (sent.status === 401) {
      // The hub refused the token before it did anything: ONE forced
      // refresh, ONE retry. The refresh itself classifies the grant
      // (`invalid_grant` marks it dead, inside HubGrantService).
      grant.invalidateAccess(userId);
      const refreshed = await grant.refresh(userId);
      if (refreshed.kind !== 'ok') return refusalOf(refreshed, false);
      sent = await this.send(refreshed.accessToken, wire);
      if (sent.kind === 'lost') return { kind: 'transient', mayHaveLanded: true };
      if (sent.status === 401) {
        this.deps.logger.error(
          { method: wire.method },
          'hub: the hub refused a FRESHLY refreshed token; it is rejecting this tool’s grants'
        );
      }
    }
    return { kind: 'answer', status: sent.status, body: sent.body };
  }

  /** One send, never repeated here: an answer of any status, or `lost` when none came back whole. */
  private async send(token: string, wire: Wire): Promise<Sent> {
    try {
      const response = await this.fetchImpl(wire.url, {
        method: wire.method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(wire.payload !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(wire.hubOrgId !== undefined ? { 'x-workspace-id': wire.hubOrgId } : {})
        },
        ...(wire.payload !== undefined ? { body: wire.payload } : {}),
        // The hub's API answers, it never sends elsewhere: a redirect followed with the person's token would carry it there.
        redirect: 'manual',
        signal: AbortSignal.timeout(wire.timeoutMs)
      });
      // The body is read under the same budget: an answer cut mid-body is no answer.
      const text = await response.text();
      let body: unknown = null;
      if (text !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      return { kind: 'answered', status: response.status, body };
    } catch (err) {
      this.deps.logger.warn(
        { err, method: wire.method },
        'hub: a request as the person got no answer; it may or may not have landed'
      );
      return { kind: 'lost' };
    }
  }
}

interface Wire {
  method: HubMethod;
  url: string;
  payload: string | undefined;
  hubOrgId: string | undefined;
  timeoutMs: number;
}

/** A grant verdict that is not a token, as the refusal a tool reads. */
function refusalOf(access: Exclude<GrantAccess, { kind: 'ok' }>, mayHaveLanded: boolean): HubRequestRefusal {
  if (access.kind === 'no_link') return { kind: 'no_grant' };
  if (access.kind === 'grant_dead') return { kind: 'dead' };
  return { kind: 'transient', mayHaveLanded };
}
