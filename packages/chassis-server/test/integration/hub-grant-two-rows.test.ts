import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { decodeJwt } from 'jose';
import { symmetricDecrypt } from 'better-auth/crypto';
import { createDatabase, createTestApp, host, startPostgres, type TestApp } from './helpers.js';
import {
  FakeHub,
  type HubUserFixture,
  LEGACY_GRANT_SCOPE,
  SSO_CONNECT_SCOPE
} from '@antasphere/chassis-server/testing';
import * as sso from './sso-helpers.js';
import { DEFAULT_GRANT_DIALS, HubGrantService } from '@antasphere/chassis-server/identity';

/**
 * PRDCT-6831: a person who holds TWO `account` rows of the hub's provider, on a real Postgres.
 *
 * Nothing in the schema forbids the second row, and the writers do not agree on which row they write: a browser
 * sign-in rewrites the one row better-auth finds, a rotation the row it read. The grant used to read « one row, no
 * order », which follows the table's physical order, and that order moves at every write. So after a COMPLETED
 * browser sign-in the service could keep presenting the other row's older sign-in, with the rights that one was
 * granted: a person who signed in again to get a right the tool had started to ask for never got it.
 *
 * The suite builds that state the way it happens (a sign-in from before the tool asked for a right, a second row,
 * a sign-in that carries the right) and pins, whatever the physical order of the two rows:
 *
 *  - the grant served is the latest browser sign-in's, from its callback on;
 *  - it stays so across rotations, which never present a rotated-out token;
 *  - a database that already holds two rows, the older one renewed after the latest sign-in, heals with no act
 *    from the person;
 *  - the sign-out's hint names the latest sign-in's hub session;
 *  - the command-line connect, which writes every row, leaves a grant that rotates cleanly;
 *  - a database where the connect's token was renewed on the OLDER row alone (the other state the old read left)
 *    heals too: the row that still holds the spent token is never presented, though it carries the later sign-in;
 *  - a row that can no longer be renewed never hides one that can, and the next browser sign-in is the one in use;
 *  - nothing deletes a row.
 */

const OWNER = { email: 'owner@tworows.test', name: 'Op Rows', password: 'op-rows-password-123' };
const AUTH_SECRET = 'integration-test-secret-0123456789abcdef0123456789abcdef';
const ORG = '44444444-aaaa-4bbb-8ccc-000000000002';

/** What the tool asked for before it needed the right, and after. */
const SCOPE_BEFORE = `${LEGACY_GRANT_SCOPE} teams:manage`;
const SCOPE_AFTER = `${SCOPE_BEFORE} ${SSO_CONNECT_SCOPE}`;

const person: HubUserFixture = {
  sub: 'hub-two-rows-person',
  email: 'person@tworows.test',
  workspaceId: ORG,
  role: 'owner',
  workspaceName: 'Two Rows Org'
};
/** The sign-in from before the tool asked for the right. */
const signInBefore: HubUserFixture = {
  ...person,
  overrides: { scope: SCOPE_BEFORE, idTokenSid: 'hub-session-before' }
};
/** The sign-in after: the same person, the right granted. */
const signInAfter: HubUserFixture = {
  ...person,
  overrides: { scope: SCOPE_AFTER, idTokenSid: 'hub-session-after' }
};

const COPY_ID = 'two-rows-second-account-row-0001';

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
let app: TestApp;
let connectionString: string;
let personId: string;
let firstRowId: string;
let cookieAfter: string;

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

