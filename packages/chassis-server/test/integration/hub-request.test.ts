import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createPlatform, type ToolDefinition } from '@antasphere/chassis-server';
import {
  FakeHub,
  LEGACY_GRANT_SCOPE,
  makeCreateTestApp,
  type FakeHubRouteRequest,
  type HubUserFixture,
  type TestApp as ChassisTestApp
} from '@antasphere/chassis-server/testing';
import { minimalTool, type MinimalBootResult, type ThingsDomain } from '../host/minimal-tool.js';
import {
  createDatabase,
  createTestApp,
  expectBootRefusal,
  host,
  readJson,
  startPostgres,
  type TestApp
} from './helpers.js';
import * as sso from './sso-helpers.js';

/**
 * The hub call end to end (PRDCT-6096), on the cloud edition against the
 * fake hub: a tool that declares `probes:manage` in its `hubScopes` slot asks
 * it at sign-in beside the fixed list (and a tool that declares none asks
 * exactly what it asked before), and its services reach a route of the hub's
 * `/api/v1` AS THE PERSON through `core.hub.request`, with the grant of the
 * ONE grant service the rest of the tool reads. Whatever the hub answers
 * comes back as an answer, sent once (a 403 for a grant without the scope, a
 * 404, a 409, a 500); only a refused token earns the one refresh and the one
 * retry; a dead grant, a person with no hub link, a dropped connection and a
 * hub that cannot refresh are refusals returned as values; a local instance
 * is not on a hub. The scope and the route are neutral names: the chassis
 * names no tool.
 */

const ORG = '77777777-aaaa-4bbb-8ccc-00000000f601';
const HUB_SECRET = 'integration-test-hub-secret-hub-request';
const SCOPE = 'probes:manage';
const PERSON: HubUserFixture = {
  sub: 'hub-user-request-person',
  email: 'request-person@example.com',
  name: 'Request Person',
  workspaceId: ORG,
  role: 'member',
  workspaceName: 'Request Org'
};
/** A grant from before the tool declared its scope. */
const LEGACY: HubUserFixture = {
  ...PERSON,
  sub: 'hub-user-request-legacy',
  email: 'request-legacy@example.com',
  name: 'Request Legacy',
  overrides: { scope: LEGACY_GRANT_SCOPE }
};
/** Revoked at the hub in the dead-grant test. */
const DOOMED: HubUserFixture = {
  ...PERSON,
  sub: 'hub-user-request-doomed',
  email: 'request-doomed@example.com',
  name: 'Request Doomed'
};
/** Whose refresh the hub fails to answer. */
const STRANDED: HubUserFixture = {
  ...PERSON,
  sub: 'hub-user-request-stranded',
  email: 'request-stranded@example.com',
  name: 'Request Stranded'
};
/** Signed in on the instance whose transport is a stub. */
const SEAMED: HubUserFixture = {
  ...PERSON,
  sub: 'hub-user-request-seamed',
  email: 'request-seamed@example.com',
  name: 'Request Seamed'
};
/** Whose token the hub call refreshes, and whose next membership read must not refresh again. */
const SHARED: HubUserFixture = {
  ...PERSON,
  sub: 'hub-user-request-shared',
  email: 'request-shared@example.com',
  name: 'Request Shared'
};
/** Signed in on the instance whose token-endpoint dial is raised. */
const TIMED: HubUserFixture = {
  ...PERSON,
  sub: 'hub-user-request-timed',
  email: 'request-timed@example.com',
  name: 'Request Timed'
};

/** The minimal tool, declaring one scope of its own at the hub. */
const declaredTool: ToolDefinition<Record<never, never>, ThingsDomain> = {
  ...minimalTool,
  hubScopes: [SCOPE]
};
const declaredBoot = createPlatform(declaredTool).boot;
const createDeclared = makeCreateTestApp(declaredBoot);
type DeclaredApp = ChassisTestApp<MinimalBootResult>;

/** The fixed list and `sso:connect` (the minimal tool declares a sibling), as a literal: what a tool declaring no scope asked before the slot. */
const BEFORE_THE_SLOT = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'account:read',
  'orgs:create',
  'sso:connect'
];

