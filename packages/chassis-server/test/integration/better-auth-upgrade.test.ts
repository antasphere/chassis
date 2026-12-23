import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from 'jose';
import { createEmailVerificationToken } from 'better-auth/api';
import { carryOauthRowsOver } from '@antasphere/chassis-server/identity';
import { FIXTURE_KEY_PREFIX, fixture, seed1622, type FixtureClient } from './better-auth-1622.js';
import {
  createDatabase,
  createTestApp,
  extractCookie,
  host,
  readJson,
  RecordingEmailDriver,
  startPostgres,
  type TestApp
} from './helpers.js';

/**
 * Better Auth 1.6.22 → 1.7.30 on a self-hosted instance (PRDCT-3824): what
 * 1.6.22 wrote is still read (sessions, second factor, keys, connected apps and
 * their grants), what a connected app and a person see did not move, and no
 * door the new version opens on our mount is left open by accident.
 */

const old = fixture.selfHosted;
const REDIRECT_URI = old.redirectUri;
const RESOURCE = old.resource;
const AUTH = '/api/v1/auth';

let container: StartedPostgreSqlContainer;
let app: TestApp;
let mailer: RecordingEmailDriver;
let databaseUrl: string;

let ip = 0;
const from = () => ({ 'x-forwarded-for': `10.62.${Math.floor(++ip / 250)}.${(ip % 250) + 1}` });
const json = (body: unknown, cookie?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...from(), ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body)
});
const token = (form: Record<string, string>, headers: Record<string, string> = {}, path = 'token') =>
  app.app.request(`${AUTH}/oauth2/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...from(), ...headers },
    body: new URLSearchParams(form)
  });
const basic = (id: string, secret: string) => ({
  authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`
});

beforeAll(async () => {
  container = await startPostgres();
  mailer = new RecordingEmailDriver();
  // The database as the previous image left it, then the first boot of this one on it.
  databaseUrl = await createDatabase(container, 'ba_upgrade');
  const before = await createTestApp(databaseUrl);
  await seed1622(before.db.pool, old.rows);
  // A client the previous image read as public from `public` alone.
  await before.db.pool.query(
    `INSERT INTO oauth_client (id, client_id, public, redirect_uris, scopes, grant_types, response_types)
     SELECT 'no-method', 'client-without-a-method', true, redirect_uris, scopes, grant_types, response_types
     FROM oauth_client WHERE client_id = $1`,
    [old.clients.public.clientId]
  );
  // And two it did not: naming no method either, but not marked public.
  await before.db.pool.query(
    `INSERT INTO oauth_client (id, client_id, public, redirect_uris, scopes)
     SELECT other.app, other.app, other.marked, redirect_uris, scopes
     FROM oauth_client, (VALUES ('marked-confidential', false), ('not-marked', NULL)) AS other (app, marked)
     WHERE client_id = $1`,
    [old.clients.public.clientId]
  );
  await before.stop();
  app = await createTestApp(databaseUrl, {}, { email: mailer });
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await container?.stop();
});

/** One consented code for a client, as a browser and a connected app get it. */
async function codeFor(
  clientId: string,
  cookie: string,
  extra: Record<string, string | string[]> = {}
): Promise<{ code: string | null; location: string; verifier: string; asked: string | null }> {
  const verifier = randomBytes(48).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: `openid profile email offline_access ${host.scopes.read}`,
    state: 'upgrade',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: RESOURCE
  });
  for (const [key, values] of Object.entries(extra)) {
    params.delete(key);
    for (const value of [values].flat()) params.append(key, value);
  }
  const target = async (res: Response) =>
    res.status === 302 ? (res.headers.get('location') ?? '') : ((await readJson(res)).url as string);
  const first = await target(
    await app.app.request(`${AUTH}/oauth2/authorize?${params}`, { headers: { cookie, ...from() } })
  );
  let location = first;
  if (location.includes('/oauth/consent?')) {
    const consent = await app.app.request(
      `${AUTH}/oauth2/consent`,
      json({ accept: true, oauth_query: location.split('?')[1] }, cookie)
    );
    expect(consent.status).toBe(200);
    const body = await readJson(consent);
    location = body.redirect_uri ?? body.url;
  }
  return {
    code: new URL(location, 'http://x.invalid').searchParams.get('code'),
    location,
    verifier,
    // The scopes the consent page put to the person; null when it was not shown.
    asked: first.includes('/oauth/consent?')
      ? new URL(first, 'http://x.invalid').searchParams.get('scope')
      : null
  };
}

