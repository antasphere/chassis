import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { RateLimiterMemory, RateLimiterPostgres } from 'rate-limiter-flexible';
import { createRateLimiters, ensureRateLimitTable } from '@antasphere/chassis-server/middleware';
import type { Logger } from '@antasphere/chassis-server/logger';
import { createDatabase, createTestApp, startPostgres, type TestApp } from './helpers.js';

/**
 * RATE_LIMIT_STORE=postgres (PRDCT-6525): the counters of every bucket live in
 * ONE table of the app's database, `chassis_runtime.rate_limits`, so two
 * instances of the tool (two function instances, two replicas) spend the same
 * budget without a Redis. Unset, the store is 2.1's: memory (or Redis), and
 * the database gets no runtime table.
 */

const quietLogger = (): Logger =>
  ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as unknown as Logger;

const POSTGRES = { REDIS_URL: undefined, RATE_LIMIT_STORE: 'postgres' as const };

let container: StartedPostgreSqlContainer;
const pools: pg.Pool[] = [];

const poolOn = (url: string) => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  pools.push(pool);
  return pool;
};

const tableExists = async (pool: pg.Pool) =>
  (await pool.query<{ t: string | null }>(`SELECT to_regclass('chassis_runtime.rate_limits')::text AS t`))
    .rows[0]?.t ?? null;

beforeAll(async () => {
  container = await startPostgres();
});

afterAll(async () => {
  for (const pool of pools) await pool.end().catch(() => {});
  await container?.stop();
});

