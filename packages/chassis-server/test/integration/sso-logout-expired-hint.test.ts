import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { decodeJwt } from 'jose';
import { createDatabase, createTestApp, readJson, startPostgres, type TestApp, host } from './helpers.js';
import { FakeHub, type HubUserFixture } from '@antasphere/chassis-server/testing';
import * as sso from './sso-helpers.js';

/**
 * PRDCT-6831: a sign-out from a tool always comes back to the tool. The hub does not act on an end-session request
 * whose `id_token_hint` expired too long ago, and keeps the person on its own page; the identity token stored at the
 * last browser sign-in lives hours while the tool's session lives 30 days. Through `POST /api/v1/sso/logout`:
 *
 *  - a stored identity token that has not expired is the hint, with no renewal at the hub;
 *  - an expired one is never presented: one renewal of the person's grant answers a fresh token for the same hub
 *    session, which becomes the hint; the row keeps the browser sign-in's token; the tool's session is revoked;
 *  - with the grant dead there is no hub leg (url null), and the tool's session is revoked all the same.
 */

const OWNER = { email: 'owner@expiredhint.test', name: 'Op Hint', password: 'op-hint-password-123' };
const ORG = '22222222-aaaa-4bbb-8ccc-000000000009';

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
let app: TestApp;

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

const fixture = (name: string): HubUserFixture => ({
  sub: `hub-${name}`,
  email: `${name}@expiredhint.test`,
  name,
  workspaceId: ORG,
  role: 'member',
  workspaceName: 'Hint Org',
  overrides: { idTokenSid: `hub-session-${name}` }
});

async function storedIdToken(email: string): Promise<string> {
  const { rows } = await app.db.pool.query(
    `SELECT a.id_token FROM account a JOIN "user" u ON u.id = a.user_id
     WHERE u.email = $1 AND a.provider_id = 'antasphere'`,
    [email]
  );
  expect(rows).toHaveLength(1);
  return rows[0].id_token as string;
}

/** Sign in with an identity token that lives 2 s, then wait until it has expired. */
async function signInWithExpiredIdToken(person: HubUserFixture): Promise<string> {
  hub.idTokenTtlSeconds = 2;
  let cookie: string;
  try {
    cookie = await sso.ssoLogin(app, hub, person);
  } finally {
    hub.idTokenTtlSeconds = undefined;
  }
  const exp = decodeJwt(await storedIdToken(person.email)).exp!;
  const wait = exp * 1000 - Date.now() + 250;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  return cookie;
}

beforeAll(async () => {
  [container, hub] = await Promise.all([startPostgres(), FakeHub.start({ clientId: host.hubClientId })]);
  app = await createTestApp(await createDatabase(container, 'sso_logout_expired_hint'), {
    EDITION: 'cloud',
    HUB_ISSUER_URL: hub.issuer,
    HUB_CLIENT_ID: host.hubClientId,
    HUB_CLIENT_SECRET: 'integration-test-hub-secret-0001',
    HUB_HINT_COOKIE_DOMAIN: 'tool.test'
  });
  const res = await app.app.request(
    '/api/v1/setup',
    json({ setupToken: 'integration-test-setup-token', instanceName: 'Hint', owner: OWNER })
  );
  expect(res.status).toBe(201);
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await Promise.all([container?.stop(), hub?.stop()]);
});

describe('POST /sso/logout: an expired stored identity token is never the hint (PRDCT-6831)', () => {
  it('presents the stored identity token while it has not expired, with no renewal at the hub', async () => {
    const person = fixture('fresh');
    const cookie = await sso.ssoLogin(app, hub, person);
    const stored = await storedIdToken(person.email);
    const refreshes = hub.refreshCount();

    const res = await app.app.request('/api/v1/sso/logout', { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(200);
    const { url } = await readJson(res);
    expect(new URL(url).searchParams.get('id_token_hint')).toBe(stored);
    expect(hub.refreshCount()).toBe(refreshes);
    expect((await app.app.request('/api/v1/me', { headers: { cookie } })).status).toBe(401);
  });

  it('presents a renewed identity token for the same hub session when the stored one has expired', async () => {
    const person = fixture('expired');
    const cookie = await signInWithExpiredIdToken(person);
    const stored = await storedIdToken(person.email);
    expect(decodeJwt(stored).exp! * 1000).toBeLessThanOrEqual(Date.now());
    const refreshes = hub.refreshCount();

    const res = await app.app.request('/api/v1/sso/logout', { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(200);
    const { url } = await readJson(res);
    expect(typeof url).toBe('string');
    const endSession = new URL(url);
    expect(`${endSession.origin}${endSession.pathname}`).toBe(`${hub.issuer}/api/v1/auth/oauth2/end-session`);
    const hint = endSession.searchParams.get('id_token_hint')!;
    expect(hint).not.toBe(stored);
    const claims = decodeJwt(hint);
    expect(claims.exp! * 1000).toBeGreaterThan(Date.now());
    expect(claims.sid).toBe('hub-session-expired');
    expect(hub.refreshCount()).toBe(refreshes + 1);
    // The row keeps the browser sign-in's identity token.
    expect(await storedIdToken(person.email)).toBe(stored);
    // The tool's own session is revoked: the same cookie is refused afterwards.
    expect((await app.app.request('/api/v1/me', { headers: { cookie } })).status).toBe(401);
  });

  it('answers no hub leg when the stored identity token expired and the grant is dead, and still revokes', async () => {
    const person = fixture('dead');
    const cookie = await signInWithExpiredIdToken(person);
    await app.db.pool.query(
      `UPDATE account SET refresh_token = NULL
       WHERE provider_id = 'antasphere' AND user_id = (SELECT id FROM "user" WHERE email = $1)`,
      [person.email]
    );
    const refreshes = hub.refreshCount();

    const res = await app.app.request('/api/v1/sso/logout', { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(200);
    expect((await readJson(res)).url).toBeNull();
    expect(hub.refreshCount()).toBe(refreshes);
    expect((await app.app.request('/api/v1/me', { headers: { cookie } })).status).toBe(401);
  });
});