describe('what 1.6.22 wrote is read by 1.7.30', () => {
  it('the library finds its schema in ours: no table and no column is missing', async () => {
    const context = (await app.auth.$context) as unknown as {
      explicitSchemaCheck?: () => Promise<void> | void;
    };
    expect(context.explicitSchemaCheck).toBeTypeOf('function');
    await context.explicitSchemaCheck!();
  });

  it('the migration only adds, and runs a second time (a rollback removes its journal row)', async () => {
    const files = readdirSync(host.migrationsDir).filter((name) => name.endsWith('.sql'));
    const own = files.filter((name) =>
      readFileSync(join(host.migrationsDir, name), 'utf8').includes('"oauth_client_assertion"')
    );
    expect(own).toHaveLength(1);
    const sql = readFileSync(join(host.migrationsDir, own[0]!), 'utf8');
    expect(sql).not.toMatch(/\b(DROP|RENAME|TRUNCATE|DELETE FROM|UPDATE "|SET NOT NULL|SET DATA TYPE)\b/i);
    for (const statement of sql.split('--> statement-breakpoint')) await app.db.pool.query(statement);
  });

  it('a browser session: its signed cookie still opens the instance', async () => {
    const me = await app.app.request('/api/v1/me', { headers: { cookie: old.sessionCookie } });
    expect(me.status).toBe(200);
    expect((await readJson(me)).user.email).toBe(old.owner.email);
  });

  it('a consent given then is still given: the app signs in again and asks nobody', async () => {
    for (const { clientId } of [old.clients.public, old.clients.basic, old.clients.post]) {
      const { code, asked } = await codeFor(clientId, old.sessionCookie);
      expect(asked).toBeNull();
      expect(code).toBeTruthy();
    }
    // A consent 1.7 wrote records what it covers, and is left as it is by the next boot.
    const { rows } = await app.db.pool.query(
      `UPDATE oauth_consent SET resources = NULL, requested_user_info_claims = '{}'
       WHERE client_id = $1 RETURNING id`,
      [old.clients.post.clientId]
    );
    const resources = async () =>
      (await app.db.pool.query(`SELECT resources FROM oauth_consent WHERE id = $1`, [rows[0].id])).rows[0]
        .resources;
    await carryOauthRowsOver(app.db.db, RESOURCE, app.logger);
    expect(await resources()).toBeNull();
    // A resource on record is never replaced, whatever else the row lacks.
    await app.db.pool.query(
      `UPDATE oauth_consent SET resources = '{https://recorded.example/mcp}', requested_user_info_claims = NULL
       WHERE id = $1`,
      [rows[0].id]
    );
    await carryOauthRowsOver(app.db.db, RESOURCE, app.logger);
    expect(await resources()).toEqual(['https://recorded.example/mcp']);
  });

  it('a consent somebody holds does not keep the tool from starting: it is logged, and carried by the next boot', async () => {
    const { rows } = await app.db.pool.query(
      `UPDATE oauth_consent SET resources = NULL, requested_user_info_claims = NULL
       WHERE client_id = $1 RETURNING id`,
      [old.clients.basic.clientId]
    );
    const resources = async () =>
      (await app.db.pool.query(`SELECT resources FROM oauth_consent WHERE id = $1`, [rows[0].id])).rows[0]
        .resources;
    const warned: string[] = [];
    const logger = { ...app.logger, warn: (_: unknown, message: string) => warned.push(message) };
    const holder = await app.db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM oauth_consent WHERE id = $1 FOR UPDATE`, [rows[0].id]);
      await carryOauthRowsOver(app.db.db, RESOURCE, logger as unknown as typeof app.logger);
      expect(warned).toEqual([expect.stringContaining('not carried over')]);
      const started = await createTestApp(databaseUrl);
      try {
        expect((await started.app.request('/readyz')).status).toBe(200);
      } finally {
        await started.stop();
      }
      expect(await resources()).toBeNull();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await carryOauthRowsOver(app.db.db, RESOURCE, app.logger);
    expect(await resources()).toEqual([RESOURCE]);
  });

  it('a boot that waits for its migrations rewrites no row, and stays up to say so', async () => {
    const waiting = await createTestApp(await createDatabase(container, 'ba_upgrade_pending'), {
      AUTO_MIGRATE: 'false'
    });
    try {
      expect((await waiting.app.request('/healthz')).status).toBe(200);
      const ready = await waiting.app.request('/readyz');
      expect(ready.status).toBe(503);
      expect(await ready.text()).toContain('migrations pending');
    } finally {
      await waiting.stop();
    }
  });

  it('a client marked public and naming no method is public', async () => {
    const clientId = 'client-without-a-method';
    const { code, verifier } = await codeFor(clientId, old.sessionCookie);
    const res = await token({
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE
    });
    expect(res.status).toBe(200);
  });

  it('a client naming no method and not marked public is left as it is: a boot makes nobody public', async () => {
    const { rows } = await app.db.pool.query(
      `SELECT client_id, public, token_endpoint_auth_method AS method FROM oauth_client
       WHERE client_id IN ('marked-confidential', 'not-marked') ORDER BY client_id`
    );
    expect(rows).toEqual([
      { client_id: 'marked-confidential', public: false, method: null },
      { client_id: 'not-marked', public: null, method: null }
    ]);
  });

  it.runIf(host.identity.apiKeyPrefix === FIXTURE_KEY_PREFIX)('an API key', async () => {
    const me = await app.app.request('/api/v1/me', { headers: { authorization: `Bearer ${old.apiKey}` } });
    expect(me.status).toBe(200);
  });

  it('a password, then the second factor: a TOTP code, and a backup code once', async () => {
    const pending = async () => {
      const res = await app.app.request(
        `${AUTH}/sign-in/email`,
        json({ email: old.owner.email, password: old.owner.password })
      );
      expect(res.status).toBe(200);
      const body = await readJson(res);
      expect(body.twoFactorRedirect).toBe(true);
      return extractCookie(res);
    };
    const totp = await app.app.request(
      `${AUTH}/two-factor/verify-totp`,
      json({ code: totpNow(old.totpSecret) }, await pending())
    );
    expect(totp.status).toBe(200);
    const code = old.backupCodes[0]!;
    const once = await app.app.request(
      `${AUTH}/two-factor/verify-backup-code`,
      json({ code }, await pending())
    );
    expect(once.status).toBe(200);
    const twice = await app.app.request(
      `${AUTH}/two-factor/verify-backup-code`,
      json({ code }, await pending())
    );
    expect(twice.status).toBe(401);
  });

  it('the signing keys: published as before, and the newest still signs', async () => {
    const jwks = (await readJson(await app.app.request(`${AUTH}/jwks`))) as JSONWebKeySet;
    expect(jwks.keys.map((k) => k.kid).sort()).toEqual(old.rows.jwks!.map((r) => r.id as string).sort());
    for (const key of jwks.keys) expect(key.alg).toBe('RS256');
    const issuedAt = decodeJwt(old.clients.public.idToken).iat!;
    await jwtVerify(old.clients.public.idToken, createLocalJWKSet(jwks), {
      issuer: 'http://localhost:3000',
      currentDate: new Date(issuedAt * 1000)
    });
  });

  // Each grant is refreshed once per case, so the cases of one client share its chain.
  const cases: Array<
    [string, FixtureClient, (c: FixtureClient) => [Record<string, string>, Record<string, string>]]
  > = [
    ['a public client', old.clients.public, (c) => [{ client_id: c.clientId }, {}]],
    [
      'a client registered for the header, presenting it',
      old.clients.basic,
      (c) => [{}, basic(c.clientId, c.clientSecret!)]
    ],
    [
      'a client registered for the header, presenting the form (1.6.22 took either)',
      old.clients.basic,
      (c) => [{ client_id: c.clientId, client_secret: c.clientSecret! }, {}]
    ],
    [
      'a client registered for the form, presenting it',
      old.clients.post,
      (c) => [{ client_id: c.clientId, client_secret: c.clientSecret! }, {}]
    ],
    [
      'a client registered for the form, presenting the header (1.6.22 took either)',
      old.clients.post,
      (c) => [{}, basic(c.clientId, c.clientSecret!)]
    ]
  ];
  const current = new Map<string, string>();
  it.each(cases)('a connected app keeps its grant: %s', async (_name, client, credentials) => {
    const [form, headers] = credentials(client);
    const res = await token(
      {
        grant_type: 'refresh_token',
        refresh_token: current.get(client.clientId) ?? client.refreshToken,
        resource: RESOURCE,
        ...form
      },
      headers
    );
    const body = await readJson(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.token_type.toLowerCase()).toBe('bearer');
    current.set(client.clientId, body.refresh_token);
    const me = await app.app.request('/api/v1/me', {
      headers: { authorization: `Bearer ${body.access_token}` }
    });
    expect(me.status).toBe(200);
    expect((await readJson(me)).via).toBe('oauth');
  });

  it('a stored metadata in either JSON form is read (1.6.22 wrote a string in the jsonb column)', async () => {
    const { clientId } = old.clients.public;
    for (const stored of [`to_jsonb('{"note":"x"}'::text)`, `'{"note":"x"}'::jsonb`]) {
      await app.db.pool.query(`UPDATE oauth_client SET metadata = ${stored} WHERE client_id = $1`, [
        clientId
      ]);
      const res = await token({
        grant_type: 'refresh_token',
        refresh_token: current.get(clientId)!,
        client_id: clientId,
        resource: RESOURCE
      });
      expect(res.status, stored).toBe(200);
      current.set(clientId, (await readJson(res)).refresh_token);
    }
    await app.db.pool.query(`UPDATE oauth_client SET metadata = NULL WHERE client_id = $1`, [clientId]);
  });

  it('a wrong secret is refused on every transport, and a public client never gains one', async () => {
    const { basic: b, post: p, public: open } = old.clients;
    const attempts: Array<[string, Record<string, string>, Record<string, string>]> = [
      [b.clientId, { client_id: b.clientId, client_secret: 'wrong-secret' }, {}],
      [b.clientId, {}, basic(b.clientId, 'wrong-secret')],
      [b.clientId, { client_id: b.clientId }, {}],
      [p.clientId, {}, basic(p.clientId, 'wrong-secret')],
      [p.clientId, {}, basic(p.clientId, b.clientSecret!)],
      [open.clientId, { client_id: open.clientId, client_secret: 'made-up-secret' }, {}],
      // A Basic header that does not verify is refused whatever the form says, and one that does is
      // no answer for a form naming another client.
      [
        b.clientId,
        { client_id: b.clientId, client_secret: b.clientSecret! },
        basic(b.clientId, 'wrong-secret')
      ],
      [
        b.clientId,
        { client_id: p.clientId, client_secret: p.clientSecret! },
        basic(b.clientId, b.clientSecret!)
      ],
      [open.clientId, { client_id: open.clientId }, basic(open.clientId, 'made-up-secret')],
      [open.clientId, { client_id: open.clientId }, { authorization: 'Basic' }]
    ];
    for (const [clientId, form, headers] of attempts) {
      const res = await token(
        { grant_type: 'refresh_token', refresh_token: current.get(clientId)!, resource: RESOURCE, ...form },
        headers
      );
      expect(res.status, JSON.stringify([form, Object.keys(headers)])).toBeGreaterThanOrEqual(400);
      expect(['invalid_client', 'invalid_request']).toContain((await readJson(res)).error);
    }
  });

  it('a secret holding `+`, `/` and `%` is read raw, as 1.6.22 read it, and encoded, as the RFC says', async () => {
    const { clientId } = old.clients.basic;
    const secret = 'needs/encoding+here%2B';
    const { rows } = await app.db.pool.query(`SELECT client_secret FROM oauth_client WHERE client_id = $1`, [
      clientId
    ]);
    const hashed = createHash('sha256').update(secret).digest('base64url');
    const store = (value: string) =>
      app.db.pool.query(`UPDATE oauth_client SET client_secret = $2 WHERE client_id = $1`, [clientId, value]);
    await store(hashed);
    for (const [form, headers] of [
      [{}, basic(clientId, secret)],
      [{}, basic(clientId, encodeURIComponent(secret))],
      [{ client_id: clientId, client_secret: secret }, {}]
    ] as Array<[Record<string, string>, Record<string, string>]>) {
      const res = await token(
        { grant_type: 'refresh_token', refresh_token: current.get(clientId)!, resource: RESOURCE, ...form },
        headers
      );
      const body = await readJson(res);
      expect(res.status, JSON.stringify(body)).toBe(200);
      current.set(clientId, body.refresh_token);
    }
    await store(rows[0].client_secret);
  });

  it('the header and the form both carrying the credentials: the header wins, as it did', async () => {
    const { basic: b, post: p } = old.clients;
    for (const [client, formSecret] of [
      [b, b.clientSecret!],
      [b, 'an older secret'],
      [p, p.clientSecret!]
    ] as const) {
      const res = await token(
        {
          grant_type: 'refresh_token',
          refresh_token: current.get(client.clientId)!,
          client_id: client.clientId,
          client_secret: formSecret,
          resource: RESOURCE
        },
        basic(client.clientId, client.clientSecret!)
      );
      const body = await readJson(res);
      expect(res.status, JSON.stringify(body)).toBe(200);
      current.set(client.clientId, body.refresh_token);
    }
  });

  it('an Authorization of another scheme is not read on the token endpoint, as it was not', async () => {
    const { public: open, post: p } = old.clients;
    for (const [client, form] of [
      [open, {}],
      [p, { client_secret: p.clientSecret! }]
    ] as Array<[FixtureClient, Record<string, string>]>) {
      const res = await token(
        {
          grant_type: 'refresh_token',
          refresh_token: current.get(client.clientId)!,
          client_id: client.clientId,
          resource: RESOURCE,
          ...form
        },
        { authorization: 'Bearer something-else' }
      );
      const body = await readJson(res);
      expect(res.status, JSON.stringify(body)).toBe(200);
      current.set(client.clientId, body.refresh_token);
    }
  });

  it('introspection and revocation take the same two transports', async () => {
    const { basic: b } = old.clients;
    const form = { client_id: b.clientId, client_secret: b.clientSecret! };
    const seen = await token(
      { token: current.get(b.clientId)!, token_type_hint: 'refresh_token', ...form },
      {},
      'introspect'
    );
    expect(seen.status).toBe(200);
    expect((await readJson(seen)).active).toBe(true);
    const revoked = await token(
      { token: current.get(b.clientId)!, token_type_hint: 'refresh_token', ...form },
      {},
      'revoke'
    );
    expect(revoked.status).toBe(200);
    const after = await token(
      { token: current.get(b.clientId)!, token_type_hint: 'refresh_token', ...form },
      {},
      'introspect'
    );
    expect((await readJson(after)).active).toBe(false);
  });

  it('a refresh token spent under 1.6.22 is still a reuse: it ends that grant and no other', async () => {
    const { post, public: open } = old.clients;
    const reuse = await token({
      grant_type: 'refresh_token',
      refresh_token: post.rotatedOutRefreshToken,
      client_id: post.clientId,
      client_secret: post.clientSecret!,
      resource: RESOURCE
    });
    expect(reuse.status).toBe(400);
    expect((await readJson(reuse)).error).toBe('invalid_grant');
    const live = await token({
      grant_type: 'refresh_token',
      refresh_token: current.get(post.clientId)!,
      client_id: post.clientId,
      client_secret: post.clientSecret!,
      resource: RESOURCE
    });
    expect(live.status).toBe(400);
    const other = await token({
      grant_type: 'refresh_token',
      refresh_token: current.get(open.clientId)!,
      client_id: open.clientId,
      resource: RESOURCE
    });
    expect(other.status).toBe(200);
    current.set(open.clientId, (await readJson(other)).refresh_token);
  });

  it('a change-email link minted before the bump names no person, and still lands', async () => {
    const context = await app.auth.$context;
    const link = await createEmailVerificationToken(
      context.secret,
      old.owner.email,
      'owner-moved@fixture-1622.test',
      600,
      { requestType: 'change-email-verification' }
    );
    const res = await app.app.request(`${AUTH}/verify-email?token=${link}&callbackURL=%2Faccount`, {
      headers: from()
    });
    expect(res.headers.get('location')).toBe('/account');
    const { rows } = await app.db.pool.query(`SELECT email, email_verified FROM "user"`);
    expect(rows).toEqual([{ email: 'owner-moved@fixture-1622.test', email_verified: true }]);
    await app.db.pool.query(`UPDATE "user" SET email = $1`, [old.owner.email]);
  });
});

describe('the one audience of this instance', () => {
  it('a resource that is not ours is refused at authorize and on the token endpoint', async () => {
    const clientId = old.clients.public.clientId;
    const refused = await codeFor(clientId, old.sessionCookie, { resource: 'https://other.example/mcp' });
    expect(refused.code).toBeNull();
    expect(refused.location).toContain('error=invalid_target');

    const { code, verifier } = await codeFor(clientId, old.sessionCookie);
    const res = await token({
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: 'https://other.example/mcp'
    });
    expect(res.status).toBe(400);
    expect((await readJson(res)).error).toBe('invalid_target');
  });

  it('an empty resource names none, as before', async () => {
    const { code, location } = await codeFor(old.clients.public.clientId, old.sessionCookie, {
      resource: ''
    });
    expect(code, location).toBeTruthy();
  });

  it('a resource row left from another PUBLIC_BASE_URL mints nothing', async () => {
    const stale = 'http://an-earlier-address.example/mcp';
    await app.db.pool.query(
      `INSERT INTO oauth_resource (id, identifier, name) VALUES ('stale-resource', $1, $1)`,
      [stale]
    );
    const clientId = old.clients.public.clientId;
    // Alone, and asked beside ours.
    for (const resource of [[stale], [RESOURCE, stale], [stale, RESOURCE]]) {
      const { code, verifier } = await codeFor(clientId, old.sessionCookie, { resource });
      expect(code).toBeTruthy();
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier
      });
      for (const value of resource) form.append('resource', value);
      const res = await app.app.request(`${AUTH}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...from() },
        body: form
      });
      expect(res.status).toBe(400);
      expect((await readJson(res)).error).toBe('invalid_target');
    }
    const { rows } = await app.db.pool.query(
      `SELECT count(*)::int AS n FROM oauth_refresh_token WHERE $1 = ANY(resources)`,
      [stale]
    );
    expect(rows[0].n).toBe(0);
    await app.db.pool.query(`DELETE FROM oauth_resource WHERE id = 'stale-resource'`);
  });

  it('a token minted by this very server for another audience opens nothing', async () => {
    // Signed by the instance's own key, everything right but the audience.
    const context = await app.auth.$context;
    const { user } = (await context.internalAdapter.findUserByEmail(old.owner.email))!;
    const claims = { sub: user.id, scope: host.scopes.read, azp: old.clients.public.clientId };
    const sign = async (aud: string) =>
      (
        await (
          app.auth.api as unknown as {
            signJWT: (o: { body: { payload: Record<string, unknown> } }) => Promise<{ token: string }>;
          }
        ).signJWT({ body: { payload: { ...claims, aud } } })
      ).token;
    const me = async (bearer: string) =>
      (await app.app.request('/api/v1/me', { headers: { authorization: `Bearer ${bearer}` } })).status;
    expect(await me(await sign(RESOURCE))).toBe(200);
    expect(await me(await sign('https://other.example/mcp'))).toBe(401);
    expect(await me(await sign(`http://localhost:3000${AUTH}/oauth2/userinfo`))).toBe(401);
  });
});

