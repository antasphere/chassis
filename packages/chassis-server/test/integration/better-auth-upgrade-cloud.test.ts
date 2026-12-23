import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { symmetricDecrypt } from 'better-auth/crypto';
import { HubMachineToken } from '@antasphere/chassis-server';
import { FakeHub, type FakeHubVersion, type HubUserFixture } from '@antasphere/chassis-server/testing';
import { DEFAULT_GRANT_DIALS, HubGrantService } from '@antasphere/chassis-server/identity';
import { fixture, seed1622 } from './better-auth-1622.js';
import {
  createDatabase,
  createTestApp,
  extractCookie,
  host,
  readJson,
  startPostgres,
  type TestApp
} from './helpers.js';
import { expectFailedLogin, nextIp } from './sso-helpers.js';

/**
 * Better Auth 1.6.22 → 1.7.30 on a cloud instance (PRDCT-3824): the tool as a
 * client of the hub, whichever version of the hub it meets, and the doors of
 * the sign-in that must not have opened with the new version.
 */

/** What `openssl rand -base64 24` may give: the two hubs read it the same from the form only. */
const SECRET = 'int3gration/hub+secret/with+plus%25==';
const AUTH = '/api/v1/auth';
const NEW_ADDRESS = `http://localhost:3000${AUTH}/callback/antasphere`;
const OLD_ADDRESS = `http://localhost:3000${AUTH}/oauth2/callback/antasphere`;
const AUTH_SECRET = 'integration-test-secret-0123456789abcdef0123456789abcdef';

let container: StartedPostgreSqlContainer;

beforeAll(async () => {
  container = await startPostgres();
}, 240_000);
afterAll(async () => {
  await container?.stop();
});

