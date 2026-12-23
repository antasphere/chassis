import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { FakeHub, ssoLogin } from '@antasphere/chassis-server/testing';
import {
  createDatabase,
  createTestApp,
  extractCookie,
  host,
  readJson,
  RecordingEmailDriver,
  SETUP_TOKEN,
  startPostgres,
  type TestApp
} from '../../integration/helpers.js';

/**
 * What Better Auth 1.6.22 wrote, captured through the real routes of a real
 * boot BEFORE the bump to 1.7.30, so the tests on the new version read rows
 * the old one produced instead of rows we believe it produced.
 *
 * Run once, on the chassis at 2.3.1 (Better Auth 1.6.22); it refuses any other
 * version, so `rows.json` can never be overwritten by the version it judges:
 *
 *   npx vitest run --config test/fixtures/better-auth-1.6.22/vitest.capture.config.ts
 *
 * Every secret is a test's own, spelled as one. The instance's AUTH_SECRET is
 * the suite's (`integration-test-secret-…`).
 */

const here = dirname(fileURLToPath(import.meta.url));
const OWNER = {
  email: 'owner@fixture-1622.test',
  name: 'Fixture Owner',
  password: 'fixture-1622-owner-password'
};
const REDIRECT_URI = 'http://127.0.0.1:39162/callback';
const RESOURCE = 'http://localhost:3000/mcp';
const SCOPE = `openid profile email offline_access ${host.scopes.read}`;
const HUB_SECRET = 'fixture-1622/hub+secret/with+plus==';

const json = (body: unknown, cookie?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body)
});

