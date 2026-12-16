import pg from 'pg';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureRuntimeTables } from '@antasphere/chassis-server/jobs';
import { ensureRateLimitTable } from '@antasphere/chassis-server/middleware';
import { createDatabase, startPostgres } from './helpers.js';

/**
 * The release creates the runtime tables with the owner's rights; the app
 * then runs on a role that may read and write them but create nothing (what
 * a function host's least-privilege role looks like). Every `jobs.runDue`
 * call first makes sure the tables exist: on that role it must pass, and
 * Postgres checks the CREATE privilege before it honours IF NOT EXISTS, so
 * the check reads before it creates (verifier round 1, PRDCT-6525).
 */
let container: StartedPostgreSqlContainer;
let owner: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  container = await startPostgres();
  const url = await createDatabase(container, 'runtime_dml_role');
  owner = new pg.Pool({ connectionString: url, max: 2 });
  // What the release step does, with the owner's rights.
  await ensureRuntimeTables(owner);
  await ensureRateLimitTable(owner);
  await owner.query(`CREATE ROLE app_dml LOGIN PASSWORD 'app_dml_pw'`);
  await owner.query(`GRANT CONNECT ON DATABASE runtime_dml_role TO app_dml`);
  await owner.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await owner.query(`REVOKE CREATE ON DATABASE runtime_dml_role FROM PUBLIC`);
  await owner.query(`GRANT USAGE ON SCHEMA chassis_runtime TO app_dml`);
  await owner.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON chassis_runtime.cron_runs, chassis_runtime.rate_limits TO app_dml`
  );
  const u = new URL(url);
  u.username = 'app_dml';
  u.password = 'app_dml_pw';
  app = new pg.Pool({ connectionString: u.toString(), max: 2 });
}, 180_000);

afterAll(async () => {
  await app?.end();
  await owner?.end();
  await container?.stop();
});

describe('the runtime tables on a role that may not create', () => {
  it('the role cannot create a schema (the premise)', async () => {
    await expect(app.query(`CREATE SCHEMA IF NOT EXISTS chassis_runtime`)).rejects.toThrow(
      /permission denied/
    );
  });

  it('ensureRuntimeTables passes once the release made the tables', async () => {
    await expect(ensureRuntimeTables(app)).resolves.toBeUndefined();
    await app.query(`INSERT INTO chassis_runtime.cron_runs VALUES ('probe', now())`);
  });

  it('ensureRateLimitTable passes on the same role', async () => {
    await expect(ensureRateLimitTable(app)).resolves.toBeUndefined();
  });
});

describe('the first creation, from many instances at once', () => {
  it('ten instances creating the runtime tables on a fresh database all succeed (the lock serializes them)', async () => {
    // Without the lock, concurrent CREATE ... IF NOT EXISTS collide on the
    // catalog's unique indexes (23505); a few rounds make the race likely.
    for (let round = 0; round < 5; round++) {
      const url = await createDatabase(container, `runtime_race_${round}`);
      const pools = Array.from({ length: 10 }, () => new pg.Pool({ connectionString: url, max: 1 }));
      try {
        const results = await Promise.allSettled(pools.map((p) => ensureRuntimeTables(p)));
        expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      } finally {
        await Promise.all(pools.map((p) => p.end()));
      }
    }
  });
});
