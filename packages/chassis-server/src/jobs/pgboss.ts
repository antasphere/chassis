import PgBoss from 'pg-boss';
import pg from 'pg';
import { Counter } from 'prom-client';
import { sql } from 'drizzle-orm';
import type { Db } from '@antasphere/chassis-db';
import type { UsageDownstream, UsageEvent, UsageSink } from '@antasphere/chassis-contract';
import type { Env } from '../env.js';
import type { Logger } from '../logger.js';
import type { Auth } from '../identity/better-auth.js';
import type { AuditService } from '../audit/service.js';
import { parseSuperadminEmails } from '../accounts/superadmin.js';
import { ensureRuntimeTables, runDue, type RunDueOptions, type RunDueReport } from './run-due.js';
import { PGBOSS_SCHEMA, PgBossTimers, type TimerJob, type Timers } from './timers.js';

/**
 * pg-boss job runtime. Queue creation and worker registration follow
 * SERVICE_ROLE:
 *  - api:    start({ supervise:false, schedule:false, migrate:false }) — can
 *            send jobs, runs no maintenance, needs no DDL rights.
 *  - worker: full start, registers handlers.
 *  - all:    both in one process (single-container default).
 * pg-boss serializes its own SCHEMA install internally, but NOT createQueue —
 * so the whole install section runs under the app's advisory lock (below).
 * First boot must run with role all|worker once.
 */
export const USAGE_QUEUE = 'usage-events';
export const AUDIT_PURGE_QUEUE = 'audit-purge';
/**
 * Where a usage batch goes when the retry budget of `USAGE_QUEUE` runs out
 * (pg-boss's dead letter, PRDCT-2635): a worker logs it at error level,
 * counts it, and re-sends every event to `USAGE_QUEUE` after
 * `heldDelaySeconds` — forever. Failed usage is held, never lost.
 */
export const USAGE_HELD_QUEUE = 'usage-events-held';
/**
 * The singleton key a window hold (PRDCT-2644) carries on the held queue:
 * pg-boss's dead-letter copy carries none, so the held worker tells a
 * retry-budget hold from a window hold by it. The held queue's policy is
 * `standard` and the send names no `singletonSeconds`, so the key enforces
 * nothing; it is a label.
 */
const WINDOW_HOLD_PREFIX = 'occurred_at_window:';
const windowHoldKey = (id: string): string => WINDOW_HOLD_PREFIX + id;
const isWindowHoldKey = (key: string | null | undefined): boolean =>
  typeof key === 'string' && key.startsWith(WINDOW_HOLD_PREFIX);
export const APIKEY_EXPIRY_QUEUE = 'apikey-expiry-sweep';
export const IDEMPOTENCY_PURGE_QUEUE = 'idempotency-purge';
export const ORPHAN_USER_PURGE_QUEUE = 'orphan-user-purge';

/**
 * A TOOL's own job: its queue, its optional nightly schedule, its handler.
 * The chassis creates the queue (and sets or clears the schedule) INSIDE the
 * install advisory lock, between its own queues, in declaration order, and
 * registers the handler as a poller after the lock is released — exactly
 * where a chassis job of the same kind sits.
 *
 * `schedule.enabled === false` UNSCHEDULES: the queue still exists, so the
 * schedule can be flipped later (the audit-purge pattern). A job with no
 * `schedule` is a queue and a poller only: the queue a ONE-OFF TIMER rides
 * (`Timers.schedule`, `./timers.ts`), whose handler receives the payload the
 * timer was scheduled with and the job's id and key. A run the cron fires
 * carries no payload: `data` is null there. The handler resolves whatever
 * domain service it needs LAZILY, at run time: the jobs are created before
 * the services that need the storage driver.
 *
 * `handler` is a method signature on purpose: a `JobDeclaration<MyPayload>`
 * then sits in the slot's `JobDeclaration[]` without a cast, and a handler
 * that takes no arguments (every cron before the timers) still fits.
 */
export interface JobDeclaration<TData extends object = object> {
  queue: string;
  schedule?: { cron: string; enabled?: boolean };
  /**
   * The queue's own settings (PRDCT-3482), applied at install on every
   * worker boot: the retry budget of the jobs sent to it and its dead
   * letter, the queue a job goes to when the budget runs out. The dead
   * letter is named ON THE QUEUE, never on a send (pg-boss stamps it on
   * each job row at insert, and an api-role replica sends with no DDL), so
   * it must be declared BEFORE the queue that names it.
   */
  options?: QueueOptions;
  /**
   * How many pollers this replica runs on the queue (default 1). pg-boss's
   * worker is a serial loop, one job at a time; a queue whose handler waits
   * on the outside (a webhook delivery, up to its timeout) declares more, so
   * one silent receiver never holds every other job of the instance behind
   * it (verifier round 1, MJ1). Each poller fetches with SKIP LOCKED, so the
   * pollers never share a job.
   */
  concurrency?: number;
  /**
   * How often each poller asks for work, in seconds (pg-boss's default is
   * two). pg-boss's worker sleeps this long after EVERY loop, jobs found or
   * not, so a queue that must drain a burst declares a short one (verifier
   * round 2, MJ-R2-1).
   */
  pollingIntervalSeconds?: number;
  handler(data: TData | null, job: TimerJob): Promise<void>;
}