const cloudEnv = (issuer: string, secret = SECRET) => ({
  EDITION: 'cloud',
  HUB_ISSUER_URL: issuer,
  HUB_CLIENT_ID: host.hubClientId,
  HUB_CLIENT_SECRET: secret
});
const post = (app: TestApp, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.app.request(`${AUTH}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers },
    body: JSON.stringify(body)
  });

/** The whole browser walk: the start, the hub's authorize page, the return. */
async function signIn(
  app: TestApp,
  hub: FakeHub,
  person: HubUserFixture,
  start: { path: string; body: Record<string, unknown> } = {
    path: '/sign-in/social',
    body: { provider: 'antasphere', callbackURL: '/files', errorCallbackURL: '/login' }
  }
): Promise<{ authorize: URL; callback: Response }> {
  const res = await post(app, start.path, start.body);
  const answer = await readJson(res);
  expect(res.status, JSON.stringify(answer)).toBe(200);
  const back = hub.answerAuthorize(answer.url, person);
  expect(back, `the hub does not know ${answer.url}`).not.toBeNull();
  const callback = await app.app.request(back!.replace('http://localhost:3000', ''), {
    headers: { cookie: extractCookie(res), 'x-forwarded-for': nextIp() }
  });
  return { authorize: new URL(answer.url), callback };
}

const personOf = (n: number): HubUserFixture => ({
  sub: `upgrade-person-${n}`,
  email: `person-${n}@upgrade.test`,
  name: `Person ${n}`,
  workspaceId: `17300000-aaaa-4bbb-8ccc-00000000000${n}`,
  role: 'member',
  workspaceName: `Upgrade Org ${n}`,
  overrides: { idTokenSid: `hub-session-${n}` }
});

// The registry of each hub, as it stands when this tool rolls: the current hub derives the new
// address from the old one by itself; a rolled-back one needs it listed.
const HUBS: Array<[FakeHubVersion, string[]]> = [
  ['1.7.30', [OLD_ADDRESS]],
  ['1.6.22', [OLD_ADDRESS, NEW_ADDRESS]]
];

describe.each(HUBS)('against a hub on Better Auth %s', (version, redirectUris) => {
  let hub: FakeHub;
  let app: TestApp;
  let databaseUrl: string;

  beforeAll(async () => {
    hub = await FakeHub.start({
      clientId: host.hubClientId,
      clientSecret: SECRET,
      hub: version,
      redirectUris
    });
    databaseUrl = await createDatabase(container, `ba_cloud_${version.replaceAll('.', '_')}`);
    app = await createTestApp(databaseUrl, cloudEnv(hub.issuer));
  });
  afterAll(async () => {
    await app?.stop();
    await hub?.stop();
  });

  it('a person signs in, returns to the new address, and is one account the second time', async () => {
    for (let round = 0; round < 2; round++) {
      const { authorize, callback } = await signIn(app, hub, personOf(1));
      expect(authorize.searchParams.get('redirect_uri')).toBe(NEW_ADDRESS);
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toBe('/files');
      const me = await app.app.request('/api/v1/me', { headers: { cookie: extractCookie(callback) } });
      expect((await readJson(me)).user.email).toBe('person-1@upgrade.test');
    }
    const { rows } = await app.db.pool.query(
      `SELECT account_id FROM account WHERE provider_id = 'antasphere'`
    );
    expect(rows).toEqual([{ account_id: 'upgrade-person-1' }]);
  });

  it('a silent start asks the hub prompt=none and nothing else, and its refusal lands quietly', async () => {
    const res = await post(app, '/sign-in/social', {
      provider: 'antasphere',
      callbackURL: '/files',
      additionalParams: { prompt: 'none' }
    });
    const url = new URL((await readJson(res)).url);
    expect(url.searchParams.get('prompt')).toBe('none');
    // The hub holds no session: with the state still there, and without it.
    for (const state of [`&state=${url.searchParams.get('state')}`, '']) {
      const back = await app.app.request(`${AUTH}/callback/antasphere?error=login_required${state}`, {
        headers: { cookie: extractCookie(res) }
      });
      expect(back.headers.get('location')).toBe('http://localhost:3000/login?error=login_required');
    }
  });

  it('the stored grant renews', async () => {
    const { rows } = await app.db.pool.query(`SELECT id FROM "user" WHERE email = 'person-1@upgrade.test'`);
    const grants = new HubGrantService({
      db: app.db.db,
      issuerUrl: hub.issuer,
      clientId: host.hubClientId,
      clientSecret: SECRET,
      tokenResource: `${hub.issuer}/mcp`,
      key: async () => AUTH_SECRET,
      connectionString: databaseUrl,
      logger: app.logger,
      dials: DEFAULT_GRANT_DIALS
    });
    const before = hub.refreshCount();
    expect((await grants.refresh(rows[0].id)).kind).toBe('ok');
    expect(hub.refreshCount()).toBe(before + 1);
  });

  it('the machine token mints', async () => {
    const machine = new HubMachineToken({
      issuerUrl: hub.issuer,
      clientId: host.hubClientId,
      clientSecret: SECRET,
      resource: `${hub.issuer}/mcp`,
      logger: app.logger
    });
    expect(await machine.get()).toMatch(/^mach_/);
  });

  it('a sign-out ends the tool session alone, and the hub leg stays the product’s own', async () => {
    const { callback } = await signIn(app, hub, personOf(1));
    const cookie = extractCookie(callback);
    const single = await app.app.request('/api/v1/sso/logout', { method: 'POST', headers: { cookie } });
    expect(single.status).toBe(200);
    expect((await readJson(single)).url).toContain(`${hub.issuer}/api/v1/auth/oauth2/end-session?`);

    const again = extractCookie((await signIn(app, hub, personOf(1))).callback);
    const plain = await post(app, '/sign-out', {}, { cookie: again });
    expect(plain.status).toBe(200);
    expect(plain.headers.get('location')).toBeNull();
    expect(await readJson(plain)).toEqual({ success: true });
  });
});

describe('a cloud instance that ran 1.6.22', () => {
  const old = fixture.cloud;
  let hub: FakeHub;
  let app: TestApp;
  let databaseUrl: string;

  beforeAll(async () => {
    hub = await FakeHub.start({
      clientId: host.hubClientId,
      clientSecret: old.hubClientSecret,
      redirectUris: [OLD_ADDRESS]
    });
    databaseUrl = await createDatabase(container, 'ba_cloud_from_1622');
    app = await createTestApp(databaseUrl, cloudEnv(hub.issuer, old.hubClientSecret));
    await seed1622(app.db.pool, old.rows);
    hub.setUserOrg(old.person.sub, old.person.workspaceId, { name: 'Fixture Org', role: 'member' });
  });
  afterAll(async () => {
    await app?.stop();
    await hub?.stop();
  });

  it('the stored grant is read and renews; the session opens the instance', async () => {
    const { rows } = await app.db.pool.query(
      `SELECT user_id, refresh_token FROM account WHERE provider_id = 'antasphere'`
    );
    const raw = await symmetricDecrypt({ key: AUTH_SECRET, data: rows[0].refresh_token });
    expect(raw).toMatch(/^rt_/);
    hub.adoptRefreshToken(raw, old.person);
    const me = await app.app.request('/api/v1/me', { headers: { cookie: old.sessionCookie } });
    expect(me.status).toBe(200);
    expect((await readJson(me)).user.email).toBe(old.person.email);
    expect(hub.refreshRequests.map((r) => r.refreshToken)).toContain(raw);
  });

  it('the returning person keeps their account row: none is added, the user is the same', async () => {
    const link = () =>
      app.db.pool.query(`SELECT id, user_id, account_id FROM account WHERE provider_id = 'antasphere'`);
    const before = (await link()).rows;
    const { callback } = await signIn(app, hub, old.person);
    expect(callback.headers.get('location')).toBe('/files');
    expect((await link()).rows).toEqual(before);
    const { rows } = await app.db.pool.query(`SELECT count(*)::int AS n FROM "user"`);
    expect(rows[0].n).toBe(old.rows.user!.length);
  });
});

describe('the doors of the sign-in', () => {
  const person = personOf(3);
  let hub: FakeHub;
  let app: TestApp;
  let cookie: string;

  beforeAll(async () => {
    hub = await FakeHub.start({
      clientId: host.hubClientId,
      clientSecret: SECRET,
      redirectUris: [OLD_ADDRESS]
    });
    app = await createTestApp(await createDatabase(container, 'ba_cloud_doors'), cloudEnv(hub.issuer));
    cookie = extractCookie((await signIn(app, hub, person)).callback);
  });
  afterAll(async () => {
    await app?.stop();
    await hub?.stop();
  });

  it('a caller adds prompt=none to the hub’s page and nothing else, by either road', async () => {
    const hostile = {
      callbackURL: '/files',
      loginHint: 'x@y.z',
      scopes: ['extra:scope'],
      additionalParams: {
        prompt: 'consent',
        login_hint: 'x@y.z',
        request_uri: 'https://evil.example',
        resource: 'https://evil.example/mcp',
        max_age: '0'
      },
      additionalData: { prompt: 'login', acr_values: 'x' }
    };
    const reference = [
      'client_id',
      'code_challenge',
      'code_challenge_method',
      'redirect_uri',
      'response_type',
      'scope',
      'state'
    ];
    for (const [path, headers] of [
      ['/sign-in/social', {}],
      ['/link-social', { cookie }]
    ] as const) {
      const res = await post(app, path, { provider: 'antasphere', ...hostile }, headers);
      const url = new URL((await readJson(res)).url);
      expect([...url.searchParams.keys()].sort(), path).toEqual(reference);
      // Extra scopes reach the hub as they always did: in front of ours, for the hub to judge.
      expect(url.searchParams.get('scope')!.split(' ')[0]).toBe('extra:scope');

      const silent = await post(
        app,
        path,
        {
          provider: 'antasphere',
          ...hostile,
          additionalParams: { ...hostile.additionalParams, prompt: 'none' }
        },
        headers
      );
      const silentUrl = new URL((await readJson(silent)).url);
      expect([...silentUrl.searchParams.keys()].sort(), path).toEqual([...reference, 'prompt'].sort());
      expect(silentUrl.searchParams.get('prompt')).toBe('none');
    }
  });

  it('a hub ID token is no entrance: not to sign in, not to link', async () => {
    // A genuine one, minted by the hub for this very tool a moment ago.
    const { rows } = await app.db.pool.query(`SELECT id_token FROM account WHERE provider_id = 'antasphere'`);
    const idToken = { token: rows[0].id_token as string };
    for (const [path, headers] of [
      ['/sign-in/social', {}],
      ['/link-social', { cookie }]
    ] as const) {
      const res = await post(app, path, { provider: 'antasphere', callbackURL: '/', idToken }, headers);
      expect(res.status, path).toBe(403);
      expect((await readJson(res)).code).toBe('id_token_signin_disabled');
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    // And with the hook out of the way, the provider itself verifies none.
    const context = await app.auth.$context;
    const provider = context.socialProviders.find((p) => p.id === 'antasphere')!;
    expect(provider.idToken).toBeUndefined();
  });

  it('the hub link cannot be removed by naming its row, nor its grant renewed through account-info', async () => {
    const accounts = await readJson(await app.app.request(`${AUTH}/list-accounts`, { headers: { cookie } }));
    const row = accounts.find((a: { providerId: string }) => a.providerId === 'antasphere');
    for (const body of [{ accountId: row.id }, { providerId: 'antasphere' }]) {
      const res = await post(app, '/unlink-account', body, { cookie });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect((await readJson(res)).code).toBe('hub_unlink_forbidden');
    }
    const info = await app.app.request(`${AUTH}/account-info?accountId=${row.id}`, { headers: { cookie } });
    expect(info.status).toBe(403);
    for (const path of ['/get-access-token', '/refresh-token']) {
      expect((await post(app, path, { accountId: row.id }, { cookie })).status, path).toBe(403);
    }
  });

  it('a value our rules cannot read is one the library refuses: no door opens on the difference', async () => {
    const accounts = await readJson(await app.app.request(`${AUTH}/list-accounts`, { headers: { cookie } }));
    const row = accounts.find((a: { providerId: string }) => a.providerId === 'antasphere');
    for (const [path, body] of [
      ...[1, 'x', null, []].flatMap((b) => [
        ['/sign-in/social', b] as const,
        ['/link-social', b] as const,
        ['/unlink-account', b] as const
      ]),
      ['/sign-in/social', { provider: ['antasphere'] }],
      ['/link-social', { provider: ['antasphere'] }],
      ['/unlink-account', { accountId: [row.id] }]
    ] as const) {
      const res = await post(app, path, body, { cookie });
      expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
    }
    expect((await app.db.pool.query(`SELECT 1 FROM account WHERE id = $1`, [row.id])).rows).toHaveLength(1);
    // The break-glass door: an address in a list is not an address.
    for (const body of [1, 'x', null, [], { email: [person.email], password: 'x' }]) {
      expect((await post(app, '/sign-in/email', body)).status, JSON.stringify(body)).toBe(403);
    }
    // A repeated parameter of the hub's answer reaches both as a list: an error, no session.
    for (const query of [
      'error=a&error=b&state=x',
      'code=a&code=b&state=x',
      `code=a&state=x&iss=${encodeURIComponent(hub.issuer)}&iss=https://elsewhere.example`
    ]) {
      const res = await app.app.request(`${AUTH}/callback/antasphere?${query}`);
      if (res.status === 302) expect(res.headers.get('location'), query).toContain('error=');
      else expect(res.status, query).toBe(400);
      expect(res.headers.get('set-cookie') ?? '', query).not.toContain('session_token=');
    }
  });

  it('a hub answer without the person’s email is refused, and creates nobody', async () => {
    const nobody = personOf(4);
    const { callback } = await signIn(app, hub, { ...nobody, overrides: { idTokenOmitsPerson: true } });
    await expectFailedLogin(app, callback, '/login?error=');
    const { rows } = await app.db.pool.query(
      `SELECT 1 FROM account WHERE account_id = $1 UNION ALL SELECT 1 FROM "user" WHERE email = $2`,
      [nobody.sub, nobody.email]
    );
    expect(rows).toHaveLength(0);
  });

  it('one hub identity on two people signs nobody in, and says so in words the login page has', async () => {
    const twin = personOf(6);
    const other = personOf(7);
    await signIn(app, hub, twin);
    await signIn(app, hub, other);
    await app.db.pool.query(
      `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
       SELECT 'shared-row', $1, 'antasphere', user_id, now(), now() FROM account WHERE account_id = $2`,
      [twin.sub, other.sub]
    );
    const { callback } = await signIn(app, hub, twin);
    await expectFailedLogin(app, callback, '/login?error=sso_identity_conflict');
    const { rows } = await app.db.pool.query(`SELECT count(*)::int AS n FROM account WHERE account_id = $1`, [
      twin.sub
    ]);
    expect(rows[0].n).toBe(2);
    await app.db.pool.query(`DELETE FROM account WHERE id = 'shared-row'`);
  });

  it('a callback naming another issuer is refused', async () => {
    const res = await post(app, '/sign-in/social', { provider: 'antasphere', callbackURL: '/files' });
    const back = new URL(hub.answerAuthorize((await readJson(res)).url, person)!);
    back.searchParams.set('iss', 'https://another-issuer.example');
    const callback = await app.app.request(back.pathname + back.search, {
      headers: { cookie: extractCookie(res) }
    });
    await expectFailedLogin(app, callback, '/login?error=issuer_mismatch');
  });

  it('a dashboard loaded before the bump still signs in: the old start is answered as the new one', async () => {
    const start = {
      path: '/sign-in/oauth2',
      body: {
        providerId: 'antasphere',
        callbackURL: '/files',
        errorCallbackURL: '/login',
        additionalData: { prompt: 'none', login_hint: 'x@y.z' }
      }
    };
    const { authorize, callback } = await signIn(app, hub, person, start);
    expect(authorize.searchParams.get('redirect_uri')).toBe(NEW_ADDRESS);
    expect(authorize.searchParams.get('prompt')).toBe('none');
    expect(authorize.searchParams.has('login_hint')).toBe(false);
    expect(callback.headers.get('location')).toBe('/files');

    // The same walls: another site's page, an unknown provider, a body that is no start.
    const crossSite = await post(app, start.path, start.body, { origin: 'https://evil.example' });
    expect(crossSite.status).toBe(403);
    expect((await post(app, start.path, { providerId: 'google', callbackURL: '/' })).status).toBe(404);
    expect((await post(app, start.path, [])).status).toBeGreaterThanOrEqual(400);
    // The library checks the return addresses itself, but not under NODE_ENV=test: switched on for
    // these two, as production has it.
    const context = (await app.auth.$context) as unknown as { skipOriginCheck: boolean };
    context.skipOriginCheck = false;
    try {
      for (const field of ['callbackURL', 'errorCallbackURL']) {
        const offsite = await post(app, start.path, { ...start.body, [field]: 'https://evil.example/' });
        expect(offsite.status, field).toBe(403);
      }
      expect((await post(app, start.path, start.body)).status).toBe(200);
    } finally {
      context.skipOriginCheck = true;
    }
  });

  it('a sign-in begun before the bump comes back to the login page, never to a missing one', async () => {
    const interrupted = await app.app.request(
      `${AUTH}/oauth2/callback/antasphere?code=c&state=s&iss=${encodeURIComponent(hub.issuer)}`
    );
    expect(interrupted.status).toBe(302);
    expect(interrupted.headers.get('location')).toBe(
      'http://localhost:3000/login?error=sso_sign_in_interrupted'
    );
    const refused = await app.app.request(`${AUTH}/oauth2/callback/antasphere?error=login_required&state=s`);
    expect(refused.headers.get('location')).toBe('http://localhost:3000/login?error=login_required');
  });
});

