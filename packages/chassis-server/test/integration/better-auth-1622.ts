import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import type { HubUserFixture } from '@antasphere/chassis-server/testing';
import { host } from './helpers.js';

/**
 * The rows and raw values Better Auth 1.6.22 wrote through the chassis's real
 * routes (`test/fixtures/better-auth-1.6.22/capture.ts`), put into a database
 * the CURRENT migrations made: what an instance holds on the first boot after
 * the upgrade (PRDCT-3824).
 */
interface Rows {
  [table: string]: Array<Record<string, unknown>>;
}
export interface FixtureClient {
  clientId: string;
  clientSecret: string | null;
  rotatedOutRefreshToken: string;
  refreshToken: string;
  idToken: string;
}
interface Fixture {
  tables: string[];
  selfHosted: {
    owner: { email: string; name: string; password: string };
    sessionCookie: string;
    totpSecret: string;
    backupCodes: string[];
    apiKey: string;
    redirectUri: string;
    resource: string;
    clients: { public: FixtureClient; basic: FixtureClient; post: FixtureClient };
    routes: string[];
    discovery: Record<string, Record<string, unknown>>;
    rows: Rows;
  };
  cloud: {
    person: HubUserFixture;
    hubClientSecret: string;
    sessionCookie: string;
    routes: string[];
    rows: Rows;
  };
}

const text = readFileSync(
  fileURLToPath(new URL('../fixtures/better-auth-1.6.22/rows.json', import.meta.url)),
  'utf8'
);

/** The captured values, with the capture tool's scope names said in the host's. */
export const fixture = JSON.parse(
  text.replaceAll('things:read', host.scopes.read).replaceAll('things:write', host.scopes.write)
) as Fixture;

/** The key of the capture's tool: another host's keys have another prefix and are not read. */
export const FIXTURE_KEY_PREFIX = fixture.selfHosted.apiKey.split('_')[0]!;

/**
 * Insert one instance's captured rows, in foreign-key order. The capture is
 * dated: every row that had not expired when it was taken is given the time it
 * had left from now, so the suite does not start failing a month later.
 */
export async function seed1622(pool: pg.Pool, rows: Rows): Promise<void> {
  const takenAt = Date.parse(`${String(rows.user?.[0]?.created_at)}Z`);
  const shift = Date.now() - takenAt;
  for (const table of fixture.tables) {
    for (const row of rows[table] ?? []) {
      const values = { ...row };
      if (typeof values.expires_at === 'string' && !/[+Z]/.test(values.expires_at)) {
        values.expires_at = new Date(Date.parse(`${values.expires_at}Z`) + shift).toISOString();
      }
      const columns = Object.keys(values);
      const list = columns.map((c) => `"${c}"`).join(', ');
      await pool.query(
        `INSERT INTO "${table}" (${list}) SELECT ${list} FROM jsonb_populate_record(NULL::"${table}", $1::jsonb)`,
        [JSON.stringify(values)]
      );
    }
  }
}
