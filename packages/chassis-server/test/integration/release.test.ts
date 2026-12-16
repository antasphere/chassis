import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createRequire } from 'node:module';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  APIKEY_EXPIRY_QUEUE,
  AUDIT_PURGE_QUEUE,
  IDEMPOTENCY_PURGE_QUEUE,
  ORPHAN_USER_PURGE_QUEUE,
  USAGE_HELD_QUEUE,
  USAGE_QUEUE
} from '@antasphere/chassis-server/jobs';
import { WEBHOOK_DELIVERIES_QUEUE, WEBHOOK_EVENTS_QUEUE } from '@antasphere/chassis-server/webhooks';
import { createDatabase, createTestApp, host, SETUP_TOKEN, startPostgres } from './helpers.js';

/**
 * The release step (PRDCT-6525, docs/functions-profile-contract.md §4): once
 * per deploy, before traffic, it applies the migrations and installs the job
 * runtime (pg-boss's schema, every queue and schedule, the runtime tables),
 * then closes everything it opened. After it, an `api` boot with
 * `AUTO_MIGRATE=false` reaches ready on a database no worker ever touched.
 *
 * Skips under a host that does not hand the suite its release step.
 */

let container: StartedPostgreSqlContainer;

beforeAll(async () => {
  container = await startPostgres();
}, 180_000);

afterAll(async () => {
  await container?.stop();
});

const withAppName = (url: string, name: string) => {
  const u = new URL(url);
  u.searchParams.set('application_name', name);
  return u.toString();
};

async function release(url: string, extra: Record<string, string> = {}) {
  return host.release!({
    DATABASE_URL: url,
    DATA_DIR: await mkdtemp(join(tmpdir(), 'chassis-release-')),
    AUTH_SECRET: 'integration-test-secret-0123456789abcdef0123456789abcdef',
    SETUP_TOKEN,
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    ...extra
  });
}

async function query<T extends pg.QueryResultRow>(url: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end();
  }
}