function makeService(): HubGrantService {
  return new HubGrantService({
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

interface Row {
  id: string;
  refresh_token: string | null;
  access_token: string | null;
  sid: string | null;
}

/** The person's rows of the hub's provider, in the table's PHYSICAL order (what an unordered read follows). */
async function rows(): Promise<Row[]> {
  const res = await app.db.pool.query(
    `SELECT id, refresh_token, access_token, id_token FROM account
     WHERE provider_id = 'antasphere' AND user_id = $1 ORDER BY ctid`,
    [personId]
  );
  return (
    res.rows as Array<{
      id: string;
      refresh_token: string | null;
      access_token: string | null;
      id_token: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    refresh_token: r.refresh_token,
    access_token: r.access_token,
    sid: r.id_token ? ((decodeJwt(r.id_token).sid as string | undefined) ?? null) : null
  }));
}

/**
 * Put one row LAST in the table: the table is rewritten compact first (no freed slot left for a new row version to
 * land in), then the row is written, by default without changing a column, and Postgres puts its new version at
 * the end. The other row is then the one a read with no order answers first.
 */
async function moveLast(id: string, set = 'scope = scope'): Promise<void> {
  await app.db.pool.query(`VACUUM FULL account`);
  await app.db.pool.query(`UPDATE account SET ${set} WHERE id = $1`, [id]);
  expect((await rows()).at(-1)!.id).toBe(id);
  const unordered = await app.db.pool.query(
    `SELECT id FROM account WHERE user_id = $1 AND provider_id = 'antasphere' LIMIT 1`,
    [personId]
  );
  expect(unordered.rows[0].id).not.toBe(id);
}

/** Expire every stored access token of the person, so the next demand renews at the hub. */
async function expireStoredAccess(): Promise<void> {
  await app.db.pool.query(
    `UPDATE account SET access_token_expires_at = now() - interval '1 minute'
     WHERE provider_id = 'antasphere' AND user_id = $1`,
    [personId]
  );
}

/** The scopes of the token a FRESH service (no memory of an earlier demand) serves for the person. */
async function servedScopes(): Promise<string[]> {
  const access = await makeService().accessToken(personId);
  expect(access.kind).toBe('ok');
  if (access.kind !== 'ok') return [];
  return String(decodeJwt(access.accessToken).scope).split(' ');
}

/** The same, after a renewal at the hub: the scopes of the sign-in whose refresh token was presented. */
async function renewedScopes(): Promise<string[]> {
  await expireStoredAccess();
  const before = hub.refreshCount();
  const scopes = await servedScopes();
  expect(hub.refreshCount()).toBe(before + 1);
  return scopes;
}

beforeAll(async () => {
  [container, hub] = await Promise.all([startPostgres(), FakeHub.start({ clientId: host.hubClientId })]);
  connectionString = await createDatabase(container, 'hub_grant_two_rows');
  app = await createTestApp(connectionString, {
    EDITION: 'cloud',
    HUB_ISSUER_URL: hub.issuer,
    HUB_CLIENT_ID: host.hubClientId,
    HUB_CLIENT_SECRET: 'integration-test-hub-secret-0001'
  });
  const res = await app.app.request(
    '/api/v1/setup',
    json({ setupToken: 'integration-test-setup-token', instanceName: 'Two Rows', owner: OWNER })
  );
  expect(res.status).toBe(201);

  // 1. The sign-in from before the tool asked for the right: one row, as better-auth writes it.
  await sso.ssoLogin(app, hub, signInBefore);
  const { rows: users } = await app.db.pool.query(`SELECT id FROM "user" WHERE email = $1`, [person.email]);
  personId = users[0].id as string;
  const [first] = await rows();
  firstRowId = first!.id;

  // 2. The second row: a copy of the first under another id, the residue of two first links that raced. No
  //    constraint refuses it.
  await app.db.pool.query(
    `INSERT INTO account
     SELECT (jsonb_populate_record(NULL::account, to_jsonb(a) || jsonb_build_object('id', $2::text))).*
     FROM account a WHERE a.id = $1`,
    [firstRowId, COPY_ID]
  );
  expect((await rows()).map((r) => r.id)).toEqual([firstRowId, COPY_ID]);

  // An identity token's issue date is in whole seconds: the next sign-in must not share the first one's.
  await new Promise((resolve) => setTimeout(resolve, 1_100));

  // 3. The person signs in again, and the hub grants the right. better-auth rewrites ONE of the two rows.
  cookieAfter = await sso.ssoLogin(app, hub, signInAfter);
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await Promise.all([container?.stop(), hub?.stop()]);
});

describe('two account rows for one person: the grant is the latest browser sign-in’s', () => {
  it('the sign-in rewrote one row and left the other on the older sign-in', async () => {
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all.map((r) => r.sid).sort()).toEqual(['hub-session-after', 'hub-session-before']);
  });

  it('with the older sign-in’s row FIRST in the table, the grant served and renewed is the latest sign-in’s', async () => {
    const older = (await rows()).find((r) => r.sid === 'hub-session-before')!;
    const latest = (await rows()).find((r) => r.sid === 'hub-session-after')!;
    // The sign-in's own write moved its row last: the older row now comes first, the order in which a read with no
    // order answered the older sign-in.
    await moveLast(latest.id);
    expect((await rows())[0]!.id).toBe(older.id);

    expect(await servedScopes()).toContain(SSO_CONNECT_SCOPE);
    expect(await renewedScopes()).toContain(SSO_CONNECT_SCOPE);
  });

  it('with the older sign-in’s row LAST in the table, the same', async () => {
    const older = (await rows()).find((r) => r.sid === 'hub-session-before')!;
    await moveLast(older.id);

    expect(await servedScopes()).toContain(SSO_CONNECT_SCOPE);
    expect(await renewedScopes()).toContain(SSO_CONNECT_SCOPE);
  });

  it('rotations follow the row they wrote: three renewals in a row, none presents a rotated-out token', async () => {
    for (let i = 0; i < 3; i += 1) expect(await renewedScopes()).toContain(SSO_CONNECT_SCOPE);
    expect(hub.isFamilyDead(person.sub)).toBe(false);
    // The older sign-in's row was never presented: its refresh token is the one the first sign-in stored.
    const older = (await rows()).find((r) => r.sid === 'hub-session-before')!;
    expect(older.refresh_token).toBeTruthy();
  });

  it('a database that already held the two rows heals by itself: the older row written AFTER the latest sign-in is still not the one read', async () => {
    // Before the pick was a rule, the older row was the one read and renewed, so it is the row written last when
    // the fix arrives. The latest browser sign-in still wins, with no act from the person.
    const older = (await rows()).find((r) => r.sid === 'hub-session-before')!;
    await moveLast(older.id, `updated_at = now() + interval '1 hour'`);

    expect(await servedScopes()).toContain(SSO_CONNECT_SCOPE);
    expect(await renewedScopes()).toContain(SSO_CONNECT_SCOPE);
  });

  it('the sign-out’s hint names the latest sign-in’s hub session, whichever row comes first', async () => {
    const res = await app.app.request('/api/v1/sso/logout', {
      method: 'POST',
      headers: { cookie: cookieAfter }
    });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const hint = new URL(url).searchParams.get('id_token_hint')!;
    expect(decodeJwt(hint).sid).toBe('hub-session-after');
  });

  it('a command-line connect writes every row, and the grant it leaves rotates cleanly', async () => {
    // The connect path stores one refresh token on every row of the person. Whichever row the rule names holds it;
    // the rotation then writes that row, and the next read must name the same row again.
    const latest = (await rows()).find((r) => r.sid === 'hub-session-after')!;
    const raw = await symmetricDecrypt({ key: AUTH_SECRET, data: latest.refresh_token! });
    await makeService().acquireFromConnect(personId, raw);
    const after = await rows();
    expect(after).toHaveLength(2);
    expect(after.every((r) => r.refresh_token !== null)).toBe(true);

    for (let i = 0; i < 3; i += 1) {
      // Compact first, so the rotation's write lands last in the table: a read with no order would then answer the
      // OTHER row, which still holds the token the rotation just spent.
      await app.db.pool.query(`VACUUM FULL account`);
      const before = hub.refreshCount();
      const access = await makeService().accessToken(personId);
      expect(access.kind).toBe('ok');
      expect(hub.refreshCount()).toBe(before + 1);
      await expireStoredAccess();
    }
    expect(hub.isFamilyDead(person.sub)).toBe(false);
  });

  it('a database where the connect’s token was renewed on the OLDER row alone heals too: the spent token is never presented', async () => {
    // The other state the read with no order left behind. The connect wrote one refresh token on both rows; the
    // read then found the older sign-in's row first and renewed it alone. The latest sign-in's row still holds the
    // token that renewal spent: presenting it would end the person's sign-in at the hub.
    const latest = (await rows()).find((r) => r.sid === 'hub-session-after')!;
    const older = (await rows()).find((r) => r.sid === 'hub-session-before')!;
    // The token the connect brings is the one still alive. The case above left it on whichever row the rule named
    // when both rows tied, down to the id, and the first row's id is drawn at random: it is the row that holds an
    // access token, not always the latest sign-in's.
    const live = (await rows()).find((r) => r.access_token !== null)!;
    const raw = await symmetricDecrypt({ key: AUTH_SECRET, data: live.refresh_token! });
    await makeService().acquireFromConnect(personId, raw);
    const connectWrote = (await rows()).find((r) => r.id === latest.id)!.refresh_token!;
    // The old read, renewing the older row alone: the latest row is out of the read for that one renewal.
    await app.db.pool.query(`UPDATE account SET refresh_token = NULL WHERE id = $1`, [latest.id]);
    const renewedOnOlder = hub.refreshCount();
    expect((await makeService().accessToken(personId)).kind).toBe('ok');
    expect(hub.refreshCount()).toBe(renewedOnOlder + 1);
    await app.db.pool.query(`UPDATE account SET refresh_token = $2 WHERE id = $1`, [latest.id, connectWrote]);

    const state = await rows();
    const spent = state.find((r) => r.id === latest.id)!;
    const renewed = state.find((r) => r.id === older.id)!;
    expect(spent.refresh_token).toBe(connectWrote);
    expect(spent.access_token).toBeNull();
    expect(renewed.refresh_token).not.toBe(connectWrote);
    expect(renewed.access_token).toBeTruthy();

    // After the upgrade: three renewals, whichever row comes first in the table, and the sign-in is alive.
    for (const last of [spent.id, renewed.id, spent.id]) {
      await moveLast(last);
      await expireStoredAccess();
      const before = hub.refreshCount();
      expect((await makeService().accessToken(personId)).kind).toBe('ok');
      expect(hub.refreshCount()).toBe(before + 1);
    }
    expect(hub.isFamilyDead(person.sub)).toBe(false);
    expect((await rows()).find((r) => r.id === latest.id)!.refresh_token).toBe(connectWrote);
  });

  it('a row that can no longer be renewed never hides one that can, even with the latest sign-in and the last write', async () => {
    const latest = (await rows()).find((r) => r.sid === 'hub-session-after')!;
    await app.db.pool.query(
      `UPDATE account SET refresh_token = NULL, access_token = NULL, access_token_expires_at = NULL,
         updated_at = now() + interval '2 hours' WHERE id = $1`,
      [latest.id]
    );
    await expireStoredAccess();
    const before = hub.refreshCount();
    expect((await makeService().accessToken(personId)).kind).toBe('ok');
    expect(hub.refreshCount()).toBe(before + 1);
    expect(hub.isFamilyDead(person.sub)).toBe(false);
  });

  it('the next browser sign-in is the one in use again, from its callback on', async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await sso.ssoLogin(app, hub, {
      ...person,
      overrides: { scope: SCOPE_AFTER, idTokenSid: 'hub-session-third' }
    });
    const signedIn = (await rows()).find((r) => r.sid === 'hub-session-third')!;
    const stored = await symmetricDecrypt({ key: AUTH_SECRET, data: signedIn.access_token! });
    for (const last of (await rows()).map((r) => r.id)) {
      await moveLast(last);
      const before = hub.refreshCount();
      const access = await makeService().accessToken(personId);
      expect(access).toEqual({ kind: 'ok', accessToken: stored });
      expect(hub.refreshCount()).toBe(before);
    }
  });

  it('nothing deleted a row', async () => {
    expect((await rows()).map((r) => r.id).sort()).toEqual([COPY_ID, firstRowId].sort());
  });
});
