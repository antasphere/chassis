import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from 'jose';
import { createEmailVerificationToken } from 'better-auth/api';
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
  app = await createTestApp(await createDatabase(container, 'ba_upgrade'), {}, { email: mailer });
  await seed1622(app.db.pool, old.rows);
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await container?.stop();
});

/** One consented code for a client, as a browser and a connected app get it. */
async function codeFor(
  clientId: string,
  cookie: string,
  extra: Record<string, string> = {}
): Promise<{ code: string | null; location: string; verifier: string }> {
  const verifier = randomBytes(48).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: `openid profile email offline_access ${host.scopes.read}`,
    state: 'upgrade',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...extra
  });
  const target = async (res: Response) =>
    res.status === 302 ? (res.headers.get('location') ?? '') : ((await readJson(res)).url as string);
  let location = await target(
    await app.app.request(`${AUTH}/oauth2/authorize?${params}`, { headers: { cookie, ...from() } })
  );
  if (location.includes('/oauth/consent?')) {
    const consent = await app.app.request(
      `${AUTH}/oauth2/consent`,
      json({ accept: true, oauth_query: location.split('?')[1] }, cookie)
    );
    expect(consent.status).toBe(200);
    const body = await readJson(consent);
    location = body.redirect_uri ?? body.url;
  }
  return { code: new URL(location, 'http://x.invalid').searchParams.get('code'), location, verifier };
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
      // Both transports at once stay ambiguous, right secret or not.
      [
        b.clientId,
        { client_id: b.clientId, client_secret: b.clientSecret! },
        basic(b.clientId, b.clientSecret!)
      ]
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

  it('a resource row left from another PUBLIC_BASE_URL mints nothing', async () => {
    const stale = 'http://an-earlier-address.example/mcp';
    await app.db.pool.query(
      `INSERT INTO oauth_resource (id, identifier, name) VALUES ('stale-resource', $1, $1)`,
      [stale]
    );
    const clientId = old.clients.public.clientId;
    const { code, verifier } = await codeFor(clientId, old.sessionCookie, { resource: stale });
    const res = await token({
      grant_type: 'authorization_code',
      code: code ?? 'none',
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: stale
    });
    expect(res.status).toBe(400);
    expect((await readJson(res)).error).toBe('invalid_target');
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
