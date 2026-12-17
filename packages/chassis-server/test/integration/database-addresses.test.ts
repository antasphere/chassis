import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, createTestApp, startPostgres, type TestApp } from './helpers.js';

/**
 * The two database addresses and the two pool sizes (PRDCT-6525).
 *
 * `DATABASE_DIRECT_URL` carries every session advisory lock, `DATABASE_URL`
 * the app's pool and the job runtime. The proof is observable in Postgres:
 * the two addresses name the same database under two `application_name`s,
 * the suite holds the migration lock and the job-install lock itself, and
 * reads in `pg_locks` / `pg_stat_activity` which session the boot waits on
 * them with.
 *
 * `DATABASE_POOL_MAX` and `JOBS_POOL_MAX` size the app's pool and pg-boss's;
 * unset, both stay at 2.1's ten.
 */

/** The chassis's session lock keys (chassis-db migrate.ts, jobs/pgboss.ts). */
const MIGRATION_LOCK_KEY = 7_432_001;
const PGBOSS_INSTALL_LOCK_KEY = 7_432_004;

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

/** The pg-boss pool behind the job runtime (pg-boss 10's `Db`, opened by `start`). */
const bossPool = (app: TestApp): pg.Pool => (app.jobs.boss.getDb() as unknown as { pool: pg.Pool }).pool;

/** Does the promise settle within `ms`? */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = promise.then(
    () => true as const,
    () => true as const
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The application_name of the session WAITING on a single-key advisory lock, once one waits. */
async function waiterOn(admin: pg.Client, key: number): Promise<string> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { rows } = await admin.query<{ application_name: string }>(
      `SELECT a.application_name
         FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND NOT l.granted
          AND l.classid = 0 AND l.objid = $1 AND l.objsubid = 1`,
      [key]
    );
    if (rows[0]) return rows[0].application_name;
    if (Date.now() > deadline) throw new Error(`nobody waited on advisory lock ${key}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('two database addresses (DATABASE_DIRECT_URL)', () => {
  it('the migration lock and the job-install lock are taken on the direct address; the app pool stays on DATABASE_URL', async () => {
    const url = await createDatabase(container, 'addresses_direct');
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    let app: TestApp | undefined;
    try {
      // The suite holds both locks: the boot must queue behind them, and
      // pg_locks says on which of its sessions.
      await admin.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      await admin.query('SELECT pg_advisory_lock($1)', [PGBOSS_INSTALL_LOCK_KEY]);
      const booting = createTestApp(withAppName(url, 'pooled'), {
        DATABASE_DIRECT_URL: withAppName(url, 'direct')
      });
      booting.catch(() => {}); // awaited below; a refusal must not surface as unhandled meanwhile

      expect(await waiterOn(admin, MIGRATION_LOCK_KEY)).toBe('direct');
      await admin.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);

      expect(await waiterOn(admin, PGBOSS_INSTALL_LOCK_KEY)).toBe('direct');
      await admin.query('SELECT pg_advisory_unlock($1)', [PGBOSS_INSTALL_LOCK_KEY]);

      app = await booting;
      expect(app.state.ready).toBe(true);
      const { rows } = await app.db.pool.query<{ name: string }>(
        `SELECT current_setting('application_name') AS name`
      );
      expect(rows[0]!.name).toBe('pooled');
    } finally {
      await app?.stop();
      await admin.end();
    }
  });

  it('unset, the one address carries the locks as in 2.1', async () => {
    const url = await createDatabase(container, 'addresses_single');
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    let app: TestApp | undefined;
    try {
      await admin.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      const booting = createTestApp(withAppName(url, 'only'));
      booting.catch(() => {});
      expect(await waiterOn(admin, MIGRATION_LOCK_KEY)).toBe('only');
      await admin.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      app = await booting;
      expect(app.state.ready).toBe(true);
    } finally {
      await app?.stop();
      await admin.end();
    }
  });
});

describe('pool sizes (DATABASE_POOL_MAX, JOBS_POOL_MAX)', () => {
  it('unset, the app pool and the job runtime pool hold ten connections each', async () => {
    const app = await createTestApp(await createDatabase(container, 'pools_default'));
    try {
      expect(app.db.pool.options.max).toBe(10);
      expect(bossPool(app).options.max).toBe(10);
    } finally {
      await app.stop();
    }
  });

  it('set, each pool holds its own size: a checkout beyond it waits for a release', async () => {
    const app = await createTestApp(await createDatabase(container, 'pools_sized'), {
      DATABASE_POOL_MAX: '2',
      JOBS_POOL_MAX: '3'
    });
    const held: pg.PoolClient[] = [];
    try {
      expect(app.db.pool.options.max).toBe(2);
      expect(bossPool(app).options.max).toBe(3);

      held.push(await app.db.pool.connect(), await app.db.pool.connect());
      const third = app.db.pool.connect();
      expect(await settlesWithin(third, 500)).toBe(false);
      held.shift()!.release();
      held.push(await third);
    } finally {
      for (const client of held) client.release();
      await app.stop();
    }
  });
});
