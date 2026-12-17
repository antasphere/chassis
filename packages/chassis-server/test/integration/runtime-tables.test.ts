import pg from 'pg';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureRuntimeTables } from '@antasphere/chassis-server/jobs';
import { ensureRateLimitTable } from '@antasphere/chassis-server/middleware';
import { createDb, type DbHandle } from '@antasphere/chassis-db';
import {
  ensureDirectUploadCompletionsTable,
  pgDirectUploadCompletions
} from '@antasphere/chassis-server/files';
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
let appUrl: string;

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
    `GRANT SELECT, INSERT, UPDATE, DELETE ON chassis_runtime.cron_runs, chassis_runtime.rate_limits,
       chassis_runtime.direct_upload_completions TO app_dml`
  );
  const u = new URL(url);
  u.username = 'app_dml';
  u.password = 'app_dml_pw';
  appUrl = u.toString();
  app = new pg.Pool({ connectionString: appUrl, max: 2 });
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

describe("the direct uploads' completion record on Postgres, on the role that may not create", () => {
  let handle: DbHandle;
  beforeAll(() => {
    handle = createDb(appUrl, {});
  });
  afterAll(async () => {
    await handle?.pool.end();
  });

  it('the release made it with the runtime tables, whatever FILES_DIRECT_UPLOAD said: the lazy check passes', async () => {
    await expect(ensureDirectUploadCompletionsTable(handle.db)).resolves.toBeUndefined();
  });

  it('claims once, refuses the replay, gives the claim back, claims again', async () => {
    const completions = pgDirectUploadCompletions(handle.db);
    const exp = Date.now() + 60_000;
    expect(await completions.claim('uploads/ws/a', exp)).toBe(true);
    expect(await completions.claim('uploads/ws/a', exp)).toBe(false);
    await completions.release('uploads/ws/a');
    expect(await completions.claim('uploads/ws/a', exp)).toBe(true);
  });

  it('a claim whose token expired is removed by the next claim; a live one stays', async () => {
    const completions = pgDirectUploadCompletions(handle.db);
    expect(await completions.claim('uploads/ws/old', Date.now() - 1_000)).toBe(true);
    expect(await completions.claim('uploads/ws/new', Date.now() + 60_000)).toBe(true);
    const { rows } = await owner.query<{ staging_key: string }>(
      `SELECT staging_key FROM chassis_runtime.direct_upload_completions WHERE staging_key LIKE 'uploads/ws/%' ORDER BY 1`
    );
    expect(rows.map((r) => r.staging_key)).toEqual(['uploads/ws/a', 'uploads/ws/new']);
  });
});

describe('the completion record made lazily, from many instances at once (no release ran)', () => {
  it('ten instances creating it on a fresh database all succeed', async () => {
    for (let round = 0; round < 5; round++) {
      const url = await createDatabase(container, `completions_race_${round}`);
      const handles = Array.from({ length: 10 }, () => createDb(url, {}, { max: 1 }));
      try {
        const results = await Promise.allSettled(
          handles.map((h) => ensureDirectUploadCompletionsTable(h.db))
        );
        expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      } finally {
        await Promise.all(handles.map((h) => h.pool.end()));
      }
    }
  });
});

describe('the upgrade from a 2.2.0 release candidate before rc.4 (cron_runs only)', () => {
  it('the next release adds the completion record, and the role granted by default privileges uses it', async () => {
    const url = await createDatabase(container, 'runtime_upgrade_rc3');
    const before = new pg.Pool({ connectionString: url, max: 2 });
    let role: DbHandle | undefined;
    try {
      // What a release of rc.1 to rc.3 left: the schema and the cron record.
      await before.query(`CREATE SCHEMA chassis_runtime`);
      await before.query(
        `CREATE TABLE chassis_runtime.cron_runs (queue text PRIMARY KEY, last_due_at timestamptz NOT NULL)`
      );
      // The grant the operator page asks for: on every table the owner makes there, now or later.
      await before.query(`CREATE ROLE app_upgrade LOGIN PASSWORD 'app_upgrade_pw'`);
      await before.query(`GRANT CONNECT ON DATABASE runtime_upgrade_rc3 TO app_upgrade`);
      await before.query(`REVOKE CREATE ON DATABASE runtime_upgrade_rc3 FROM PUBLIC`);
      await before.query(`GRANT USAGE ON SCHEMA chassis_runtime TO app_upgrade`);
      await before.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA chassis_runtime GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_upgrade`
      );
      await before.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA chassis_runtime TO app_upgrade`
      );

      await ensureRuntimeTables(before); // the next release, with the owner's rights
      const [row] = (
        await before.query<{ t: string | null }>(
          `SELECT to_regclass('chassis_runtime.direct_upload_completions')::text AS t`
        )
      ).rows;
      expect(row!.t).toBe('chassis_runtime.direct_upload_completions');

      const u = new URL(url);
      u.username = 'app_upgrade';
      u.password = 'app_upgrade_pw';
      role = createDb(u.toString(), {});
      expect(await pgDirectUploadCompletions(role.db).claim('uploads/ws/up', Date.now() + 60_000)).toBe(true);
    } finally {
      await role?.pool.end();
      await before.end();
    }
  });
});