async function rowsOf(pool: pg.Pool, tables: string[]): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const { rows } = await pool.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM "${table}" t`);
    out[table] = rows.map((r) => r.row);
  }
  return out;
}

/** In foreign-key order: what a test inserts, in this order. */
const TABLES = [
  'user',
  'session',
  'account',
  'jwks',
  'two_factor',
  'oauth_client',
  'oauth_consent',
  'oauth_refresh_token',
  'oauth_access_token',
  'instance_settings',
  'workspaces',
  'workspace_members',
  'api_keys'
];

function totp(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.replace(/=+$/, '')].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'));
  const key = Buffer.from((bits.join('').match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const at = mac[mac.length - 1]! & 0xf;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Every route the sign-in library answers over HTTP on this boot, as `METHOD /path`. */
function routeTable(app: TestApp): string[] {
  const out: string[] = [];
  for (const value of Object.values(app.auth.api)) {
    const endpoint = value as unknown as {
      path?: string;
      options?: { method?: string | string[]; metadata?: { SERVER_ONLY?: boolean } };
    };
    if (!endpoint.path || endpoint.options?.metadata?.SERVER_ONLY) continue;
    for (const method of [endpoint.options?.method ?? 'GET'].flat()) out.push(`${method} ${endpoint.path}`);
  }
  return [...new Set(out)].sort();
}

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
const captured: Record<string, unknown> = {};

beforeAll(async () => {
  const manifest = JSON.parse(
    await readFile(join(here, '../../../node_modules/better-auth/package.json'), 'utf8')
  ) as { version: string };
  if (manifest.version !== '1.6.22') {
    throw new Error(`this capture reads what 1.6.22 writes; the tree holds ${manifest.version}`);
  }
  [container, hub] = await Promise.all([
    startPostgres(),
    FakeHub.start({ clientId: host.hubClientId, clientSecret: HUB_SECRET })
  ]);
});

afterAll(async () => {
  await Promise.all([container?.stop(), hub?.stop()]);
});

describe('capture', () => {
  it('a self-hosted instance: a session, a second factor, a key, OAuth clients and their grants', async () => {
    const app = await createTestApp(
      await createDatabase(container, 'capture_oss'),
      {},
      { email: new RecordingEmailDriver() }
    );
    try {
      const setup = await app.app.request(
        '/api/v1/setup',
        json({ setupToken: SETUP_TOKEN, instanceName: 'Fixture 1.6.22', owner: OWNER })
      );
      expect(setup.status).toBe(201);
      const signIn = await app.app.request(
        '/api/v1/auth/sign-in/email',
        json({ email: OWNER.email, password: OWNER.password })
      );
      const first = extractCookie(signIn);

      const enable = await app.app.request(
        '/api/v1/auth/two-factor/enable',
        json({ password: OWNER.password }, first)
      );
      expect(enable.status).toBe(200);
      const enrolled = await readJson(enable);
      const totpSecret = new URL(enrolled.totpURI as string).searchParams.get('secret')!;
      const activated = await app.app.request(
        '/api/v1/auth/two-factor/verify-totp',
        json({ code: totp(totpSecret) }, first)
      );
      expect(activated.status).toBe(200);
      const cookie = extractCookie(activated);

      const key = await app.app.request(
        '/api/v1/api-keys',
        json({ name: 'fixture-1622', scopes: [host.scopes.read] }, cookie)
      );
      expect([200, 201]).toContain(key.status);
      const mintedKey = await readJson(key);

      const register = async (method: string, withSession: boolean) => {
        const res = await app.app.request(
          '/api/v1/auth/oauth2/register',
          json(
            {
              client_name: `fixture-1622-${method}`,
              redirect_uris: [REDIRECT_URI],
              token_endpoint_auth_method: method,
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
              software_id: 'fixture-1622-software'
            },
            withSession ? cookie : undefined
          )
        );
        expect([200, 201]).toContain(res.status);
        return readJson(res);
      };

      const grantFor = async (client: { client_id: string; client_secret?: string }) => {
        const verifier = randomBytes(48).toString('base64url');
        const params = new URLSearchParams({
          response_type: 'code',
          client_id: client.client_id,
          redirect_uri: REDIRECT_URI,
          scope: SCOPE,
          state: 'fixture-1622',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          resource: RESOURCE
        });
        const authorize = await app.app.request(`/api/v1/auth/oauth2/authorize?${params}`, {
          headers: { cookie }
        });
        const location =
          authorize.status === 302
            ? (authorize.headers.get('location') ?? '')
            : ((await readJson(authorize)).url as string);
        const consent = await app.app.request(
          '/api/v1/auth/oauth2/consent',
          json({ accept: true, oauth_query: location.split('?')[1] ?? '' }, cookie)
        );
        expect(consent.status).toBe(200);
        const body = await readJson(consent);
        const code = new URL(body.redirect_uri ?? body.url).searchParams.get('code')!;
        const secret = client.client_secret ? { client_secret: client.client_secret } : {};
        const post = async (form: Record<string, string>) => {
          const res = await app.app.request('/api/v1/auth/oauth2/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: client.client_id, ...secret, resource: RESOURCE, ...form })
          });
          expect(res.status).toBe(200);
          return readJson(res);
        };
        const granted = await post({
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier
        });
        const rotated = await post({ grant_type: 'refresh_token', refresh_token: granted.refresh_token });
        return {
          clientId: client.client_id,
          clientSecret: client.client_secret ?? null,
          rotatedOutRefreshToken: granted.refresh_token as string,
          refreshToken: rotated.refresh_token as string,
          accessToken: rotated.access_token as string,
          idToken: (rotated.id_token as string | undefined) ?? null
        };
      };

      captured.selfHosted = {
        owner: OWNER,
        sessionCookie: cookie,
        totpSecret,
        backupCodes: enrolled.backupCodes,
        apiKey: mintedKey.key ?? mintedKey.apiKey?.key ?? mintedKey.secret,
        redirectUri: REDIRECT_URI,
        resource: RESOURCE,
        scope: SCOPE,
        clients: {
          public: await grantFor(await register('none', false)),
          basic: await grantFor(await register('client_secret_basic', true)),
          post: await grantFor(await register('client_secret_post', true))
        },
        routes: routeTable(app),
        discovery: {
          'oauth-authorization-server': await readJson(
            await app.app.request('/.well-known/oauth-authorization-server')
          ),
          'openid-configuration': await readJson(await app.app.request('/.well-known/openid-configuration'))
        },
        rows: await rowsOf(app.db.pool, TABLES)
      };
      expect((captured.selfHosted as { apiKey?: string }).apiKey).toBeTruthy();
    } finally {
      await app.stop();
    }
  });

  it('a cloud instance: a person signed in at the hub, with the stored grant', async () => {
    const app: TestApp = await createTestApp(await createDatabase(container, 'capture_cloud'), {
      EDITION: 'cloud',
      HUB_ISSUER_URL: hub.issuer,
      HUB_CLIENT_ID: host.hubClientId,
      HUB_CLIENT_SECRET: HUB_SECRET
    });
    try {
      const setup = await app.app.request(
        '/api/v1/setup',
        json({ setupToken: SETUP_TOKEN, instanceName: 'Fixture 1.6.22 cloud', owner: OWNER })
      );
      expect(setup.status).toBe(201);
      const person = {
        sub: 'fixture-1622-hub-user',
        email: 'person@fixture-1622.test',
        name: 'Fixture Person',
        workspaceId: '16220000-aaaa-4bbb-8ccc-000000000001',
        role: 'member',
        workspaceName: 'Fixture Org',
        overrides: { idTokenSid: 'fixture-1622-hub-session' }
      };
      const sessionCookie = await ssoLogin(app, hub, person);
      captured.cloud = {
        person,
        hubClientSecret: HUB_SECRET,
        sessionCookie,
        routes: routeTable(app),
        rows: await rowsOf(app.db.pool, TABLES)
      };
    } finally {
      await app.stop();
    }
  });

  it('writes the fixture', async () => {
    await writeFile(
      join(here, 'rows.json'),
      JSON.stringify(
        {
          about:
            'Rows and raw values Better Auth 1.6.22 produced through the real routes (capture.ts). Test-only secrets.',
          authSecret: 'integration-test-secret-0123456789abcdef0123456789abcdef',
          tables: TABLES,
          ...captured
        },
        null,
        2
      ) + '\n'
    );
  });
});
