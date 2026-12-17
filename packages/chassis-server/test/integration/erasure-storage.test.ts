import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { ERASURE_OBJECT_PREFIX } from '@antasphere/chassis-server/accounts';
import { createStorageDriver } from '@antasphere/chassis-server/storage';
import {
  createDatabase,
  createTestApp,
  extractCookie,
  startPostgres,
  SETUP_TOKEN,
  type TestApp
} from './helpers.js';

/**
 * PRDCT-6525: the erasure record on object storage (`ERASURE_LOG_STORE=storage`),
 * against the host's own storage driver (built from the booted app's env,
 * whichever driver the host runs). An erasure leaves ONE object under
 * `_chassis/erasures/` and nothing in `DATA_DIR/erasures.jsonl`; a boot that
 * finds the erased user present again (a restore from an older dump)
 * re-erases them from that object and audits the replay, exactly as the
 * file form does (boot-posture.test.ts, OPS-3).
 */

const OWNER = { email: 'owner@erasure-storage.test', name: 'Owner', password: 'owner-password-12345' };
const STORE = { ERASURE_LOG_STORE: 'storage' };

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body)
});

let container: StartedPostgreSqlContainer;

beforeAll(async () => {
  container = await startPostgres();
}, 180_000);

afterAll(async () => {
  await container?.stop();
});

describe('erasure tombstone on the storage driver (ERASURE_LOG_STORE=storage)', () => {
  let url: string;
  let app: TestApp;
  let dataDir: string;
  let ownerCookie: string;
  const VICTIM_ID = 'u-erased-storage';

  async function seedMember(a: TestApp, id: string, email: string): Promise<string> {
    await a.db.pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, $2, $3, true, now(), now())`,
      [id, email, email]
    );
    await a.db.pool.query(
      `INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
       VALUES ($1, $2, 'credential', $3, 'hash', now(), now())`,
      [`acc-${id}`, id, id]
    );
    const ws = await a.db.pool.query<{ id: string }>(`SELECT id FROM workspaces LIMIT 1`);
    const m = await a.db.pool.query<{ id: string }>(
      `INSERT INTO workspace_members (workspace_id, user_id, role, origin, is_active)
       VALUES ($1, $2, 'member', 'local', true) RETURNING id`,
      [ws.rows[0]!.id, id]
    );
    return m.rows[0]!.id;
  }

  beforeAll(async () => {
    url = await createDatabase(container, 'erasure_storage');
    app = await createTestApp(url, STORE);
    dataDir = app.env.DATA_DIR;
    const setup = await app.app.request(
      '/api/v1/setup',
      json({ setupToken: SETUP_TOKEN, instanceName: 'Erasure storage', owner: OWNER })
    );
    expect(setup.status).toBe(201);
    ownerCookie = extractCookie(
      await app.app.request(
        '/api/v1/auth/sign-in/email',
        json({ email: OWNER.email, password: OWNER.password })
      )
    );
  });

  afterAll(async () => {
    await app.stop();
  });

  it('an admin erasure leaves one object under the prefix (the id, a keyed fingerprint, never the email) and no data-dir file', async () => {
    const memberId = await seedMember(app, VICTIM_ID, 'victim@erasure-storage.test');
    const res = await app.app.request(`/api/v1/members/${memberId}`, {
      method: 'DELETE',
      headers: { cookie: ownerCookie }
    });
    expect(res.status).toBe(200);

    const storage = createStorageDriver(app.env);
    const keys = await storage.list!(ERASURE_OBJECT_PREFIX);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`-${VICTIM_ID}\\.json$`));
    const raw = await text(await storage.getStream(keys[0]!));
    const tomb = JSON.parse(raw) as { userId: string; emailHash: string; at: string };
    expect(tomb.userId).toBe(VICTIM_ID);
    expect(tomb.emailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(raw).not.toContain('victim@erasure-storage.test');
    expect(existsSync(join(dataDir, 'erasures.jsonl'))).toBe(false);
  });

  it('a boot that finds the erased user PRESENT again re-erases them from the object and audits the replay', async () => {
    await seedMember(app, VICTIM_ID, 'victim@erasure-storage.test');
    await app.stop();
    app = await createTestApp(url, { DATA_DIR: dataDir, ...STORE });
    const users = await app.db.pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [VICTIM_ID]);
    expect(users.rows).toHaveLength(0);
    const members = await app.db.pool.query(`SELECT 1 FROM workspace_members WHERE user_id = $1`, [
      VICTIM_ID
    ]);
    expect(members.rows).toHaveLength(0);
    const audit = await app.db.pool.query<{ action: string; actor_via: string | null; resource_id: string }>(
      `SELECT action, actor_via, resource_id FROM audit_log WHERE action = 'user.erasure_replayed'`
    );
    expect(audit.rows).toEqual([
      { action: 'user.erasure_replayed', actor_via: 'system', resource_id: VICTIM_ID }
    ]);
    expect(app.state.ready).toBe(true);
  });
});