/** A queue's settings, as a declaration names them. */
export interface QueueOptions {
  retryLimit?: number;
  retryDelaySeconds?: number;
  retryBackoff?: boolean;
  /** The queue a job moves to when its retries run out; declared earlier in the list. */
  deadLetter?: string;
  expireInSeconds?: number;
}

function pgBossQueueOptions(name: string, options: QueueOptions): PgBoss.Queue {
  return {
    name,
    ...(options.retryLimit !== undefined ? { retryLimit: options.retryLimit } : {}),
    ...(options.retryDelaySeconds !== undefined ? { retryDelay: options.retryDelaySeconds } : {}),
    ...(options.retryBackoff !== undefined ? { retryBackoff: options.retryBackoff } : {}),
    ...(options.deadLetter !== undefined ? { deadLetter: options.deadLetter } : {}),
    ...(options.expireInSeconds !== undefined ? { expireInSeconds: options.expireInSeconds } : {})
  };
}

/**
 * Advisory-lock key serializing pg-boss's install DDL across replicas.
 *
 * pg-boss wraps its schema migration in its own advisory lock, but
 * `createQueue()` calls `pgboss.create_queue()` (queue-row insert + per-queue
 * partition CREATE TABLE/attach) with NO lock: two or more all|worker
 * replicas booting a fresh database reliably deadlock there (Postgres
 * DeadLockReport; scale drill, I2). Same session-scoped pattern as the
 * migration lock (packages/chassis-db/src/migrate.ts). The key is distinct from the
 * migration lock (7432001) and the last-owner locks (7432002 trigger xact /
 * 7432003 session) — see internal/scale-drill-findings.md.
 */
const PGBOSS_INSTALL_LOCK_KEY = 7_432_004;

/**
 * Run pg-boss's one-time install section (schema + queues + schedules) under
 * a session-scoped pg_advisory_lock on a dedicated client — never the pool
 * (a session lock parked on a pooled connection would poison the pool). Held
 * across boot setup ONLY; steady-state send/work never touches it.
 */
async function withInstallLock(
  connectionString: string,
  logger: Logger,
  fn: () => Promise<void>
): Promise<void> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [PGBOSS_INSTALL_LOCK_KEY]);
    logger.info({ scope: 'pgboss' }, 'advisory lock acquired, installing pg-boss schema and queues');
    await fn();
    logger.info({ scope: 'pgboss' }, 'pg-boss install up to date');
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [PGBOSS_INSTALL_LOCK_KEY]);
    } finally {
      await client.end();
    }
  }
}

/**
 * Close what pg-boss opened, whether or not its start finished (PRDCT-6532).
 * pg-boss 10's `stop()` does nothing on an instance whose `start()` threw
 * (it still counts as stopped), while `start()` opened its pool before the
 * throw ('pg-boss is not installed' on an api-role boot is one): the pool is
 * then closed directly.
 */
async function closeBoss(boss: PgBoss, logger: Logger): Promise<void> {
  await boss
    .stop({ graceful: false, wait: true })
    .catch((err: unknown) => logger.warn({ err }, 'pg-boss did not stop cleanly after a failed start'));
  const bossDb = (boss as unknown as { getDb(): { opened?: boolean; close(): Promise<void> } }).getDb();
  if (bossDb.opened) {
    await bossDb
      .close()
      .catch((err: unknown) => logger.warn({ err }, 'pg-boss pool did not close after a failed start'));
  }
}

/** How the job runtime reaches the database beside its pool. */
export interface CreateJobsRuntime {
  /**
   * The address of the install's session advisory lock (`DATABASE_DIRECT_URL`
   * when set, PRDCT-6525). pg-boss itself keeps `DATABASE_URL`. Default:
   * `DATABASE_URL`.
   */
  lockUrl?: string;
  /**
   * `release`: the release step (`platform.release`, PRDCT-6525). pg-boss
   * starts with its migration and nothing else (no supervision, no cron
   * clock), the install section runs under its lock exactly as a worker
   * boot runs it, and no poller is registered, whatever `SERVICE_ROLE` says.
   * Default `runtime`: the role decides, as in 2.1.
   */
  mode?: 'runtime' | 'release';
}