// A short reconcile window, so the dead-grant test reads the gate's verdict
// after the pass instead of the one cached at sign-in.
const RECONCILE_TTL_MS = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!host.hub)('the hub call: a tool’s services reach the hub as the person', () => {
  let container: StartedPostgreSqlContainer;
  let hub: FakeHub;
  let plain: TestApp;
  let declared: DeclaredApp;
  const cookies: Record<string, string> = {};
  const userIds: Record<string, string> = {};

  const cloudEnv = () => ({
    EDITION: 'cloud',
    HUB_ISSUER_URL: hub.issuer,
    HUB_CLIENT_ID: host.hubClientId,
    HUB_CLIENT_SECRET: HUB_SECRET
  });
  const dials = {
    webhookDials: { listenerTtlMs: 0, timeoutMs: 2000 },
    fleetOriginsDials: { refreshMs: 60_000, retryMs: 60_000, timeoutMs: 2000 },
    hubDials: { reconcileTtlMs: RECONCILE_TTL_MS }
  };

  const me = (app: { app: TestApp['app'] }, cookie: string) =>
    app.app.request('/api/v1/me', { headers: { cookie } });
  async function signIn(
    app: DeclaredApp,
    fixture: HubUserFixture
  ): Promise<{ cookie: string; userId: string }> {
    const cookie = await sso.ssoLogin(app as never, hub, fixture);
    const res = await me(app, cookie);
    expect(res.status).toBe(200);
    return { cookie, userId: (await readJson(res)).user.id as string };
  }

  beforeAll(async () => {
    [container, hub] = await Promise.all([
      startPostgres(),
      FakeHub.start({ clientId: host.hubClientId, clientSecret: HUB_SECRET })
    ]);
    [plain, declared] = await Promise.all([
      createTestApp(await createDatabase(container, 'request_plain'), cloudEnv(), dials),
      createDeclared(await createDatabase(container, 'request_declared'), cloudEnv(), dials)
    ]);
    for (const [name, fixture] of [
      ['person', PERSON],
      ['legacy', LEGACY],
      ['doomed', DOOMED],
      ['stranded', STRANDED],
      ['shared', SHARED]
    ] as const) {
      const signed = await signIn(declared, fixture);
      cookies[name] = signed.cookie;
      userIds[name] = signed.userId;
    }
  }, 240_000);

  afterEach(() => {
    hub.clearRoutes();
  });

  afterAll(async () => {
    await Promise.all([plain?.stop(), declared?.stop()]);
    await Promise.all([container?.stop(), hub?.stop()]);
  });

  it('1. a tool that declares no scope asks exactly what it asked before the slot', async () => {
    const { scope } = await sso.ssoInitiate(plain);
    expect(scope?.split(' ')).toEqual(BEFORE_THE_SLOT);
    expect(plain.hub.scopes).toEqual([]);
  });

  it('2. a tool that declares one asks it after that list; its services hold the same hub call', async () => {
    const { scope } = await sso.ssoInitiate(declared as never);
    expect(scope?.split(' ')).toEqual([...BEFORE_THE_SLOT, SCOPE]);
    expect(declared.hub.scopes).toEqual([SCOPE]);
    // Identity, compared as a boolean: a failing `toBe` on two boot objects makes vitest diff them out of memory.
    expect(declared.tool.hub === declared.hub).toBe(true);
  });

  it('3. a wrong declaration stops the boot, naming the slot, on a hub and on a local instance alike', async () => {
    const wrong = makeCreateTestApp(createPlatform({ ...minimalTool, hubScopes: ['two words'] }).boot);
    await expectBootRefusal(
      wrong(await createDatabase(container, 'request_wrong'), cloudEnv(), dials) as Promise<TestApp>,
      /hubScopes/
    );
    await expectBootRefusal(
      wrong(await createDatabase(container, 'request_wrong_local')) as Promise<TestApp>,
      /hubScopes/
    );
    const asked = makeCreateTestApp(createPlatform({ ...minimalTool, hubScopes: ['openid'] }).boot);
    await expectBootRefusal(
      asked(await createDatabase(container, 'request_wrong_asked'), cloudEnv(), dials) as Promise<TestApp>,
      /hubScopes/
    );
  });

  it('4. a request as the person: the hub sees them, their scope, the body and the organization', async () => {
    const seen: FakeHubRouteRequest[] = [];
    hub.route(
      'POST',
      '/probes',
      (request) => {
        seen.push(request);
        return { status: 201, body: { probe: { id: 'probe-1', name: 'one' } } };
      },
      { scope: SCOPE }
    );
    const before = hub.routeRequests.length;
    const outcome = await declared.hub.request(userIds.person!, {
      method: 'POST',
      path: '/probes',
      body: { name: 'one' }
    });
    expect(outcome).toEqual({ kind: 'answer', status: 201, body: { probe: { id: 'probe-1', name: 'one' } } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/probes', sub: PERSON.sub, workspaceId: null });
    expect(seen[0]!.scopes).toContain(SCOPE);
    expect(seen[0]!.body).toEqual({ name: 'one' });
    const added = hub.routeRequests.slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]!.auth).toMatch(/^Bearer /);
    expect(added[0]!.contentType).toBe('application/json');

    const inOrg = await declared.hub.request(userIds.person!, {
      method: 'POST',
      path: '/probes',
      body: { name: 'two' },
      hubOrgId: ORG
    });
    expect(inOrg).toEqual({ kind: 'answer', status: 201, body: { probe: { id: 'probe-1', name: 'one' } } });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.workspaceId).toBe(ORG);
    expect(seen[1]!.body).toEqual({ name: 'two' });
  });

  it('5. a grant without the scope gets the hub’s refusal, as an answer; the route never ran', async () => {
    const handler = vi.fn(() => ({ status: 201, body: {} }));
    hub.route('POST', '/probes', handler, { scope: SCOPE });
    const before = hub.routeRequests.length;
    const outcome = await declared.hub.request(userIds.legacy!, {
      method: 'POST',
      path: '/probes',
      body: { name: 'one' }
    });
    expect(outcome).toEqual({
      kind: 'answer',
      status: 403,
      body: { error: { code: 'insufficient_scope', message: expect.any(String) } }
    });
    expect(handler).not.toHaveBeenCalled();
    expect(hub.routeRequests.length - before).toBe(1);
  });

  it('6. a 404, a 409 and a 500 pass through as answers, each sent once', async () => {
    const before404 = hub.routeRequests.length;
    expect(await declared.hub.request(userIds.person!, { method: 'GET', path: '/nowhere' })).toEqual({
      kind: 'answer',
      status: 404,
      body: { error: 'not_found' }
    });
    // An undeclared path is the fake's own fallthrough: no declared route saw it.
    expect(hub.routeRequests.length).toBe(before404);

    hub.route('POST', '/probes', () => ({ status: 409, body: { error: { code: 'probe_exists' } } }), {
      scope: SCOPE
    });
    const before409 = hub.routeRequests.length;
    expect(
      await declared.hub.request(userIds.person!, { method: 'POST', path: '/probes', body: { name: 'x' } })
    ).toEqual({ kind: 'answer', status: 409, body: { error: { code: 'probe_exists' } } });
    expect(hub.routeRequests.length - before409).toBe(1);

    hub.route('DELETE', '/probes', () => ({ status: 500, body: { error: { code: 'internal' } } }));
    const before500 = hub.routeRequests.length;
    expect(await declared.hub.request(userIds.person!, { method: 'DELETE', path: '/probes' })).toEqual({
      kind: 'answer',
      status: 500,
      body: { error: { code: 'internal' } }
    });
    expect(hub.routeRequests.length - before500).toBe(1);
  });

  it('7. a token the hub no longer knows earns one refresh on the one grant service, and one retry', async () => {
    hub.route('GET', '/probes', () => ({ status: 200, body: { probes: [] } }), { scope: SCOPE });
    hub.expireAccessTokens(PERSON.sub);
    const refreshes = hub.refreshCount();
    const before = hub.routeRequests.length;
    expect(await declared.hub.request(userIds.person!, { method: 'GET', path: '/probes' })).toEqual({
      kind: 'answer',
      status: 200,
      body: { probes: [] }
    });
    expect(hub.refreshCount() - refreshes).toBe(1);
    const added = hub.routeRequests.slice(before);
    // The refused one (the cached token the hub forgot) and the retried one, with another token.
    expect(added).toHaveLength(2);
    expect(added[0]!.auth).not.toBe(added[1]!.auth);
  });

  it('8. a revoked grant is dead, and the rest of the tool reads the same verdict', async () => {
    hub.route('GET', '/probes', () => ({ status: 200, body: { probes: [] } }), { scope: SCOPE });
    hub.revokeGrants(DOOMED.sub);
    expect(await declared.hub.request(userIds.doomed!, { method: 'GET', path: '/probes' })).toEqual({
      kind: 'dead'
    });
    await sleep(RECONCILE_TTL_MS + 50);
    const res = await me(declared, cookies.doomed!);
    expect(res.status).toBe(401);
    expect((await readJson(res)).error.code).toBe('hub_grant_expired');
  });

  it('9. a person with no hub link has no grant; nothing is sent', async () => {
    const before = hub.routeRequests.length;
    expect(await declared.hub.request(randomUUID(), { method: 'GET', path: '/probes' })).toEqual({
      kind: 'no_grant'
    });
    expect(hub.routeRequests.length).toBe(before);
  });

  it('10. a dropped connection may have landed; a hub that cannot refresh did nothing', async () => {
    hub.route('POST', '/probes', () => 'drop', { scope: SCOPE });
    const before = hub.routeRequests.length;
    const started = Date.now();
    expect(
      await declared.hub.request(userIds.person!, { method: 'POST', path: '/probes', body: { name: 'x' } })
    ).toEqual({ kind: 'transient', mayHaveLanded: true });
    // A cut connection, not the request's budget (5 s) running out.
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(hub.routeRequests.length - before).toBe(1);

    hub.route('GET', '/probes', () => ({ status: 200, body: { probes: [] } }), { scope: SCOPE });
    hub.expireAccessTokens(STRANDED.sub);
    const mode = hub.tokenMode;
    hub.tokenMode = 'http500';
    try {
      expect(await declared.hub.request(userIds.stranded!, { method: 'GET', path: '/probes' })).toEqual({
        kind: 'transient',
        mayHaveLanded: false
      });
    } finally {
      hub.tokenMode = mode;
    }
  });

  it('11. a local instance is not on a hub, and declares nothing', async () => {
    const local = await createTestApp(await createDatabase(container, 'request_local'));
    try {
      expect(await local.hub.request('anyone', { method: 'GET', path: '/probes' })).toEqual({
        kind: 'not_on_hub'
      });
      expect(local.hub.scopes).toEqual([]);
    } finally {
      await local.stop();
    }
  });

  it('12. the transport seam: a suite stands in for the hub’s answers, and the hub hears nothing', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const hubRequestFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const seamed = await createDeclared(await createDatabase(container, 'request_seam'), cloudEnv(), {
      ...dials,
      hubRequestFetch: hubRequestFetch as unknown as typeof fetch
    });
    try {
      const { userId } = await signIn(seamed, SEAMED);
      const before = hub.routeRequests.length;
      expect(await seamed.hub.request(userId, { method: 'GET', path: '/probes?x=1' })).toEqual({
        kind: 'answer',
        status: 200,
        body: { ok: true }
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe(`${hub.issuer}/api/v1/probes?x=1`);
      expect((seen[0]!.init.headers as Record<string, string>).authorization).toMatch(/^Bearer /);
      expect(hub.routeRequests.length).toBe(before);
    } finally {
      await seamed.stop();
    }
  });

  it('13. the call reads the ONE grant service: a token it refreshed is the token the rest of the tool then uses', async () => {
    hub.route('GET', '/probes', () => ({ status: 200, body: { probes: [] } }), { scope: SCOPE });
    hub.expireAccessTokens(SHARED.sub);
    const refreshes = hub.refreshCount();
    expect(await declared.hub.request(userIds.shared!, { method: 'GET', path: '/probes' })).toEqual({
      kind: 'answer',
      status: 200,
      body: { probes: [] }
    });
    expect(hub.refreshCount() - refreshes).toBe(1);
    // After the window, /me's membership read finds the refreshed token in
    // the same service; a second grant service would refresh a second time.
    await sleep(RECONCILE_TTL_MS + 50);
    expect((await me(declared, cookies.shared!)).status).toBe(200);
    expect(hub.refreshCount() - refreshes).toBe(1);
  });

  it('14. the default budget of a send is the token-endpoint dial', async () => {
    const hubRequestFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const timed = await createDeclared(await createDatabase(container, 'request_timed'), cloudEnv(), {
      ...dials,
      hubDials: { ...dials.hubDials, tokenTimeoutMs: 7000 },
      hubRequestFetch: hubRequestFetch as unknown as typeof fetch
    });
    try {
      const { userId } = await signIn(timed, TIMED);
      const refreshes = hub.refreshCount();
      const spy = vi.spyOn(AbortSignal, 'timeout');
      try {
        expect(await timed.hub.request(userId, { method: 'GET', path: '/probes' })).toEqual({
          kind: 'answer',
          status: 200,
          body: { ok: true }
        });
        expect(spy).toHaveBeenCalledWith(7000);
        await timed.hub.request(userId, { method: 'GET', path: '/probes', timeoutMs: 1500 });
        expect(spy).toHaveBeenCalledWith(1500);
      } finally {
        spy.mockRestore();
      }
      // No refresh rode either call: the 7000 above is the send's, not the token endpoint's.
      expect(hub.refreshCount()).toBe(refreshes);
      expect(hubRequestFetch).toHaveBeenCalledTimes(2);
    } finally {
      await timed.stop();
    }
  });
});