describe.skipIf(!host.release)('the release step (PRDCT-6525)', () => {
  it('on a fresh database: every migration, pg-boss and every queue, the runtime tables; an api boot then reaches ready', async () => {
    const url = await createDatabase(container, 'release_fresh');
    // SERVICE_ROLE and AUTO_MIGRATE are the profile's, and the release ignores both.
    const report = await release(url, { SERVICE_ROLE: 'api', AUTO_MIGRATE: 'false' });

    expect(report.migrations.onDisk).toBeGreaterThan(0);
    expect(report.migrations.applied).toBe(report.migrations.onDisk);
    expect(report.queues).toEqual(
      expect.arrayContaining([
        USAGE_HELD_QUEUE,
        USAGE_QUEUE,
        AUDIT_PURGE_QUEUE,
        APIKEY_EXPIRY_QUEUE,
        IDEMPOTENCY_PURGE_QUEUE,
        WEBHOOK_EVENTS_QUEUE,
        WEBHOOK_DELIVERIES_QUEUE,
        ORPHAN_USER_PURGE_QUEUE
      ])
    );
    expect(report.queues.indexOf(USAGE_HELD_QUEUE)).toBeLessThan(report.queues.indexOf(USAGE_QUEUE));
    expect(report.queues.at(-1)).toBe(ORPHAN_USER_PURGE_QUEUE);
    expect(report.tookMs).toBeGreaterThan(0);

    const installed = await query<{ name: string }>(url, 'SELECT name FROM pgboss.queue');
    expect(installed.map((q) => q.name)).toEqual(expect.arrayContaining(report.queues));
    const schedules = await query<{ name: string }>(url, 'SELECT name FROM pgboss.schedule');
    expect(schedules.map((s) => s.name)).toEqual(
      expect.arrayContaining([APIKEY_EXPIRY_QUEUE, IDEMPOTENCY_PURGE_QUEUE])
    );
    const [table] = await query<{ t: string | null }>(
      url,
      `SELECT to_regclass('chassis_runtime.cron_runs')::text AS t`
    );
    expect(table!.t).toBe('chassis_runtime.cron_runs');

    const app = await createTestApp(url, { SERVICE_ROLE: 'api', AUTO_MIGRATE: 'false' });
    try {
      expect(app.state.ready).toBe(true);
      expect((await app.app.request('/readyz')).status).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('is idempotent: a second release applies nothing and installs the same queues', async () => {
    const url = await createDatabase(container, 'release_twice');
    const first = await release(url);
    const second = await release(url);
    expect(second.migrations).toEqual({ applied: 0, onDisk: first.migrations.onDisk });
    expect(second.queues).toEqual(first.queues);
  });

  it('runs on DATABASE_DIRECT_URL alone, and leaves no session open on the server when it answers', async () => {
    const url = await createDatabase(container, 'release_direct');
    await release(url, {
      // An address nothing answers on: the release must never need it.
      DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/unreachable',
      DATABASE_DIRECT_URL: withAppName(url, 'release-direct')
    });
    // Nothing else connects to this database: any session but the probe's own
    // is one the release left open (pg-boss names its own `pgboss`). pool.end()
    // answers before the sockets are gone: the server's view settles within moments.
    // Two seconds, well under pg-pool's ten-second idle timeout, which would
    // close a forgotten pool's connections on its own and hide the leak.
    const deadline = Date.now() + 2_000;
    let open: Array<{ application_name: string }> = [];
    for (;;) {
      open = await query<{ application_name: string }>(
        url,
        `SELECT application_name FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()`
      );
      if (open.length === 0 || Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(open).toEqual([]);
    // Everything ran on the direct address: pg-boss's schema and queues are there.
    const [installed] = await query<{ n: number }>(url, 'SELECT count(*)::int AS n FROM pgboss.queue');
    expect(installed!.n).toBeGreaterThan(0);
  });

  it('creates the shared rate-limit table when the instance counts in Postgres, and only then', async () => {
    const regclass = async (url: string) =>
      (
        await query<{ t: string | null }>(url, `SELECT to_regclass('chassis_runtime.rate_limits')::text AS t`)
      )[0]!.t;
    const plain = await createDatabase(container, 'release_no_rate_table');
    await release(plain);
    expect(await regclass(plain)).toBeNull();
    const counted = await createDatabase(container, 'release_rate_table');
    await release(counted, { RATE_LIMIT_STORE: 'postgres' });
    expect(await regclass(counted)).toBe('chassis_runtime.rate_limits');
  });

  it("creates the direct uploads' completion record when the switch is on, and only then", async () => {
    const regclass = async (url: string) =>
      (
        await query<{ t: string | null }>(
          url,
          `SELECT to_regclass('chassis_runtime.direct_upload_completions')::text AS t`
        )
      )[0]!.t;
    const plain = await createDatabase(container, 'release_no_direct_table');
    await release(plain);
    expect(await regclass(plain)).toBeNull();
    const direct = await createDatabase(container, 'release_direct_table');
    // The switch needs the S3 driver; the release itself never reaches the bucket.
    await release(direct, {
      FILES_DIRECT_UPLOAD: 'true',
      STORAGE_DRIVER: 's3',
      S3_BUCKET: 'release-test',
      S3_REGION: 'us-east-1',
      S3_ENDPOINT: 'http://127.0.0.1:9',
      S3_ACCESS_KEY_ID: 'release-test',
      S3_SECRET_ACCESS_KEY: 'release-test'
    });
    expect(await regclass(direct)).toBe('chassis_runtime.direct_upload_completions');
  });

  it('registers no poller, whatever SERVICE_ROLE says (it runs no job)', async () => {
    // pg-boss 10 copies its manager's methods onto each instance when it is
    // built, so the spy goes on the manager before the release builds one.
    const Manager = createRequire(createRequire(import.meta.url).resolve('pg-boss'))('./manager.js') as {
      prototype: { work: (...args: unknown[]) => unknown };
    };
    const work = vi.spyOn(Manager.prototype, 'work');
    try {
      const url = await createDatabase(container, 'release_no_pollers');
      await release(url, { SERVICE_ROLE: 'all' });
      expect(work).not.toHaveBeenCalled();
      // The probe sees a worker's boot: the same spy, an `all` boot, pollers registered.
      const worker = await createTestApp(url);
      await worker.stop();
      expect(work).toHaveBeenCalled();
    } finally {
      work.mockRestore();
    }
  });

  it('refuses a database AHEAD of the image: the deploy stops', async () => {
    const url = await createDatabase(container, 'release_ahead');
    await release(url);
    await query(url, `INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)`, [
      'f'.repeat(64),
      Date.now()
    ]);
    await expect(release(url)).rejects.toThrow(/AHEAD of this image/);
  });
});