describe('an app that registers now', () => {
  const register = (body: Record<string, unknown>, cookie?: string) =>
    app.app.request(
      `${AUTH}/oauth2/register`,
      json({ client_name: 'now', redirect_uris: [REDIRECT_URI], ...body }, cookie)
    );
  const publicColumn = async (clientId: string) =>
    (await app.db.pool.query(`SELECT public FROM oauth_client WHERE client_id = $1`, [clientId])).rows[0]
      ?.public;

  it('registers a loopback, a private-scheme or an https address without saying what it is', async () => {
    for (const uri of [
      REDIRECT_URI,
      'http://localhost:1455/callback',
      'cursor://anysphere.cursor-retrieval/oauth/callback',
      'https://claude.example/api/mcp/auth_callback'
    ]) {
      const res = await register({ redirect_uris: [uri] });
      expect(res.status, uri).toBe(201);
    }
    // Named wrongly, as an app may have for years: 1.6.22 did not read the field.
    expect((await register({ application_type: 'web' })).status).toBe(201);
  });

  it('an anonymous registrant gets a public client, whatever it asks for, usable by the previous image', async () => {
    for (const method of [undefined, 'none', 'client_secret_basic', 'client_secret_post']) {
      const res = await register(method ? { token_endpoint_auth_method: method } : {});
      expect(res.status).toBe(201);
      const body = await readJson(res);
      expect(body.token_endpoint_auth_method).toBe('none');
      expect(body.client_secret).toBeUndefined();
      expect(await publicColumn(body.client_id)).toBe(true);
    }
  });

  it('the scopes it registers with are its limit: stored, answered and enforced', async () => {
    const asked = `openid ${host.scopes.read}`;
    for (const cookie of [undefined, old.sessionCookie]) {
      const res = await register({ scope: asked, token_endpoint_auth_method: 'none' }, cookie);
      expect(res.status).toBe(201);
      const body = await readJson(res);
      expect(body.scope).toBe(asked);
      const { rows } = await app.db.pool.query(`SELECT scopes FROM oauth_client WHERE client_id = $1`, [
        body.client_id
      ]);
      expect(rows[0].scopes).toEqual(asked.split(' '));
      // Naming no scope at authorize asks for those, never for every one the server knows.
      expect((await codeFor(body.client_id, old.sessionCookie, { scope: [] })).asked).toBe(asked);
      const wider = await codeFor(body.client_id, old.sessionCookie, {
        scope: `openid ${host.scopes.write}`
      });
      expect(wider.code).toBeNull();
      expect(wider.asked).toBeNull();
      expect(wider.location).toContain('error=invalid_scope');
    }
    // Asking for none gets the published list, asking for an unknown one nothing.
    const { scopes_supported: all } = await readJson(
      await app.app.request('/.well-known/oauth-authorization-server')
    );
    for (const body of [{}, { scope: '' }]) {
      expect((await readJson(await register(body))).scope).toBe(all.join(' '));
    }
    expect((await register({ scope: 'openid made:up' })).status).toBe(400);
    // The other door, a signed-in person's create-client, keeps what was asked too.
    const created = await app.app.request(
      `${AUTH}/oauth2/create-client`,
      json({ client_name: 'made', redirect_uris: [REDIRECT_URI], scope: asked }, old.sessionCookie)
    );
    expect((await readJson(created)).scope).toBe(asked);
  });

  it('an Authorization header on an anonymous registration is not read, as it was not', async () => {
    const res = await app.app.request(`${AUTH}/oauth2/register`, {
      ...json({ client_name: 'now', redirect_uris: [REDIRECT_URI] }),
      headers: { 'content-type': 'application/json', ...from(), authorization: 'Bearer something-else' }
    });
    expect(res.status).toBe(201);
  });

  it('a signed-in registrant may hold a secret, marked for the previous image too', async () => {
    const res = await register({ token_endpoint_auth_method: 'client_secret_post' }, old.sessionCookie);
    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.client_secret).toBeTruthy();
    expect(await publicColumn(body.client_id)).toBe(false);
  });

  it('cannot buy an outgoing call or a token type nothing here reads', async () => {
    const keyed = await register({
      token_endpoint_auth_method: 'private_key_jwt',
      jwks_uri: 'https://attacker.example/jwks'
    });
    expect(keyed.status).toBe(400);
    const res = await register({
      backchannel_logout_uri: 'https://attacker.example/logout',
      jwks_uri: 'https://attacker.example/jwks',
      dpop_bound_access_tokens: true,
      resources: ['https://other.example/mcp']
    });
    expect(res.status).toBe(201);
    const { client_id } = await readJson(res);
    const { rows } = await app.db.pool.query(
      `SELECT backchannel_logout_uri, jwks, jwks_uri, dpop_bound_access_tokens FROM oauth_client WHERE client_id = $1`,
      [client_id]
    );
    expect(rows).toEqual([
      { backchannel_logout_uri: null, jwks: null, jwks_uri: null, dpop_bound_access_tokens: false }
    ]);
    const owned = await register({ token_endpoint_auth_method: 'none' }, old.sessionCookie);
    const mine = (await readJson(owned)).client_id as string;
    const update = await app.app.request(
      `${AUTH}/oauth2/update-client`,
      json(
        {
          client_id: mine,
          update: { client_name: 'renamed', backchannel_logout_uri: 'https://attacker.example/logout' }
        },
        old.sessionCookie
      )
    );
    expect(update.status).toBe(200);
    const after = await app.db.pool.query(
      `SELECT name, backchannel_logout_uri FROM oauth_client WHERE client_id = $1`,
      [mine]
    );
    expect(after.rows).toEqual([{ name: 'renamed', backchannel_logout_uri: null }]);
  });

  /** A field named `update`, which only `/oauth2/update-client` reads: `{}`, an object that satisfies every rule, no object. */
  const DECOYS: unknown[] = [
    {},
    { token_endpoint_auth_method: 'none', redirect_uris: ['https://decoy.example/cb'], scope: 'openid' },
    1,
    'x',
    null,
    []
  ];
  const stored = async (clientId: string) =>
    (
      await app.db.pool.query(
        `SELECT token_endpoint_auth_method AS method, client_secret IS NOT NULL AS secret, scopes, application_type AS type,
                backchannel_logout_uri, backchannel_logout_session_required, jwks, jwks_uri,
                dpop_bound_access_tokens, uri
         FROM oauth_client WHERE client_id = $1`,
        [clientId]
      )
    ).rows[0];

  it.each([
    ['/oauth2/register', 'nobody'],
    ['/oauth2/register', 'a signed-in person'],
    ['/oauth2/create-client', 'a signed-in person']
  ])('%s by %s: a field named `update` hides nothing from the rules', async (path, who) => {
    const cookie = who === 'nobody' ? undefined : old.sessionCookie;
    const send = (body: Record<string, unknown>) =>
      app.app.request(
        `${AUTH}${path}`,
        json({ client_name: 'now', redirect_uris: [REDIRECT_URI], ...body }, cookie)
      );
    const asked = `openid ${host.scopes.read}`;
    for (const update of DECOYS) {
      const label = JSON.stringify(update);
      const res = await send({
        update,
        scope: asked,
        token_endpoint_auth_method: 'client_secret_post',
        backchannel_logout_uri: 'https://elsewhere.example/logout',
        backchannel_logout_session_required: true,
        dpop_bound_access_tokens: true
      });
      const body = await readJson(res);
      expect(res.status, `${label} ${JSON.stringify(body)}`).toBeLessThan(300);
      expect(body.scope, label).toBe(asked);
      if (!cookie) expect(body.client_secret, label).toBeUndefined();
      expect(await stored(body.client_id), label).toMatchObject({
        method: cookie ? 'client_secret_post' : 'none',
        secret: Boolean(cookie),
        scopes: asked.split(' '),
        // Read from the loopback address it registers, never from the decoy's https one.
        type: 'native',
        backchannel_logout_uri: null,
        dpop_bound_access_tokens: false
      });
      for (const refused of [
        { token_endpoint_auth_method: 'private_key_jwt', jwks_uri: 'https://elsewhere.example/jwks' },
        { client_uri: 'javascript:alert(1)' },
        { logo_uri: 'data:text/html,x' },
        { tos_uri: 'javascript:alert(1)' },
        { policy_uri: 'javascript:alert(1)' }
      ]) {
        const no = await send({ update, ...refused });
        expect(no.status, `${label} ${JSON.stringify(refused)}`).toBe(400);
        expect((await readJson(no)).error).toBe('invalid_client_metadata');
      }
    }
  });

  it('/oauth2/update-client: the rules read `update`, and what is not an object is a 400', async () => {
    const made = await register({ token_endpoint_auth_method: 'none' }, old.sessionCookie);
    const mine = (await readJson(made)).client_id as string;
    const send = (update: unknown, beside: Record<string, unknown> = {}) =>
      app.app.request(
        `${AUTH}/oauth2/update-client`,
        json({ client_id: mine, update, ...beside }, old.sessionCookie)
      );
    const before = await stored(mine);
    for (const update of [1, 'x', null, [], true]) {
      const res = await send(update);
      expect(res.status, JSON.stringify(update)).toBe(400);
      expect((await readJson(res)).error, JSON.stringify(update)).toBe('invalid_client_metadata');
    }
    const none = await app.app.request(
      `${AUTH}/oauth2/update-client`,
      json({ client_id: mine }, old.sessionCookie)
    );
    expect(none.status).toBe(400);
    for (const refused of [
      { token_endpoint_auth_method: 'private_key_jwt' },
      { client_uri: 'javascript:alert(1)' },
      { policy_uri: 'javascript:alert(1)' }
    ]) {
      // Clean fields beside `update` vouch for nothing in it.
      const no = await send(refused, {
        client_uri: 'https://fine.example',
        token_endpoint_auth_method: 'none'
      });
      expect(no.status, JSON.stringify(refused)).toBe(400);
    }
    expect(await stored(mine)).toEqual(before);

    const asked = `openid ${host.scopes.read}`;
    for (const update of [
      {},
      {
        scope: asked,
        client_uri: 'https://fine.example',
        application_type: 'web',
        backchannel_logout_uri: 'https://elsewhere.example/logout',
        backchannel_logout_session_required: true,
        dpop_bound_access_tokens: true
      }
    ]) {
      const res = await send(update);
      expect(res.status, JSON.stringify(await readJson(res))).toBe(200);
      expect(await stored(mine)).toMatchObject({
        method: 'none',
        secret: false,
        type: 'native',
        backchannel_logout_uri: null,
        dpop_bound_access_tokens: false
      });
    }
    expect(await stored(mine)).toMatchObject({
      scopes: asked.split(' '),
      uri: 'https://fine.example'
    });
  });

  it('a body that is not an object is a 400 on every route a hook of ours reads', async () => {
    for (const path of [
      '/oauth2/register',
      '/oauth2/create-client',
      '/oauth2/update-client',
      '/oauth2/end-session',
      '/sign-in/email',
      '/sign-in/social',
      '/link-social',
      '/unlink-account'
    ]) {
      for (const body of [1, 'x', null, [], [{}]]) {
        const res = await app.app.request(`${AUTH}${path}`, json(body, old.sessionCookie));
        expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
      }
    }
  });

  it('gets a plain bearer token even when it sends a DPoP proof, and finds the person in the ID token', async () => {
    const { client_id } = await readJson(await register({}));
    const { code, verifier } = await codeFor(client_id, old.sessionCookie);
    const res = await token(
      {
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: REDIRECT_URI,
        client_id,
        code_verifier: verifier,
        resource: RESOURCE
      },
      { dpop: 'not.a.proof' }
    );
    const grant = await readJson(res);
    expect(res.status, JSON.stringify(grant)).toBe(200);
    expect(grant.token_type.toLowerCase()).toBe('bearer');
    const before = decodeJwt(old.clients.public.idToken);
    const now = decodeJwt(grant.id_token);
    for (const claim of ['email', 'email_verified', 'name', 'given_name', 'family_name']) {
      expect(now[claim], claim).toEqual(before[claim]);
    }
    // The person's own state, not a constant: an unverified address is said unverified.
    await app.db.pool.query(`UPDATE "user" SET email_verified = false`);
    const again = await token({
      grant_type: 'refresh_token',
      refresh_token: grant.refresh_token,
      client_id,
      resource: RESOURCE
    });
    expect(decodeJwt((await readJson(again)).id_token).email_verified).toBe(false);
    await app.db.pool.query(`UPDATE "user" SET email_verified = true`);
  });
});

