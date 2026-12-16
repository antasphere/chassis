import cronParser from 'cron-parser';
import type PgBoss from 'pg-boss';
import type pg from 'pg';
import type { Logger } from '../logger.js';
import type { QueueHandler } from './pgboss.js';

/**
 * Jobs without a poller (PRDCT-6525, docs/functions-profile-contract.md §4):
 * on a host where nothing is always on (function hosting), no pg-boss poller
 * and no cron clock runs, so a scheduled call (every minute) asks the job
 * runtime to do in one go what the pollers and the clock would have done
 * since the last call:
 *
 *  1. pg-boss's maintenance pass (expire the runs that timed out, archive,
 *     drop): nothing else runs it in the profile;
 *  2. the crons: each schedule whose last due time is later than its last
 *     recorded run is sent ONE job (a cron missed several times runs once),
 *     the record (`chassis_runtime.cron_runs`) advanced in the same
 *     transaction as the send, so two concurrent calls never send it twice;
 *  3. the drain: every queue's handler (the chassis's and the tool's, one-off
 *     timers included) is fetched and run at its declared concurrency, until
 *     every queue is empty, or the budget is spent, or the signal aborts. A
 *     handler that started is let finish.
 *
 * The runtime tables live outside the tool's migrations, in a schema of
 * their own (`chassis_runtime`), created by the release step and here when
 * absent.
 */

export const RUNTIME_SCHEMA = 'chassis_runtime';

/**
 * Advisory-lock key serializing the creation of the runtime tables across
 * instances (transaction-scoped, single-key form), beside the migration lock
 * (7432001), the last-owner locks (7432002/7432003), the pg-boss install lock
 * (7432004) and the timer key class (7432005, two-key form).
 */
export const RUNTIME_TABLES_LOCK_KEY = 7_432_006;

/** The direct uploads' completion record (files/direct-upload.ts): one recorded upload per token. */
export const DIRECT_UPLOAD_COMPLETIONS_TABLE = 'direct_upload_completions';
export const DIRECT_UPLOAD_COMPLETIONS_DDL = `CREATE TABLE IF NOT EXISTS ${RUNTIME_SCHEMA}.${DIRECT_UPLOAD_COMPLETIONS_TABLE} (staging_key text PRIMARY KEY, expires_at timestamptz NOT NULL)`;

export interface RunDueOptions {
  /** How long the call may keep starting work, in milliseconds from the call. */
  budgetMs: number;
  /** Aborting it stops the drain from starting more work; what started finishes. */
  signal?: AbortSignal;
}