describe('the table', () => {
  it('is created on a fresh database, exactly as the library would make it, and ensuring it twice is harmless', async () => {
    const url = await createDatabase(container, 'rl_fresh');
    const pool = poolOn(url);
    expect(await tableExists(pool)).toBeNull();

    await createRateLimiters(POSTGRES, quietLogger(), undefined, pool);
    expect(await tableExists(pool)).toBe('chassis_runtime.rate_limits');

    const columns = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'chassis_runtime' AND table_name = 'rate_limits' ORDER BY ordinal_position`
    );
    expect(columns.rows).toEqual([
      { column_name: 'key', data_type: 'character varying', is_nullable: 'NO' },
      { column_name: 'points', data_type: 'integer', is_nullable: 'NO' },
      { column_name: 'expire', data_type: 'bigint', is_nullable: 'YES' }
    ]);

    await ensureRateLimitTable(pool);
    await ensureRateLimitTable(pool);
    await Promise.all([ensureRateLimitTable(pool), ensureRateLimitTable(poolOn(url))]);
    expect(await tableExists(pool)).toBe('chassis_runtime.rate_limits');
  });

  it('two instances creating it at the same moment on a fresh database both succeed', async () => {
    const url = await createDatabase(container, 'rl_race');
    await Promise.all([ensureRateLimitTable(poolOn(url)), ensureRateLimitTable(poolOn(url))]);
    expect(await tableExists(poolOn(url))).toBe('chassis_runtime.rate_limits');
  });
});

describe('two instances on one database', () => {
  it('share one bucket: the second sees the points the first consumed, and refuses past the budget', async () => {
    const url = await createDatabase(container, 'rl_shared');
    const first = await createRateLimiters(POSTGRES, quietLogger(), undefined, poolOn(url));
    const second = await createRateLimiters(POSTGRES, quietLogger(), undefined, poolOn(url));
    expect(first.login).toBeInstanceOf(RateLimiterPostgres);

    // login: 10 points per 15 minutes.
    for (let i = 0; i < 6; i++) await first.login.consume('203.0.113.7');
    const seen = await second.login.get('203.0.113.7');
    expect(seen?.consumedPoints).toBe(6);

    for (let i = 0; i < 4; i++) await second.login.consume('203.0.113.7');
    await expect(first.login.consume('203.0.113.7')).rejects.toMatchObject({ remainingPoints: 0 });
    // Another key, and the same key in another bucket, are untouched.
    expect((await second.login.consume('203.0.113.8')).consumedPoints).toBe(1);
    expect((await second.otp.consume('203.0.113.7')).consumedPoints).toBe(1);

    const rows = await poolOn(url).query<{ key: string; points: number }>(
      `SELECT key, points FROM chassis_runtime.rate_limits WHERE key LIKE 'rl:login:%' ORDER BY key`
    );
    expect(rows.rows).toEqual([
      { key: 'rl:login:203.0.113.7', points: 11 },
      { key: 'rl:login:203.0.113.8', points: 1 }
    ]);
  });

  it('a tool bucket and the shared factory ride the same table', async () => {
    const url = await createDatabase(container, 'rl_tool');
    const a = await createRateLimiters(
      POSTGRES,
      quietLogger(),
      { mine: { prefix: 'tool-mine', points: 3, durationSec: 60 } },
      poolOn(url)
    );
    const b = await createRateLimiters(
      POSTGRES,
      quietLogger(),
      { mine: { prefix: 'tool-mine', points: 3, durationSec: 60 } },
      poolOn(url)
    );
    await a.mine.consume('k');
    await a.mine.consume('k');
    await b.mine.consume('k');
    await expect(a.mine.consume('k')).rejects.toMatchObject({ remainingPoints: 0 });
    await a.make('apiq:5', 5, 60).consume('key:1');
    expect((await b.make('apiq:5', 5, 60).get('key:1'))?.consumedPoints).toBe(1);
  });

  it('fails open to the instance memory when the table is not reachable', async () => {
    const url = await createDatabase(container, 'rl_insurance');
    const pool = poolOn(url);
    const logger = quietLogger();
    const limiters = await createRateLimiters(POSTGRES, logger, undefined, pool);
    await pool.query('DROP SCHEMA chassis_runtime CASCADE');
    // The store errors; the insurance limiter answers, with the same budget.
    for (let i = 0; i < 10; i++) await limiters.login.consume('203.0.113.9');
    await expect(limiters.login.consume('203.0.113.9')).rejects.toMatchObject({ remainingPoints: 0 });
  });
});

describe('unset: 2.1 exactly', () => {
  it('memory limiters, and no runtime table in the database', async () => {
    const pool = poolOn(await createDatabase(container, 'rl_default'));
    const limiters = await createRateLimiters({ REDIS_URL: undefined }, quietLogger(), undefined, pool);
    expect(limiters.login).toBeInstanceOf(RateLimiterMemory);
    expect(limiters.make('x', 1, 1)).toBeInstanceOf(RateLimiterMemory);
    expect(await tableExists(pool)).toBeNull();
    const forced = await createRateLimiters(
      { REDIS_URL: 'redis://127.0.0.1:1', RATE_LIMIT_STORE: 'memory' },
      quietLogger(),
      undefined,
      pool
    );
    expect(forced.login).toBeInstanceOf(RateLimiterMemory);
  });
});

describe('the boot', () => {
  let a: TestApp | undefined;
  let b: TestApp | undefined;
  let plain: TestApp | undefined;

  afterAll(async () => {
    await a?.stop();
    await b?.stop();
    await plain?.stop();
  });

  const setupAttempt = (app: TestApp) =>
    app.app.request('/api/v1/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.4' },
      body: JSON.stringify({ setupToken: 'not-the-token' })
    });

  it('with RATE_LIMIT_STORE=postgres, two booted instances spend one setup budget', async () => {
    const url = await createDatabase(container, 'rl_boot');
    a = await createTestApp(url, { RATE_LIMIT_STORE: 'postgres' });
    b = await createTestApp(url, { RATE_LIMIT_STORE: 'postgres' });
    expect(await tableExists(a.db.pool)).toBe('chassis_runtime.rate_limits');
    // setup: 5 attempts per address per hour, spent on arrival.
    for (let i = 0; i < 3; i++) expect((await setupAttempt(a)).status).not.toBe(429);
    for (let i = 0; i < 2; i++) expect((await setupAttempt(b)).status).not.toBe(429);
    expect((await setupAttempt(a)).status).toBe(429);
  });

  it('unset, a booted instance keeps its counters to itself and makes no table', async () => {
    const url = await createDatabase(container, 'rl_boot_default');
    plain = await createTestApp(url);
    expect(await tableExists(plain.db.pool)).toBeNull();
  });
});