/**
 * One queue's handler, as the worker's pollers and `runDue` both run it:
 * what to fetch (`batchSize`, `includeMetadata`), how many loops run at once
 * (`concurrency`: pollers on a worker, parallel fetch loops in `runDue`), and
 * the work done on a fetched batch. A throw fails the whole batch back to
 * pg-boss's retry.
 */
export interface QueueHandler<TData = unknown> {
  queue: string;
  batchSize?: number;
  includeMetadata?: boolean;
  concurrency: number;
  pollingIntervalSeconds?: number;
  run(jobs: PgBoss.JobWithMetadata<TData>[]): Promise<void>;
}

/** The options a handler's pollers were always registered with: only what it declares. */
function workOptionsOf(handler: QueueHandler): PgBoss.WorkOptions {
  return {
    ...(handler.batchSize !== undefined ? { batchSize: handler.batchSize } : {}),
    ...(handler.includeMetadata !== undefined ? { includeMetadata: handler.includeMetadata } : {}),
    ...(handler.pollingIntervalSeconds !== undefined
      ? { pollingIntervalSeconds: handler.pollingIntervalSeconds }
      : {})
  };
}

export interface Jobs {
  boss: PgBoss;
  /** One-off timers on the tool's declared queues (`./timers.ts`). */
  timers: Timers;
  stop: () => Promise<void>;
  /** The counters boot registers on the app's /metrics registry. */
  promMetrics: Counter<string>[];
  /** Every queue the runtime declares, chassis and tool, in install order. */
  queues: readonly string[];
  /**
   * Run what is due without a poller (PRDCT-6525): pg-boss's maintenance,
   * each cron due since its last run (once, however many runs it missed),
   * then every queue until empty, `budgetMs` spent or `signal` aborted
   * (`./run-due.ts`). Works in every role; meant for `api`, where no poller
   * runs. Throws a TypeError before any work on a budget that is not a
   * positive, finite number.
   */
  runDue: (options: RunDueOptions) => Promise<RunDueReport>;
}

