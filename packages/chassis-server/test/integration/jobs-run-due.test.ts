import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APIKEY_EXPIRY_QUEUE, IDEMPOTENCY_PURGE_QUEUE } from '@antasphere/chassis-server/jobs';
import { WEBHOOK_DELIVERIES_QUEUE, WEBHOOK_EVENTS_QUEUE } from '@antasphere/chassis-server/webhooks';
import {
  createDatabase,
  createTestApp,
  extractCookie,
  readJson,
  SETUP_TOKEN,
  startPostgres,
  type TestApp
} from './helpers.js';

/**
 * Jobs without a poller (PRDCT-6525, docs/functions-profile-contract.md §4):
 * an `api`-role instance runs no poller and no cron clock, and `jobs.runDue`
 * does in one call what they would have done: pg-boss's maintenance, each
 * cron due since its last run (once, however many runs it missed, never
 * twice for two concurrent calls), then every queue until empty, the budget
 * spent or the signal aborted.
 *
 * The file runs under any host: the queues it drives are the chassis's
 * (`@antasphere/chassis-server/jobs`, `/webhooks`), the events it emits the
 * chassis's own (`member.joined`, `member.removed`), the receiver a loopback
 * server. One `all` boot installs pg-boss; every test runs on the `api` boot.
 */

const PASSWORD = 'a-long-run-due-password-1';
const OWNER = { email: 'owner@run-due.test', name: 'Run Due Owner', password: PASSWORD };
const ORIGIN = 'http://localhost:3000';
/** The receiver's slow path holds each answer this long: longer than the budget below. */
const SLOW_MS = 3000;

let container: StartedPostgreSqlContainer;
let app: TestApp;
let ownerCookie = '';
let workspaceId = '';

// ── The receiver ─────────────────────────────────────────────────────────────

let server: http.Server;
let base = '';
const received: Array<{ url: string; id: string }> = [];

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
  body: JSON.stringify(body)
});

async function createEndpoint(url: string, events: string[]): Promise<string> {
  const res = await app.app.request('/api/v1/webhooks', json({ url, events }, { cookie: ownerCookie }));
  const body = await readJson(res);
  expect({ status: res.status, body }).toMatchObject({ status: 201 });
  return body.id as string;
}

/** The daily cron whose one run per day falls `minutesAgo` minutes before the database's now (UTC). */
async function dailyCronDue(minutesAgo: number): Promise<string> {
  const { rows } = await app.db.pool.query<{ m: number; h: number }>(
    `SELECT extract(minute FROM t)::int AS m, extract(hour FROM t)::int AS h
       FROM (SELECT (now() - make_interval(mins => $1)) AT TIME ZONE 'UTC' AS t) x`,
    [minutesAgo]
  );
  return `${rows[0]!.m} ${rows[0]!.h} * * *`;
}

/** Point a schedule pg-boss holds at `cron`, recorded `daysAgo` days ago: its runs since then were all missed. */
async function reschedule(queue: string, cron: string, daysAgo: number): Promise<void> {
  const res = await app.db.pool.query(
    `UPDATE pgboss.schedule SET cron = $2, timezone = 'UTC', created_on = now() - make_interval(days => $3)
      WHERE name = $1`,
    [queue, cron, daysAgo]
  );
  expect(res.rowCount).toBe(1);
}