describe('a hub that does not answer', () => {
  const old = fixture.cloud;

  it('refusing connections: the tool boots and serves, says so at sign-in, and signs in once it is back', async () => {
    const first = await FakeHub.start({ clientId: host.hubClientId });
    const port = Number(new URL(first.issuer).port);
    await first.stop();

    const app = await createTestApp(
      await createDatabase(container, 'ba_cloud_hub_down'),
      cloudEnv(`http://127.0.0.1:${port}`)
    );
    let hub: FakeHub | undefined;
    try {
      await seed1622(app.db.pool, old.rows);
      const session = await app.app.request(`${AUTH}/get-session`, {
        headers: { cookie: old.sessionCookie }
      });
      expect((await readJson(session)).user.email).toBe(old.person.email);
      expect((await app.app.request(`${AUTH}/jwks`)).status).toBe(200);
      expect((await app.app.request('/readyz')).status).toBe(200);

      // The silent start of a login page must leave the person on it.
      const start = { provider: 'antasphere', callbackURL: '/files', additionalParams: { prompt: 'none' } };
      const refused = await post(app, '/sign-in/social', start);
      expect(refused.status).toBe(400);
      expect((await readJson(refused)).code).toBe('INVALID_OAUTH_CONFIGURATION');

      hub = await FakeHub.start({
        clientId: host.hubClientId,
        clientSecret: SECRET,
        redirectUris: [OLD_ADDRESS],
        port
      });
      const { callback } = await signIn(app, hub, personOf(5));
      expect(callback.headers.get('location')).toBe('/files');
    } finally {
      await app.stop();
      await hub?.stop();
    }
  });

  it('answering 503: the sign-in is not started', async () => {
    const ailing = createHttpServer((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    await new Promise<void>((resolve) => ailing.listen(0, '127.0.0.1', resolve));
    const address = ailing.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const app = await createTestApp(
      await createDatabase(container, 'ba_cloud_hub_503'),
      cloudEnv(`http://127.0.0.1:${port}`)
    );
    try {
      const refused = await post(app, '/sign-in/social', { provider: 'antasphere', callbackURL: '/' });
      expect(refused.status).toBe(400);
      expect((await readJson(refused)).code).toBe('INVALID_OAUTH_CONFIGURATION');
    } finally {
      await app.stop();
      ailing.close();
    }
  });

  it('accepting and never answering: the boot does not wait for it', async () => {
    const mute: Server = createServer(() => {});
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
    const address = mute.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const startedAt = Date.now();
    const app = await createTestApp(
      await createDatabase(container, 'ba_cloud_hub_mute'),
      cloudEnv(`http://127.0.0.1:${port}`)
    );
    try {
      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect((await app.app.request('/readyz')).status).toBe(200);
      const refused = await post(app, '/sign-in/social', { provider: 'antasphere', callbackURL: '/' });
      expect(refused.status).toBe(400);
    } finally {
      await app.stop();
      mute.close();
    }
  });
});