export async function createJobs(
  env: Pick<
    Env,
    | 'DATABASE_URL'
    | 'JOBS_POOL_MAX'
    | 'SERVICE_ROLE'
    | 'AUDIT_RETENTION_DAYS'
    | 'ORPHAN_USER_RETENTION_HOURS'
    | 'SUPERADMIN_EMAILS'
  >,
  db: Db,
  /** The pool behind `db`: a keyed timer's replace runs on a client of its own (`./timers.ts`). */
  pool: pg.Pool,
  logger: Logger,
  downstreamUsage: UsageDownstream,
  /** Orphan purge deletes through Better Auth's own internalAdapter (FK-safe cascade). */
  auth: Auth,
  /** System-actor audit rows for the orphan purge. */
  audit: AuditService,
  /** The tool's own jobs, installed and polled between the chassis ones. */
  toolJobs: readonly JobDeclaration[] = [],
  /** The usage queue's retry budget and the hold before a re-drive (a test shrinks both). */
  usageRetry: UsageRetry = DEFAULT_USAGE_RETRY,
  runtime: CreateJobsRuntime = {}
): Promise<Jobs> {
  const lockUrl = runtime.lockUrl ?? env.DATABASE_URL;
  const release = runtime.mode === 'release';
  const isWorker = !release && (env.SERVICE_ROLE === 'all' || env.SERVICE_ROLE === 'worker');
  // registers: [] — boot attaches it to the app registry.
  const held = new Counter({
    name: 'usage_events_held_total',
    help: 'Usage events held for a re-drive, by reason: retry_budget (the retry budget ran out), occurred_at_window (the hub would refuse the date)',
    labelNames: ['reason'] as const,
    registers: []
  });

  const boss = new PgBoss({
    connectionString: env.DATABASE_URL,
    schema: PGBOSS_SCHEMA,
    // pg-boss's own pool (`JOBS_POOL_MAX`, PRDCT-6525); ten is pg's default,
    // the size every 2.1 instance ran with.
    max: env.JOBS_POOL_MAX,
    // Completed jobs archive after an hour and the archive is dropped after a
    // week — the pgboss tables stay bounded on a busy instance.
    archiveCompletedAfterSeconds: 3600,
    deleteAfterDays: 7,
    ...(isWorker
      ? {}
      : release
        ? { supervise: false, schedule: false, migrate: true }
        : { supervise: false, schedule: false, migrate: false })
  });
  boss.on('error', (err) => logger.error({ err }, 'pg-boss error'));

  const retentionDays = env.AUDIT_RETENTION_DAYS;
  const orphanRetentionHours = env.ORPHAN_USER_RETENTION_HOURS;

  // Every queue's handler, built ONCE whatever the role (PRDCT-6525): a
  // worker registers each as pg-boss pollers, `runDue` fetches and runs them
  // without a poller. The order is the registration order, unchanged.
  const handlers: QueueHandler[] = [
    // Usage events flow through the durable queue (at-least-once); the
    // downstream sink (no-op locally, the rail in cloud) dedupes by ULID.
    // A downstream that takes batches (the hub poster) gets the drained
    // batch whole; a throw fails every job of it back to the queue's retry.
    //
    // A batch downstream may answer an outcome naming events it HELD rather
    // than posted (PRDCT-2644: an `occurredAt` outside the hub's window).
    // Each is sent to the held queue, which re-drives it here after
    // `heldDelaySeconds`, forever, as it does a retry-budget hold: a
    // future-dated event is posted once its time has come, a stale one stays
    // held until an operator acts. No event the hub would refuse on its date
    // is ever posted, and none is dropped.
    {
      queue: USAGE_QUEUE,
      batchSize: 50,
      concurrency: 1,
      run: async (jobs) => {
        if (downstreamUsage.emitBatch) {
          const outcome = await downstreamUsage.emitBatch(jobs.map((job) => job.data));
          if (outcome && outcome.held.length > 0) {
            const heldIds = new Set(outcome.held.map((h) => h.id));
            const heldJobs = jobs.filter((job) => heldIds.has(job.data.id));
            for (const job of heldJobs) {
              await boss.send(USAGE_HELD_QUEUE, job.data, { singletonKey: windowHoldKey(job.data.id) });
            }
            logger.warn(
              {
                ids: heldJobs.map((job) => job.data.id),
                reason: 'occurred_at_window',
                retryAfterSeconds: usageRetry.heldDelaySeconds
              },
              'usage: events outside the hub’s occurredAt window — held, never posted, re-driven after the hold; check this instance’s clock (usage_events_held_total{reason="occurred_at_window"})'
            );
            // Counted once the sends are in, for the reason the held worker
            // below gives: a send that throws fails this batch back to its
            // retry, which would count the held events again.
            held.inc({ reason: 'occurred_at_window' }, heldJobs.length);
          }
        } else {
          for (const job of jobs) {
            await downstreamUsage.emit(job.data);
          }
        }
        logger.debug({ count: jobs.length }, 'usage events flushed');
      }
    } satisfies QueueHandler<UsageEvent>,
    // The budget's end is a HOLD, never a drop (PRDCT-2635): pg-boss moves a
    // batch that exhausted its retries here; each event is logged where an
    // operator sees it, counted on /metrics, and re-sent to the usage queue
    // after the hold — round after round, until the hub accepts it. An
    // outage of a day, an older hub, a wrong secret: the usage waits.
    //
    // Two kinds of job land here, told apart by the singleton key: pg-boss's
    // dead-letter copy of a batch that ran out of retries carries none, the
    // usage worker's window hold (PRDCT-2644) carries `windowHoldKey`. A
    // window hold was logged and counted where it was held, so it is only
    // re-driven here: logging or counting it again would name it a
    // retry-budget hold, which it is not.
    {
      queue: USAGE_HELD_QUEUE,
      batchSize: 50,
      includeMetadata: true,
      concurrency: 1,
      run: async (jobs) => {
        const budget = jobs.filter((job) => !isWindowHoldKey(job.singletonKey));
        if (budget.length > 0) {
          logger.error(
            {
              count: budget.length,
              ids: budget.map((job) => job.data.id),
              retryAfterSeconds: usageRetry.heldDelaySeconds
            },
            'usage: events exhausted the retry budget — held, re-driven after the hold; check the hub, HUB_CLIENT_ID/HUB_CLIENT_SECRET and the instance’s registry entry (usage_events_held_total)'
          );
        }
        for (const job of jobs) {
          await boss.send(USAGE_QUEUE, job.data, {
            ...usageSendOptions(job.data, usageRetry),
            startAfter: usageRetry.heldDelaySeconds
          });
        }
        // Counted once the re-sends are in: a re-send that throws midway
        // fails the held batch back to its own retries, which re-send the
        // whole batch (the hub answers duplicate for what already went) and
        // would count it again if the count came first.
        if (budget.length > 0) held.inc({ reason: 'retry_budget' }, budget.length);
      }
    } satisfies QueueHandler<UsageEvent>,
    // Audit retention: a nightly purge keeps audit_log from growing without
    // bound (machine reads land a row each — see audit/service.ts).
    {
      queue: AUDIT_PURGE_QUEUE,
      concurrency: 1,
      run: async () => {
        if (retentionDays <= 0) return;
        // Delete in bounded batches: one huge DELETE would seq-scan and blow the
        // pool's statement_timeout on a large table (retention then silently
        // never runs). Each batch touches at most BATCH rows (fast, index-backed
        // by audit_log_created_idx) and loops until the tail is drained.
        const BATCH = 5000;
        let total = 0;
        for (let i = 0; i < 10_000; i++) {
          const res = await db.execute(sql`
          DELETE FROM audit_log
          WHERE id IN (
            SELECT id FROM audit_log
            WHERE created_at < now() - make_interval(days => ${retentionDays})
            ORDER BY created_at
            LIMIT ${BATCH}
          )
        `);
          const deleted = res.rowCount ?? 0;
          total += deleted;
          if (deleted < BATCH) break;
        }
        logger.info({ retentionDays, deleted: total }, 'audit retention purge ran');
      }
    },
    // API-key expiry: resolution already rejects expired keys fail-closed —
    // this nightly sweep only normalizes them to the visible terminal state
    // (revoked_at = expires_at). api_keys is a tiny bounded table, so one
    // unbatched UPDATE is fine (the audit-purge batching lesson applies to
    // unbounded tables only).
    {
      queue: APIKEY_EXPIRY_QUEUE,
      concurrency: 1,
      run: async () => {
        const res = await db.execute(sql`
        UPDATE api_keys
        SET revoked_at = expires_at
        WHERE expires_at < now() AND revoked_at IS NULL
      `);
        logger.info({ retired: res.rowCount ?? 0 }, 'api key expiry sweep ran');
      }
    },
    // Idempotency replay rows carry a 24h TTL (a protocol constant, the
    // Stripe convention — not an env knob), so the table can never accumulate
    // beyond a day's create traffic: one unbatched, index-backed DELETE is
    // fine (the audit-purge batching lesson applies to unbounded tables only).
    {
      queue: IDEMPOTENCY_PURGE_QUEUE,
      concurrency: 1,
      run: async () => {
        const res = await db.execute(sql`
        DELETE FROM idempotency_keys WHERE expires_at < now()
      `);
        logger.info({ deleted: res.rowCount ?? 0 }, 'idempotency purge ran');
      }
    },
    // The tool's pollers, registered where they always were: after the
    // chassis purges, before the orphan GC. One job per fetch (pg-boss's
    // default batch), its payload and its key handed to the handler: a timer
    // (`./timers.ts`) rides the same poller as a cron.
    ...toolJobs.map((job): QueueHandler => ({
      queue: job.queue,
      includeMetadata: true,
      concurrency: Math.max(1, Math.floor(job.concurrency ?? 1)),
      ...(job.pollingIntervalSeconds !== undefined
        ? { pollingIntervalSeconds: job.pollingIntervalSeconds }
        : {}),
      run: async (jobs) => {
        for (const fetched of jobs) {
          await job.handler((fetched.data as object | null | undefined) ?? null, {
            id: fetched.id,
            queue: job.queue,
            key: fetched.singletonKey ?? null
          });
        }
      }
    })),
    // Orphaned-user GC: setup-race losers, fail-closed SSO login strands
    // (cloud), and any other path leave Better Auth `user` rows with NO
    // workspace_members row — they can sign in but 401 everywhere, and they
    // accumulate forever. Cloud makes some of them CREDENTIAL-BEARING: a
    // fail-closed hub login strands a user + `antasphere` account row
    // HOLDING a live encrypted offline grant (Better Auth writes tokens
    // before the after-hook revokes the session), minted at an
    // unauthenticated-reachable rate during a hub outage — so a hub link
    // must NEVER protect a row from collection (that would accumulate
    // dormant refresh families without bound).
    //
    // What distinguishes the LEGIT zero-membership user (the cloud operator
    // pre-break-glass, a hub user whose last org was removed — both real
    // dashboard users of the /me zero state) from the strand is the LIVE
    // SESSION: the strand's was revoked by the fail-closed login; the legit
    // user holds one. So the sweep collects zero-membership users with NO
    // unexpired session, REGARDLESS of any provider link, plus two explicit
    // exclusions: a live pending invitation (mid-onboarding) and the
    // SUPERADMIN_EMAILS allowlist (the break-glass operator must survive
    // even after their session lapses — ADR 010's "arm the allowlist"
    // guidance, now enforced instead of advised).
    //
    // SAFETY INVARIANTS:
    //  - a user with ANY membership row — even a deactivated one — is a
    //    real member and is NEVER touched;
    //  - ── HARD CONSTRAINT (user-scoped federation) ──────────────────────
    //    the purge must NEVER delete an `antasphere` account row while
    //    leaving an `origin='hub'` membership row behind: that would make
    //    the reconciler's `no_link` branch — today unreachable for
    //    hub-origin principals, and the one unconditional fail-open —
    //    REACHABLE, i.e. a fail-open authorization hole. Held by
    //    construction: the only deletion here is the WHOLE user through
    //    Better Auth's internalAdapter.deleteUser (the exact path both GDPR
    //    delete surfaces use), whose FK cascade removes account rows AND
    //    membership rows together, and only ever for users the immediately
    //    preceding re-check proved to have ZERO membership rows. Never
    //    replace this with a partial cleanup (account rows, tokens) — whole
    //    user or nothing.
    {
      queue: ORPHAN_USER_PURGE_QUEUE,
      concurrency: 1,
      run: async () => {
        if (orphanRetentionHours <= 0) return; // 0 = disabled (schedule is off too)
        const authCtx = await auth.$context;
        // As ONE json parameter (never a JS array param — driver array
        // serialization is not worth trusting in a deletion query).
        const superadmins = JSON.stringify([...parseSuperadminEmails(env.SUPERADMIN_EMAILS)]);
        const BATCH = 50;
        let total = 0;
        const sample: string[] = [];
        for (let i = 0; i < 200; i++) {
          // Candidates: zero memberships, past the grace period, NO live
          // (unexpired) session, no LIVE pending invitation for their email —
          // an orphan someone just re-invited is mid-onboarding, not garbage
          // (the invitation row exists before its accept URL does, so this
          // closes the scan-then-accept race for the invited case) — and not
          // a superadmin-allowlisted address. The exclusions live in the
          // query (not a JS skip): a skipped candidate would otherwise fill
          // the batch forever and starve the real orphans behind it.
          const res = await db.execute(sql`
          SELECT u.id, u.email FROM "user" u
          WHERE NOT EXISTS (
              SELECT 1 FROM workspace_members wm WHERE wm.user_id = u.id
            )
            AND u.created_at < now() - make_interval(hours => ${orphanRetentionHours})
            AND NOT EXISTS (
              SELECT 1 FROM session s WHERE s.user_id = u.id AND s.expires_at > now()
            )
            AND NOT EXISTS (
              SELECT 1 FROM invitations inv
              WHERE lower(inv.email) = lower(u.email)
                AND inv.accepted_at IS NULL
                AND inv.revoked_at IS NULL
                AND inv.expires_at > now()
            )
            -- BG-2: the allowlist protects exactly what break-glass ACCEPTS —
            -- a VERIFIED allowlisted address. An unverified squat of an
            -- allowlisted email is no operator and gets no shelter.
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(${superadmins}::jsonb) AS sa(email)
              WHERE sa.email = lower(u.email) AND u.email_verified
            )
            -- CLOUD-3: the setup operator (instance_settings.operator_user_id)
            -- is NEVER an orphan — on cloud they hold no membership by
            -- design, and deleting them loses the only local credential and
            -- the only break-glass identity. Durable, allowlist or not.
            AND u.id IS DISTINCT FROM (SELECT operator_user_id FROM instance_settings LIMIT 1)
          LIMIT ${BATCH}
        `);
          const rows = res.rows as unknown as Array<{ id: string; email: string }>;
          if (rows.length === 0) break;
          let progressed = 0;
          for (const row of rows) {
            // Final re-check immediately before the delete: a membership OR a
            // live session (the user signing in mid-sweep) can appear between
            // the candidate scan and here — either one disqualifies.
            const still = await db.execute(sql`
            SELECT 1 FROM workspace_members WHERE user_id = ${row.id}
            UNION ALL
            SELECT 1 FROM session WHERE user_id = ${row.id} AND expires_at > now()
            LIMIT 1
          `);
            if ((still.rows?.length ?? 0) > 0) continue;
            try {
              await authCtx.internalAdapter.deleteUser(row.id);
              await authCtx.internalAdapter.deleteUserSessions(row.id);
              total += 1;
              progressed += 1;
              if (sample.length < 20) sample.push(row.email);
            } catch (err) {
              // Skip and keep sweeping: a failed delete (e.g. the 0009
              // last-owner trigger backstopping the pathological race where
              // the user gained a sole-owner membership mid-sweep) aborts
              // THIS user only.
              logger.warn({ err, userId: row.id }, 'orphan purge: skipping user (delete failed)');
            }
          }
          if (rows.length < BATCH) break;
          if (progressed === 0) break; // every candidate failed/was skipped — no hot loop
        }
        if (total > 0) {
          // INSTANCE-attributed system row (workspace_id NULL, ADR 014):
          // orphans belong to no workspace, so no workspace's audit trail is
          // the honest home — the row is an operator-level record.
          await audit.write({
            workspaceId: null,
            principal: null, // → actorVia 'system'
            action: 'user.orphan_purge',
            resourceType: 'user',
            metadata: { deleted: total, retentionHours: orphanRetentionHours, sample }
          });
        }
        logger.info({ retentionHours: orphanRetentionHours, deleted: total }, 'orphan user purge ran');
      }
    }
  ];

  // A start or an install that throws closes what pg-boss had opened before
  // the throw (PRDCT-6532): a boot retried after a failure (a function host
  // retries a failed cold start at the next request) must not leave one more
  // pool behind each time.
  try {
    if (isWorker || release) {
      // The install section — pg-boss schema (start) + queue partitions
      // (createQueue) + nightly schedules — is one-time DDL and runs under the
      // install advisory lock so concurrent fresh-DB boots serialize instead
      // of deadlocking in pgboss.create_queue. Handler registration below runs
      // AFTER release: work() is an in-process poller, no DDL, and steady-state
      // must never hold the lock.
      await withInstallLock(lockUrl, logger, async () => {
        await boss.start();
        // The held queue first, then the usage queue pointed at it as its dead
        // letter — ON THE QUEUE, never on a send: an api-role replica sends
        // without DDL rights and may roll before the worker of this release,
        // and pg-boss's job row holds a foreign key on the dead letter it
        // names, so a per-send dead letter would fail every send until the
        // held queue exists (/code-review, lane D). pg-boss stamps the queue's
        // dead letter on each job row at insert, so it covers every job sent
        // after `updateQueue` ran, whoever sent it; on an installation that
        // predates the held queue, a job an api-role replica sends between its
        // own boot and this worker's install carries none (verifier round 2,
        // accepted: one rollout's gap, and only a long outage on top would end
        // it in a terminal failure). What pg-boss 10 gives a
        // held job: the dead-letter copy carries the ORIGINAL retry limit (ten)
        // and no delay, so a re-send that throws (a local insert refused while
        // fetches still succeed) is retried ten times back to back, then that
        // held job fails for good; the retry options on the held queue below
        // apply to jobs sent to it, not to the copies pg-boss makes (verifier
        // round 1, accepted: the path needs the database to refuse eleven
        // inserts in a row while serving the fetches).
        await boss.createQueue(USAGE_HELD_QUEUE, {
          name: USAGE_HELD_QUEUE,
          retryLimit: 10,
          retryDelay: 60,
          retryBackoff: true
        });
        await boss.createQueue(USAGE_QUEUE);
        await boss.updateQueue(USAGE_QUEUE, { name: USAGE_QUEUE, deadLetter: USAGE_HELD_QUEUE });
        // Audit retention queue: 0 = keep forever; the queue always exists so
        // the schedule can be flipped later.
        await boss.createQueue(AUDIT_PURGE_QUEUE);
        if (retentionDays > 0) {
          await boss.schedule(AUDIT_PURGE_QUEUE, '0 3 * * *');
        } else {
          await boss.unschedule(AUDIT_PURGE_QUEUE).catch(() => {});
        }
        await boss.createQueue(APIKEY_EXPIRY_QUEUE);
        await boss.schedule(APIKEY_EXPIRY_QUEUE, '0 3 * * *');
        await boss.createQueue(IDEMPOTENCY_PURGE_QUEUE);
        await boss.schedule(IDEMPOTENCY_PURGE_QUEUE, '0 3 * * *');
        // The tool's queues: same install section, same lock, declaration order.
        for (const job of toolJobs) {
          await boss.createQueue(job.queue);
          // The settings are applied on every boot (`createQueue` leaves an
          // existing queue as it is), so a changed budget reaches an installed
          // instance at its next worker boot.
          if (job.options) await boss.updateQueue(job.queue, pgBossQueueOptions(job.queue, job.options));
          if (!job.schedule) continue;
          if (job.schedule.enabled !== false) {
            await boss.schedule(job.queue, job.schedule.cron);
          } else {
            await boss.unschedule(job.queue).catch(() => {});
          }
        }
        // Orphaned-user GC: 0 = disabled; the queue always exists so the
        // schedule can be flipped later (audit-purge pattern).
        await boss.createQueue(ORPHAN_USER_PURGE_QUEUE);
        if (orphanRetentionHours > 0) {
          await boss.schedule(ORPHAN_USER_PURGE_QUEUE, '0 3 * * *');
        } else {
          await boss.unschedule(ORPHAN_USER_PURGE_QUEUE).catch(() => {});
        }
      });

      // The pollers, registered AFTER the install lock is released, in the
      // list's order, with the options each always had; a release step
      // installs and registers nothing.
      if (isWorker) {
        for (const handler of handlers) {
          for (let i = 0; i < handler.concurrency; i++) {
            await boss.work(
              handler.queue,
              workOptionsOf(handler),
              handler.run as unknown as PgBoss.WorkHandler<object>
            );
          }
        }
      }
    } else {
      // api role: migrate:false start() runs no DDL and creates no queues — it
      // only verifies the pgboss schema exists ('pg-boss is not installed' on a
      // fresh DB until an all|worker boot installs it; internal/scale-drill-findings.md), so it
      // needs neither the install lock nor DDL rights.
      await boss.start();
    }
  } catch (err) {
    await closeBoss(boss, logger);
    throw err;
  }

  // The runtime tables, once per instance; a failed creation is tried again at the next call.
  let tables: Promise<void> | null = null;
  const ensureTables = () =>
    (tables ??= ensureRuntimeTables(pool).catch((err: unknown) => {
      tables = null;
      throw err;
    }));

  return {
    boss,
    timers: new PgBossTimers(boss, pool, logger),
    stop: async () => {
      await boss.stop({ graceful: true, wait: true });
    },
    promMetrics: [held],
    // The install section's order (above).
    queues: [
      USAGE_HELD_QUEUE,
      USAGE_QUEUE,
      AUDIT_PURGE_QUEUE,
      APIKEY_EXPIRY_QUEUE,
      IDEMPOTENCY_PURGE_QUEUE,
      ...toolJobs.map((job) => job.queue),
      ORPHAN_USER_PURGE_QUEUE
    ],
    runDue: (options) => runDue({ boss, pool, handlers, logger, ensureTables }, options)
  };
}