async function jobsIn(queue: string, state?: string): Promise<number> {
  const { rows } = await app.db.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1${state ? ' AND state = $2' : ''}`,
    state ? [queue, state] : [queue]
  );
  return rows[0]!.n;
}

async function stateOf(id: string): Promise<string | undefined> {
  const { rows } = await app.db.pool.query<{ state: string }>('SELECT state FROM pgboss.job WHERE id = $1', [
    id
  ]);
  return rows[0]?.state;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = req.url ?? '';
      received.push({ url, id: String(req.headers['webhook-id'] ?? '') });
      if (url.startsWith('/fail')) {
        res.statusCode = 500;
        res.end('no');
        return;
      }
      if (url.startsWith('/slow')) {
        const timer = setTimeout(() => res.end('ok'), SLOW_MS);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  container = await startPostgres();
  const url = await createDatabase(container, 'run_due');
  // One `all` boot installs pg-boss, its queues and schedules, as a worker or the release step would.
  const installer = await createTestApp(url);
  await installer.stop();

  app = await createTestApp(
    url,
    { SERVICE_ROLE: 'api', AUTO_MIGRATE: 'false', WEBHOOKS_ALLOW_PRIVATE_NETWORKS: 'true' },
    { webhookDials: { listenerTtlMs: 0, timeoutMs: 10_000 } }
  );
  const setup = await app.app.request(
    '/api/v1/setup',
    json({ setupToken: SETUP_TOKEN, instanceName: 'Run due', owner: OWNER })
  );
  expect(setup.status).toBe(201);
  workspaceId = (await readJson(setup)).workspaceId;
  ownerCookie = extractCookie(
    await app.app.request('/api/v1/auth/sign-in/email', json({ email: OWNER.email, password: PASSWORD }))
  );
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await container?.stop();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

describe('jobs.runDue on an api-role instance (PRDCT-6525)', () => {
  it('refuses a budget that is not a positive, finite number, before any work', async () => {
    for (const budgetMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(app.jobs.runDue({ budgetMs })).rejects.toThrow(TypeError);
    }
  });

  it('a cron missed while nothing ran fires exactly once on the next call, and a call right after fires nothing', async () => {
    // Due five minutes ago, recorded three days ago: three runs missed.
    await reschedule(APIKEY_EXPIRY_QUEUE, await dailyCronDue(5), 3);
    expect(await jobsIn(APIKEY_EXPIRY_QUEUE)).toBe(0);

    const first = await app.jobs.runDue({ budgetMs: 20_000 });
    const fired = first.crons.filter((c) => c.queue === APIKEY_EXPIRY_QUEUE);
    expect(fired).toHaveLength(1);
    expect(Date.parse(fired[0]!.dueAt)).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - Date.parse(fired[0]!.dueAt)).toBeLessThan(10 * 60_000);
    expect(first.queues[APIKEY_EXPIRY_QUEUE]).toEqual({ completed: 1, failed: 0 });
    expect(first.stoppedBy).toBe('drained');
    // A cron not due since it was installed (the chassis's nightly, recorded at the install a moment ago) does not fire.
    expect(first.crons.filter((c) => c.queue === IDEMPOTENCY_PURGE_QUEUE)).toEqual([]);
    expect(await jobsIn(APIKEY_EXPIRY_QUEUE)).toBe(1);
    expect(await jobsIn(APIKEY_EXPIRY_QUEUE, 'completed')).toBe(1);

    const second = await app.jobs.runDue({ budgetMs: 20_000 });
    expect(second.crons.filter((c) => c.queue === APIKEY_EXPIRY_QUEUE)).toEqual([]);
    expect(second.queues[APIKEY_EXPIRY_QUEUE]).toBeUndefined();
    expect(await jobsIn(APIKEY_EXPIRY_QUEUE)).toBe(1);
  });

  it('two calls at once fire a due cron once, even when both read the record before either claims it', async () => {
    await reschedule(IDEMPOTENCY_PURGE_QUEUE, await dailyCronDue(5), 2);
    const before = await jobsIn(IDEMPOTENCY_PURGE_QUEUE);
    // The suite holds the record table against writes (reads still pass):
    // both calls read "never ran", compute the same due time and queue up on
    // their claim. Released, the claim's condition is all that stands
    // between them and a second run.
    const blocker = await app.db.pool.connect();
    let reports: Awaited<ReturnType<typeof app.jobs.runDue>>[];
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE chassis_runtime.cron_runs IN EXCLUSIVE MODE');
      const calls = Promise.all([
        app.jobs.runDue({ budgetMs: 20_000 }),
        app.jobs.runDue({ budgetMs: 20_000 })
      ]);
      calls.catch(() => {});
      const deadline = Date.now() + 15_000;
      for (;;) {
        const { rows } = await app.db.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE relation = 'chassis_runtime.cron_runs'::regclass AND NOT granted`
        );
        if (rows[0]!.n >= 2) break;
        if (Date.now() > deadline) throw new Error('the two calls never both waited on their claim');
        await new Promise((r) => setTimeout(r, 50));
      }
      await blocker.query('COMMIT');
      reports = await calls;
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
    const fired = reports.flatMap((r) => r.crons.filter((c) => c.queue === IDEMPOTENCY_PURGE_QUEUE));
    expect(fired).toHaveLength(1);
    expect((await jobsIn(IDEMPOTENCY_PURGE_QUEUE)) - before).toBe(1);
  });

  it('a queued webhook event is fanned out and delivered by one call', async () => {
    await createEndpoint(`${base}/hook-run-due`, ['member.joined']);
    const eventId = await app.webhooks.emit(app.db.db, {
      workspaceId,
      type: 'member.joined',
      data: { userId: 'u-run-due', role: 'member' }
    });
    expect(eventId).toEqual(expect.any(String));
    expect(received.filter((r) => r.id === eventId)).toEqual([]);

    const report = await app.jobs.runDue({ budgetMs: 20_000 });
    expect(report.stoppedBy).toBe('drained');
    expect(report.queues[WEBHOOK_EVENTS_QUEUE]?.completed).toBeGreaterThanOrEqual(1);
    expect(report.queues[WEBHOOK_DELIVERIES_QUEUE]?.completed).toBeGreaterThanOrEqual(1);
    expect(received.filter((r) => r.id === eventId).map((r) => r.url)).toEqual(['/hook-run-due']);
  });

  it('a handler that throws fails its job back to pg-boss: counted as failed, waiting for its retry', async () => {
    await createEndpoint(`${base}/fail`, ['workspace.created']);
    const eventId = await app.webhooks.emit(app.db.db, {
      workspaceId,
      type: 'workspace.created',
      data: { ownerUserId: 'u-run-due' }
    });
    const report = await app.jobs.runDue({ budgetMs: 20_000 });
    expect(report.stoppedBy).toBe('drained');
    expect(report.queues[WEBHOOK_DELIVERIES_QUEUE]).toEqual({ completed: 0, failed: 1 });
    expect(received.filter((r) => r.id === eventId).map((r) => r.url)).toEqual(['/fail']);
    const { rows } = await app.db.pool.query<{ state: string }>(
      `SELECT state FROM pgboss.job WHERE name = $1 AND data->>'deliveryId' IS NOT NULL
        ORDER BY created_on DESC LIMIT 1`,
      [WEBHOOK_DELIVERIES_QUEUE]
    );
    expect(rows[0]).toEqual({ state: 'retry' });
  });

  it('a one-off timer due in the past runs; one due in the future does not', async () => {
    const past = await app.jobs.timers.schedule(
      WEBHOOK_EVENTS_QUEUE,
      {},
      { at: new Date(Date.now() - 60_000) }
    );
    const future = await app.jobs.timers.schedule(WEBHOOK_EVENTS_QUEUE, {}, { inSeconds: 3600 });
    expect(await stateOf(past)).toBe('created');

    const report = await app.jobs.runDue({ budgetMs: 20_000 });
    expect(report.stoppedBy).toBe('drained');
    expect(report.queues[WEBHOOK_EVENTS_QUEUE]).toEqual({ completed: 1, failed: 0 });
    expect(await stateOf(past)).toBe('completed');
    expect(await stateOf(future)).toBe('created');
    await app.jobs.timers.cancel(WEBHOOK_EVENTS_QUEUE, { id: future });
  });

  it("pg-boss's maintenance runs first: a run past its expiry is failed back to its retry, then run", async () => {
    const id = await app.jobs.timers.schedule(WEBHOOK_EVENTS_QUEUE, {}, { inSeconds: 0 });
    // A run some instance started an hour ago and never finished (a function that was cut off).
    await app.db.pool.query(
      `UPDATE pgboss.job SET state = 'active', started_on = now() - interval '1 hour', expire_in = interval '1 minute'
        WHERE id = $1`,
      [id]
    );
    const report = await app.jobs.runDue({ budgetMs: 20_000 });
    expect(report.stoppedBy).toBe('drained');
    expect(await stateOf(id)).toBe('completed');
  });

  it('an aborted signal starts nothing: the due timer stays queued', async () => {
    const due = await app.jobs.timers.schedule(WEBHOOK_EVENTS_QUEUE, {}, { inSeconds: 0 });
    const controller = new AbortController();
    controller.abort();
    const report = await app.jobs.runDue({ budgetMs: 20_000, signal: controller.signal });
    expect(report.stoppedBy).toBe('signal');
    expect(report.queues).toEqual({});
    expect(await stateOf(due)).toBe('created');
    expect((await app.jobs.runDue({ budgetMs: 20_000 })).stoppedBy).toBe('drained');
    expect(await stateOf(due)).toBe('completed');
  });

  it('the budget: handlers slower than it are let finish, the jobs not started stay queued for the next call', async () => {
    // Ten endpoints on the slow path, one delivery each: more than the
    // delivery queue's eight loops, each held longer than the budget.
    const ENDPOINTS = 10;
    for (let i = 0; i < ENDPOINTS; i++) await createEndpoint(`${base}/slow-${i}`, ['member.removed']);
    const queued = await app.webhooks.fanOut({
      id: randomUUID(),
      type: 'member.removed',
      occurredAt: new Date().toISOString(),
      workspaceId,
      subjects: {},
      data: { userId: 'u-budget' }
    });
    expect(queued).toBe(ENDPOINTS);
    expect(await jobsIn(WEBHOOK_DELIVERIES_QUEUE, 'created')).toBe(ENDPOINTS);

    const report = await app.jobs.runDue({ budgetMs: 1000 });
    expect(report.stoppedBy).toBe('budget');
    // What started finished: the slow answers came back before the call did.
    expect(report.tookMs).toBeGreaterThanOrEqual(SLOW_MS);
    const ran = report.queues[WEBHOOK_DELIVERIES_QUEUE]?.completed ?? 0;
    expect(ran).toBeGreaterThanOrEqual(1);
    expect(ran).toBeLessThan(ENDPOINTS);
    expect(received.filter((r) => r.url.startsWith('/slow'))).toHaveLength(ran);
    expect(await jobsIn(WEBHOOK_DELIVERIES_QUEUE, 'created')).toBe(ENDPOINTS - ran);

    const rest = await app.jobs.runDue({ budgetMs: 30_000 });
    expect(rest.stoppedBy).toBe('drained');
    expect(rest.queues[WEBHOOK_DELIVERIES_QUEUE]?.completed).toBe(ENDPOINTS - ran);
    expect(received.filter((r) => r.url.startsWith('/slow'))).toHaveLength(ENDPOINTS);
  }, 60_000);
});
