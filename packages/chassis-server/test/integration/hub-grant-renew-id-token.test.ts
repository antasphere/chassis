import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { decodeJwt } from 'jose';
import { createDatabase, createTestApp, host, startPostgres, type TestApp } from './helpers.js';
import { FakeHub, type HubUserFixture } from '@antasphere/chassis-server/testing';
import * as sso from './sso-helpers.js';
import { DEFAULT_GRANT_DIALS, HubGrantService } from '@antasphere/chassis-server/identity';

/**
 * PRDCT-6831: `HubGrantService.renewIdentityToken`, the fresh identity token the sign-out presents when the one a
 * browser sign-in stored has expired. Against the stand-in hub's rotating token endpoint, on a real Postgres:
 *
 *  - it forces one renewal and answers the identity token of THAT answer (same person, same hub session);
 *  - null when the answer carries none, and null when the grant is dead (nothing presented);
 *  - the renewal rotates the refresh token as any other, and the row's `id_token` is left byte-equal: it stays the
 *    browser sign-in's;
 *  - two calls at once for one person share ONE renewal and answer the same token; two calls one after the other
 *    each make their own, and no finished call is kept;
 *  - no identity token is kept in memory, neither after an ordinary renewal nor after a completed call;
 *  - a grant without `openid` gets no identity token from the hub, so the call answers null (the grant still
 *    rotates).
 */

const OWNER = { email: 'owner@renewid.test', name: 'Op Renew', password: 'op-renew-password-123' };
const AUTH_SECRET = 'integration-test-secret-0123456789abcdef0123456789abcdef';
const ORG = '44444444-aaaa-4bbb-8ccc-000000000003';

const person: HubUserFixture = {
  sub: 'hub-renew-id-person',
  email: 'person@renewid.test',
  workspaceId: ORG,
  role: 'member',
  workspaceName: 'Renew Org',
  overrides: { idTokenSid: 'hub-session-renew-1' }
};
/** A person whose grant carries no `openid`: the hub's refresh answers no identity token for it. */
const noOpenid: HubUserFixture = {
  sub: 'hub-renew-id-no-openid',
  email: 'no-openid@renewid.test',
  workspaceId: ORG,
  role: 'member',
  workspaceName: 'Renew Org',
  overrides: { idTokenSid: 'hub-session-no-openid', scope: 'profile email offline_access account:read' }
};

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
let app: TestApp;
let connectionString: string;
let personId: string;

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

function makeService(fetchImpl?: typeof fetch): HubGrantService {
  return new HubGrantService({
    ...(fetchImpl ? { fetchImpl } : {}),
    db: app.db.db,
    issuerUrl: hub.issuer,
    clientId: host.hubClientId,
    clientSecret: 'integration-test-hub-secret-0001',
    tokenResource: `${hub.issuer}/mcp`,
    key: async () => AUTH_SECRET,
    connectionString,
    logger: app.logger,
    dials: { ...DEFAULT_GRANT_DIALS, tokenTimeoutMs: 3_000 }
  });
}

async function userIdOf(email: string): Promise<string> {
  const { rows } = await app.db.pool.query(`SELECT id FROM "user" WHERE email = $1`, [email]);
  return rows[0].id as string;
}

/** Expire the stored access token so the next demand takes the refresh path. */
async function staleStoredAccess(userId: string): Promise<void> {
  await app.db.pool.query(
    `UPDATE account SET access_token_expires_at = now() WHERE provider_id = 'antasphere' AND user_id = $1`,
    [userId]
  );
}

/** The identity tokens the service holds and the people it holds them for (private, read for the pin only). */
function heldInMemory(service: HubGrantService): { tokens: number; waiting: number } {
  return {
    tokens: (Reflect.get(service, 'renewedIdTokens') as Map<string, string>).size,
    waiting: (Reflect.get(service, 'idTokenWanted') as Set<string>).size
  };
}

