import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeHub } from '@antasphere/chassis-server/testing';
import { HubGrantService } from '@antasphere/chassis-server/identity';
import { createDatabase, createTestApp, host, startPostgres } from './helpers.js';

/**
 * A boot that fails after it opened connections closes them before it
 * throws (PRDCT-6532). A function host retries a failed cold start at the
 * next request; before 2.2.0 every retry left one more pool (the app's and
 * pg-boss's) open on the server, until the database refused connections.
 *
 * The case: an `api` boot on a database the job runtime was never installed
 * on. Its migrations apply, then pg-boss refuses ("pg-boss is not installed")
 * after the app pool and pg-boss's own pool were opened.
 */

let container: StartedPostgreSqlContainer;

beforeAll(async () => {
  container = await startPostgres();
}, 180_000);

afterAll(async () => {
  await container?.stop();
});

/** The sessions open on the database, the probe's own excepted, once the server's view settles. */
async function openSessions(url: string): Promise<string[]> {
  // pool.end() answers before the sockets are gone: give the server a moment,
  // two seconds at most, well under pg-pool's ten-second idle timeout, which
  // would close a forgotten pool's idle connections on its own and hide a leak.
  const deadline = Date.now() + 2_000;
  for (;;) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    let names: string[];
    try {
      const { rows } = await client.query<{ application_name: string }>(
        `SELECT application_name FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()`
      );
      names = rows.map((r) => r.application_name);
    } finally {
      await client.end();
    }
    if (names.length === 0 || Date.now() > deadline) return names;
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('a boot that fails closes what it opened (PRDCT-6532)', () => {
  it('an api boot refused by pg-boss leaves no session open, however many times it is retried', async () => {
    const url = await createDatabase(container, 'failed_boot_closes');
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(createTestApp(url, { SERVICE_ROLE: 'api' })).rejects.toThrow(/pg-boss is not installed/);
    }
    expect(await openSessions(url)).toEqual([]);
  });

  it('a hub-signed boot refused after its grant sweep started stops the sweep, at every retry', async () => {
    const hub = await FakeHub.start({ clientId: host.hubClientId });
    const original = HubGrantService.prototype.startSweep;
    const sweeps: Array<{ stopped: boolean }> = [];
    const spy = vi.spyOn(HubGrantService.prototype, 'startSweep').mockImplementation(function (
      this: HubGrantService,
      ...args: Parameters<HubGrantService['startSweep']>
    ) {
      const handle = original.apply(this, args);
      const seen = { stopped: false };
      sweeps.push(seen);
      return {
        ...handle,
        stop: () => {
          seen.stopped = true;
          handle.stop();
        }
      };
    });
    try {
      const url = await createDatabase(container, 'failed_boot_sweep');
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(
          createTestApp(url, {
            SERVICE_ROLE: 'api',
            EDITION: 'cloud',
            HUB_ISSUER_URL: hub.issuer,
            HUB_CLIENT_ID: host.hubClientId,
            HUB_CLIENT_SECRET: 'integration-test-hub-secret-0001'
          })
        ).rejects.toThrow(/pg-boss is not installed/);
      }
      expect(sweeps).toEqual([{ stopped: true }, { stopped: true }]);
    } finally {
      spy.mockRestore();
      await hub.stop();
    }
  });
});
