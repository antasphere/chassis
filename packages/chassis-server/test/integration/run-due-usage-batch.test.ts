import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { UsageEvent } from '@antasphere/chassis-contract';
import { PgBossUsageSink, USAGE_QUEUE } from '@antasphere/chassis-server/jobs';
import { createDatabase, createTestApp, startPostgres, type TestApp } from './helpers.js';

/**
 * The billing rail on an api-role instance, which runs no poller: usage
 * events the request path queued reach the downstream through `jobs.runDue`
 * in the usage queue's declared batch, one post for the lot, as a worker's
 * poller hands them (verifier round 1, PRDCT-6525).
 */
let container: StartedPostgreSqlContainer;
let app: TestApp;
const batches: string[][] = [];

beforeAll(async () => {
  container = await startPostgres();
  const url = await createDatabase(container, 'run_due_usage_batch');
  const installer = await createTestApp(url);
  await installer.stop();
  app = await createTestApp(
    url,
    { SERVICE_ROLE: 'api', AUTO_MIGRATE: 'false' },
    {
      usageDownstream: {
        emit: async (e: UsageEvent) => void batches.push([e.id]),
        emitBatch: async (events: readonly UsageEvent[]) => void batches.push(events.map((e) => e.id))
      }
    }
  );
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await container?.stop();
});

it('three queued usage events are posted by one runDue, as one batch', async () => {
  const sink = new PgBossUsageSink(app.jobs.boss, app.logger);
  for (const id of ['u1', 'u2', 'u3']) {
    await sink.emit({ id, meter: 'm', actionKey: 'm', quantity: 1, unit: 'unit' } as unknown as UsageEvent);
  }
  const report = await app.jobs.runDue({ budgetMs: 20_000 });
  expect(report.queues[USAGE_QUEUE]).toEqual({ completed: 3, failed: 0 });
  expect(batches.map((b) => [...b].sort())).toEqual([['u1', 'u2', 'u3']]);
});