async function hubRow(userId = personId): Promise<{ id_token: string | null; refresh_token: string | null }> {
  const { rows } = await app.db.pool.query(
    `SELECT id_token, refresh_token FROM account WHERE provider_id = 'antasphere' AND user_id = $1`,
    [userId]
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

beforeAll(async () => {
  [container, hub] = await Promise.all([startPostgres(), FakeHub.start({ clientId: host.hubClientId })]);
  connectionString = await createDatabase(container, 'hub_grant_renew_id');
  app = await createTestApp(connectionString, {
    EDITION: 'cloud',
    HUB_ISSUER_URL: hub.issuer,
    HUB_CLIENT_ID: host.hubClientId,
    HUB_CLIENT_SECRET: 'integration-test-hub-secret-0001'
  });
  const res = await app.app.request(
    '/api/v1/setup',
    json({ setupToken: 'integration-test-setup-token', instanceName: 'Renew', owner: OWNER })
  );
  expect(res.status).toBe(201);
  await sso.ssoLogin(app, hub, person);
  personId = await userIdOf(person.email);
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await Promise.all([container?.stop(), hub?.stop()]);
});

describe('HubGrantService.renewIdentityToken (PRDCT-6831)', () => {
  it("answers the renewal's identity token, rotates the refresh token, and never writes the identity token", async () => {
    const before = await hubRow();
    expect(before.id_token).toBeTruthy();
    const refreshes = hub.refreshCount();
    // A lifetime of its own, so the renewed token differs from the stored one even within the same second.
    hub.idTokenTtlSeconds = 7_200;
    let renewed: string | null;
    try {
      renewed = await makeService().renewIdentityToken(personId);
    } finally {
      hub.idTokenTtlSeconds = undefined;
    }
    expect(hub.refreshCount()).toBe(refreshes + 1);
    expect(renewed).toBeTruthy();
    expect(renewed).not.toBe(before.id_token);
    const claims = decodeJwt(renewed!);
    expect(claims.sid).toBe('hub-session-renew-1');
    expect(claims.sub).toBe(person.sub);
    expect(typeof claims.exp).toBe('number');
    expect(claims.exp! * 1000).toBeGreaterThan(Date.now() + 3_600_000);

    const after = await hubRow();
    expect(after.id_token).toBe(before.id_token);
    expect(after.refresh_token).toBeTruthy();
    expect(after.refresh_token).not.toBe(before.refresh_token);
  });

  it('answers null when the renewal answer carries no identity token (the renewal itself still happens)', async () => {
    const before = await hubRow();
    const refreshes = hub.refreshCount();
    hub.refreshOmitsIdToken = true;
    let renewed: string | null;
    try {
      renewed = await makeService().renewIdentityToken(personId);
    } finally {
      hub.refreshOmitsIdToken = false;
    }
    expect(renewed).toBeNull();
    expect(hub.refreshCount()).toBe(refreshes + 1);
    const after = await hubRow();
    expect(after.id_token).toBe(before.id_token);
    expect(after.refresh_token).not.toBe(before.refresh_token);
  });

  it('answers null when the grant is dead, presenting nothing', async () => {
    await app.db.pool.query(
      `UPDATE account SET refresh_token = NULL WHERE provider_id = 'antasphere' AND user_id = $1`,
      [personId]
    );
    const refreshes = hub.refreshCount();
    expect(await makeService().renewIdentityToken(personId)).toBeNull();
    expect(hub.refreshCount()).toBe(refreshes);
    await sso.ssoLogin(app, hub, person); // heal for any later case
  });

  it('two calls at once for one person share one renewal and answer the same token', async () => {
    const service = makeService();
    const refreshes = hub.refreshCount();
    hub.tokenDelayMs = 200; // hold the renewal so the second call arrives while the first runs
    let both: Array<string | null>;
    try {
      both = await Promise.all([service.renewIdentityToken(personId), service.renewIdentityToken(personId)]);
    } finally {
      hub.tokenDelayMs = 0;
    }
    expect(both[0]).toBeTruthy();
    expect(both[1]).toBe(both[0]);
    expect(decodeJwt(both[0]!).sid).toBe('hub-session-renew-1');
    expect(hub.refreshCount()).toBe(refreshes + 1);
  });

  it('two calls one after the other each make their own renewal, and no finished call is kept', async () => {
    const service = makeService();
    const flights = () =>
      (Reflect.get(service, 'idTokenFlights') as Map<string, Promise<string | null>>).size;
    const refreshes = hub.refreshCount();
    const first = await service.renewIdentityToken(personId);
    expect(flights()).toBe(0);
    const second = await service.renewIdentityToken(personId);
    expect(flights()).toBe(0);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(hub.refreshCount()).toBe(refreshes + 2);
  });

  it('keeps no identity token in memory: after an ordinary renewal, and after a completed call', async () => {
    const service = makeService();
    await staleStoredAccess(personId);
    const refreshes = hub.refreshCount();
    expect((await service.accessToken(personId)).kind).toBe('ok');
    expect(hub.refreshCount()).toBe(refreshes + 1); // a real renewal, whose answer carried an identity token
    expect(heldInMemory(service)).toEqual({ tokens: 0, waiting: 0 });

    expect(await service.renewIdentityToken(personId)).toBeTruthy();
    expect(heldInMemory(service)).toEqual({ tokens: 0, waiting: 0 });
  });

  it('a grant without openid: the hub answers no identity token, the call answers null, the grant rotates', async () => {
    await sso.ssoLogin(app, hub, noOpenid);
    const userId = await userIdOf(noOpenid.email);
    const before = await hubRow(userId);
    const answers: Array<{ hasIdToken: boolean }> = [];
    const recording: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (String(input).endsWith('/oauth2/token')) {
        const body = (await res.clone().json()) as { id_token?: unknown; access_token?: unknown };
        if (body.access_token) answers.push({ hasIdToken: body.id_token !== undefined });
      }
      return res;
    };
    expect(await makeService(recording).renewIdentityToken(userId)).toBeNull();
    expect(answers).toEqual([{ hasIdToken: false }]);
    const after = await hubRow(userId);
    expect(after.refresh_token).toBeTruthy();
    expect(after.refresh_token).not.toBe(before.refresh_token);
  });
});