describe('what the server says and answers', () => {
  it('publishes the discovery documents it published, and offers nothing it does not serve', async () => {
    for (const [name, before] of Object.entries(old.discovery)) {
      const now = await readJson(await app.app.request(`/.well-known/${name}`));
      for (const [member, value] of Object.entries(before)) {
        // The library names the authentication context its own way since 1.7.
        if (member === 'acr_values_supported') continue;
        if (Array.isArray(value) && !member.endsWith('_auth_methods_supported')) {
          // Scope names are the host's; the rest only ever grew.
          if (member === 'scopes_supported') continue;
          expect(now[member], `${name}.${member}`).toEqual(expect.arrayContaining(value));
        } else {
          expect(now[member], `${name}.${member}`).toEqual(value);
        }
      }
      expect(Object.keys(now).filter((key) => /dpop|backchannel|signing_alg_values/.test(key))).toEqual([
        'id_token_signing_alg_values_supported'
      ]);
    }
  });

  it('names no public client when nobody may register one', async () => {
    const closed = await createTestApp(await createDatabase(container, 'ba_upgrade_closed'), {
      OAUTH_DYNAMIC_CLIENT_REGISTRATION: 'false'
    });
    try {
      const doc = await readJson(await closed.app.request('/.well-known/oauth-authorization-server'));
      expect(doc.token_endpoint_auth_methods_supported).toEqual([
        'client_secret_basic',
        'client_secret_post'
      ]);
    } finally {
      await closed.stop();
    }
  });

  it('a caller adds nothing of its own to Google’s page on a self-hosted instance', async () => {
    const google = await createTestApp(await createDatabase(container, 'ba_upgrade_google'), {
      GOOGLE_CLIENT_ID: 'fixture-google-id',
      GOOGLE_CLIENT_SECRET: 'fixture-google-secret'
    });
    try {
      const page = async (extra: Record<string, unknown>) => {
        const res = await google.app.request(
          `${AUTH}/sign-in/social`,
          json({ provider: 'google', callbackURL: '/', ...extra })
        );
        expect(res.status).toBe(200);
        const url = new URL((await readJson(res)).url);
        expect(url.origin).toBe('https://accounts.google.com');
        const params = Object.fromEntries(url.searchParams);
        // The two that differ from one start to the next.
        expect(params.state && params.code_challenge).toBeTruthy();
        return { ...params, state: '', code_challenge: '' };
      };
      const plain = await page({});
      const hostile = {
        hd: 'elsewhere.example',
        prompt: 'none',
        access_type: 'offline',
        login_hint: 'x@y.z'
      };
      expect(await page({ additionalParams: hostile })).toEqual(plain);
      expect(await page({ additionalData: hostile })).toEqual(plain);
    } finally {
      await google.stop();
    }
  });

  it('a sign-out hint ends its own session or nothing, never through a page of the library', async () => {
    const browser = { cookie: old.sessionCookie, accept: 'text/html', 'sec-fetch-mode': 'navigate' };
    const attempts = [
      '',
      '?id_token_hint=garbage',
      `?client_id=${old.clients.public.clientId}`,
      `?id_token_hint=${old.clients.public.idToken}`,
      '?id_token_hint=garbage&client_id=nobody'
    ];
    for (const query of attempts) {
      const res = await app.app.request(`${AUTH}/oauth2/end-session${query}`, {
        headers: { ...browser, ...from() }
      });
      expect(res.status, query).toBeGreaterThanOrEqual(400);
      expect(await res.text(), query).not.toContain('Confirm logout');
    }
    // The library lets a form's value win over the address's: so does the check in front of it.
    for (const hint of ['', 'garbage']) {
      const res = await app.app.request(
        `${AUTH}/oauth2/end-session?id_token_hint=${old.clients.public.idToken}`,
        {
          method: 'POST',
          headers: { ...browser, ...from(), 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ id_token_hint: hint })
        }
      );
      expect(res.status, `form hint "${hint}"`).toBe(400);
      const text = await res.text();
      expect(text).not.toContain('Confirm logout');
      if (!hint) expect(JSON.parse(text)).toMatchObject({ error: 'invalid_request' });
    }
    const confirm = await app.app.request(`${AUTH}/oauth2/end-session/confirm`, {
      method: 'POST',
      headers: { ...browser, ...from(), 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=confirm'
    });
    expect(confirm.status).toBe(404);
    const me = await app.app.request('/api/v1/me', { headers: { cookie: old.sessionCookie } });
    expect(me.status).toBe(200);
  });

  it('mounts the routes this file has ruled on, and no other', () => {
    const added = [
      // The library's sign-out hint by POST, and its confirmation page's own route: refused above.
      'POST /oauth2/end-session',
      'POST /oauth2/end-session/confirm',
      // The same request as the GET, in a form: the same checks, the same redirect.
      'POST /oauth2/authorize',
      // Needs a client authenticated by its own key, which nobody can register here.
      'POST /oauth2/client/rotate-keys'
    ];
    expect(routeTable(app)).toEqual([...old.routes, ...added].sort());
  });
});

/** Every route the sign-in library answers over HTTP on this boot, as `METHOD /path`. */
function routeTable(booted: TestApp): string[] {
  const out = new Set<string>();
  for (const value of Object.values(booted.auth.api)) {
    const endpoint = value as unknown as {
      path?: string;
      options?: { method?: string | string[]; metadata?: { SERVER_ONLY?: boolean } };
    };
    if (!endpoint.path || endpoint.options?.metadata?.SERVER_ONLY) continue;
    for (const method of [endpoint.options?.method ?? 'GET'].flat()) out.add(`${method} ${endpoint.path}`);
  }
  return [...out].sort();
}

function totpNow(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  return String((mac.readUInt32BE(mac[mac.length - 1]! & 0xf) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