/**
 * The UsageSink bound into the registry: durable, batched emission via
 * pg-boss. Domain code calls emit() and never blocks on the downstream.
 */
export interface UsageRetry {
  /** Retries before a batch is held (pg-boss `retryLimit`). */
  limit: number;
  /** The first retry's delay in seconds, doubled at each retry (`retryDelay` + `retryBackoff`). */
  delaySeconds: number;
  /** How long a held event waits before its next round through the queue. */
  heldDelaySeconds: number;
}

/**
 * The queue's retry budget: ten retries with exponential backoff from thirty
 * seconds, about eight and a half hours in all — a hub deploy (the hub
 * deploys first, and answers 404 until it has) or an outage of an afternoon
 * costs nothing but time. The budget's END is a hold, not a loss
 * (PRDCT-2635): the batch moves to `USAGE_HELD_QUEUE`, is logged and
 * counted, and comes back through the queue an hour later, and an hour
 * after that, until the hub accepts it. At-least-once is the posture; the
 * hub dedupes by ULID.
 */
export const DEFAULT_USAGE_RETRY: UsageRetry = { limit: 10, delaySeconds: 30, heldDelaySeconds: 3600 };

/**
 * The ONE statement of how a usage event is sent: the sink and the held
 * queue's re-drive share it. The dead letter (where the batch goes when the
 * budget runs out: held, never dropped) is the QUEUE's setting, installed
 * by the worker boot, so a send names none and an api-role replica needs
 * nothing to exist beyond the usage queue itself.
 */
export function usageSendOptions(event: UsageEvent, retry: UsageRetry): PgBoss.SendOptions {
  return {
    // The event's ULID, for a reader of the queue table; on a standard
    // pg-boss queue a singleton key enforces nothing (verifier round 1), and
    // idempotency is the receiver's job anyway (dedupe by ULID, per contract).
    singletonKey: event.id,
    retryLimit: retry.limit,
    retryDelay: retry.delaySeconds,
    retryBackoff: true
  };
}

export class PgBossUsageSink implements UsageSink {
  constructor(
    private readonly boss: PgBoss,
    private readonly logger: Logger,
    private readonly retry: UsageRetry = DEFAULT_USAGE_RETRY
  ) {}

  async emit(event: UsageEvent): Promise<void> {
    try {
      await this.boss.send(USAGE_QUEUE, event, usageSendOptions(event, this.retry));
    } catch (err) {
      // Usage must never break the request path.
      this.logger.error({ err, meter: event.meter }, 'usage emit failed');
    }
  }
}