export interface RunDueReport {
  /** Why the drain ended: every queue empty, the budget spent, or the signal aborted. */
  stoppedBy: 'drained' | 'budget' | 'signal';
  /** The cron runs this call sent (catch-up included), each with the due time it stands for. */
  crons: Array<{ queue: string; dueAt: string }>;
  /** What this call ran, per queue (a queue it ran nothing on is absent). */
  queues: Record<string, { completed: number; failed: number }>;
  tookMs: number;
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/**
 * Create the runtime tables when absent: the schema, the cron record and
 * the direct uploads' completion record.
 * Idempotent; serialized across instances by a transaction lock so two
 * first calls never race on the catalog.
 *
 * Read first: once the release made them, an app role with no right to
 * create (DML only) must pass here, and Postgres checks the CREATE privilege
 * before it honours `IF NOT EXISTS`.
 */
export async function ensureRuntimeTables(pool: pg.Pool): Promise<void> {
  const present = await pool.query<{ present: boolean }>(
    `SELECT to_regclass('${RUNTIME_SCHEMA}.cron_runs') IS NOT NULL
        AND to_regclass('${RUNTIME_SCHEMA}.${DIRECT_UPLOAD_COMPLETIONS_TABLE}') IS NOT NULL AS present`
  );
  if (present.rows[0]?.present) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [RUNTIME_TABLES_LOCK_KEY]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${RUNTIME_SCHEMA}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${RUNTIME_SCHEMA}.cron_runs (queue text PRIMARY KEY, last_due_at timestamptz NOT NULL)`
    );
    // The direct uploads' completion record, whether the switch is on or not:
    // an empty table costs nothing, and the switch turned on later then finds
    // it on an app role that may not create (verifier round 2).
    await client.query(DIRECT_UPLOAD_COMPLETIONS_DDL);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** A row of pg-boss 10's `schedule` table (`SELECT *`, what `getSchedules` answers). */
interface ScheduleRow {
  name: string;
  cron: string;
  timezone: string | null;
  data: object | null;
  options: (PgBoss.SendOptions & { tz?: string }) | null;
  created_on: Date;
}

/**
 * The most recent due time of `cron` at or before `now`, in `tz`. cron-parser's
 * `prev()` is strictly before its current date, so it starts a millisecond
 * after `now`: a cron due exactly now is due.
 */
export function lastDueAt(cron: string, tz: string, now: Date): Date {
  return cronParser
    .parseExpression(cron, { currentDate: new Date(now.getTime() + 1), tz })
    .prev()
    .toDate();
}

export interface RunDueDeps {
  boss: PgBoss;
  /** The app pool: the cron record and its claim transaction. */
  pool: pg.Pool;
  handlers: readonly QueueHandler[];
  logger: Logger;
  /** The runtime tables, created once per instance (memoised by the caller). */
  ensureTables: () => Promise<void>;
}

export async function runDue(deps: RunDueDeps, options: RunDueOptions): Promise<RunDueReport> {
  const budgetMs = (options as RunDueOptions | undefined)?.budgetMs;
  if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new TypeError('jobs.runDue: budgetMs must be a positive, finite number of milliseconds');
  }
  const started = Date.now();
  const deadline = started + budgetMs;
  const { boss, logger } = deps;

  // 1. pg-boss's maintenance: expire, archive, drop (each under pg-boss's own transaction lock).
  await boss.maintain();

  // 2. The crons.
  await deps.ensureTables();
  const crons = await sendDueCrons(deps);

  // 3. The drain.
  const counts = new Map<string, { completed: number; failed: number }>();
  const stoppedBy = await drain(deps, deadline, options.signal, counts);

  const queues: RunDueReport['queues'] = {};
  for (const [queue, count] of counts) {
    if (count.completed > 0 || count.failed > 0) queues[queue] = count;
  }
  const report: RunDueReport = { stoppedBy, crons, queues, tookMs: Date.now() - started };
  logger.debug({ runDue: report }, 'jobs: due work ran');
  return report;
}

async function sendDueCrons(deps: RunDueDeps): Promise<RunDueReport['crons']> {
  const { boss, pool, logger } = deps;
  const { rows: clock } = await (pool as unknown as Queryable).query('SELECT now() AS now');
  const now = (clock[0] as { now: Date }).now;
  const schedules = (await boss.getSchedules()) as unknown as ScheduleRow[];
  const { rows: runRows } = await (pool as unknown as Queryable).query(
    `SELECT queue, last_due_at FROM ${RUNTIME_SCHEMA}.cron_runs`
  );
  const lastRun = new Map(
    (runRows as Array<{ queue: string; last_due_at: Date }>).map((r) => [r.queue, r.last_due_at])
  );

  const sent: RunDueReport['crons'] = [];
  for (const schedule of schedules) {
    let due: Date;
    try {
      due = lastDueAt(schedule.cron, schedule.timezone ?? 'UTC', now);
    } catch (err) {
      logger.error(
        { err, queue: schedule.name, cron: schedule.cron },
        'jobs: a schedule pg-boss holds does not parse'
      );
      continue;
    }
    const previous = lastRun.get(schedule.name) ?? schedule.created_on;
    if (due.getTime() <= previous.getTime()) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query(
        `INSERT INTO ${RUNTIME_SCHEMA}.cron_runs (queue, last_due_at) VALUES ($1, $2)
         ON CONFLICT (queue) DO UPDATE SET last_due_at = EXCLUDED.last_due_at
         WHERE cron_runs.last_due_at < EXCLUDED.last_due_at
         RETURNING queue`,
        [schedule.name, due]
      );
      if (claimed.rows.length === 1) {
        // What pg-boss's own clock sends: the schedule's data and options
        // (its timezone is the schedule's, not a send option).
        const { tz: _tz, ...sendOptions } = schedule.options ?? {};
        const id = await boss.send(schedule.name, (schedule.data ?? null) as object, {
          ...sendOptions,
          db: { executeSql: (text, values) => client.query(text, values) }
        });
        if (id === null) {
          logger.warn({ queue: schedule.name }, 'jobs: a cron run was not sent (pg-boss answered no job)');
        } else {
          sent.push({ queue: schedule.name, dueAt: due.toISOString() });
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return sent;
}

/**
 * Run every handler's loops in rounds: in a round, each handler runs
 * `concurrency` loops at once, all queues in parallel, each loop fetching and
 * running until an empty fetch. A handler can queue work on another queue
 * (the webhook fan-out queues deliveries), so a round that ran anything is
 * followed by another; a round that found every queue empty ends the drain.
 */
async function drain(
  deps: RunDueDeps,
  deadline: number,
  signal: AbortSignal | undefined,
  counts: Map<string, { completed: number; failed: number }>
): Promise<RunDueReport['stoppedBy']> {
  const { boss, logger } = deps;
  const halted = (): 'budget' | 'signal' | null =>
    signal?.aborted ? 'signal' : Date.now() >= deadline ? 'budget' : null;
  const countOf = (queue: string) => {
    let count = counts.get(queue);
    if (!count) {
      count = { completed: 0, failed: 0 };
      counts.set(queue, count);
    }
    return count;
  };

  /** One loop on one queue: answers whether it ran anything and whether a halt ended it. */
  const loop = async (handler: QueueHandler): Promise<{ ran: boolean; halted: boolean }> => {
    let ran = false;
    for (;;) {
      if (halted()) return { ran, halted: true };
      const jobs = (await boss.fetch(handler.queue, {
        batchSize: handler.batchSize ?? 1,
        includeMetadata: handler.includeMetadata ?? false
      })) as PgBoss.JobWithMetadata<unknown>[];
      if (jobs.length === 0) return { ran, halted: false };
      ran = true;
      const ids = jobs.map((job) => job.id);
      try {
        await handler.run(jobs);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(
          { err, queue: handler.queue, count: ids.length },
          'jobs: a handler failed; pg-boss retries'
        );
        await (boss.fail as (name: string, ids: string[], data: object) => Promise<unknown>)(
          handler.queue,
          ids,
          { message }
        );
        countOf(handler.queue).failed += ids.length;
        continue;
      }
      await boss.complete(handler.queue, ids);
      countOf(handler.queue).completed += ids.length;
    }
  };

  for (;;) {
    const loops = deps.handlers.flatMap((handler) =>
      Array.from({ length: handler.concurrency }, () => loop(handler))
    );
    // Every loop settles before the round is judged: a loop that failed
    // never leaves the others' handlers running behind the answer.
    const settled = await Promise.allSettled(loops);
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failed) throw failed.reason;
    const results = settled.map(
      (s) => (s as PromiseFulfilledResult<{ ran: boolean; halted: boolean }>).value
    );
    if (results.some((r) => r.halted)) return halted() ?? 'budget';
    if (!results.some((r) => r.ran)) return 'drained';
  }
}
