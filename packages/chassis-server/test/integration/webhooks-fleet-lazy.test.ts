import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { FakeHub, type HubUserFixture } from '@antasphere/chassis-server/testing';
import { createDatabase, createTestApp, host, readJson, startPostgres, type TestApp } from './helpers.js';
import * as sso from './sso-helpers.js';

/**
 * HUB_FLEET_READ=lazy (PRDCT-6525) on the cloud edition: the boot starts the
 * hub's fleet read and returns without waiting for it, so a cold start never
 * waits on the hub; the readers that decide on the list (a webhook's
 * registration and every delivery attempt) wait for that first read
 * themselves, so a sibling's http-on-a-port origin still registers and
 * delivers while the hub is slow. The default (`boot`) waits at the boot,
 * as before.
 */

const ORG = '77777777-aaaa-4bbb-8ccc-00000000f0a1';
const HUB_SECRET = 'integration-test-hub-secret-lazy-fleet';
const ADMIN: HubUserFixture = {
  sub: 'hub-user-lazy-fleet',
  email: 'lazy-fleet-admin@example.com',
  name: 'Lazy Fleet Admin',
  workspaceId: ORG,
  role: 'admin',
  workspaceName: 'Lazy Fleet Org'
};
/** How long the slow hub takes to answer the fleet list: far above a boot's remaining steps. */
const SLOW_HUB_MS = 5_000;

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
let server: http.Server;
let siblingOrigin = '';
const received: string[] = [];
const apps: TestApp[] = [];

function cloudEnv(extra: Record<string, string> = {}) {
  return {
    EDITION: 'cloud',
    HUB_ISSUER_URL: hub.issuer,
    HUB_CLIENT_ID: host.hubClientId,
    HUB_CLIENT_SECRET: HUB_SECRET,
    ...extra
  };
}

/** Every host name resolves to the loopback: what a stack's DNS does with a sibling's public name. */
const stackDns = { lookup: async () => [{ address: '127.0.0.1', family: 4 }] };
const overrides = {
  webhookDials: { listenerTtlMs: 0, timeoutMs: 2000 },
  webhookFetch: stackDns,
  fleetOriginsDials: { refreshMs: 600_000, retryMs: 600_000, timeoutMs: SLOW_HUB_MS * 3 }
};

async function boot(url: string, extra: Record<string, string> = {}) {
  const started = Date.now();
  const app = await createTestApp(url, cloudEnv(extra), overrides);
  apps.push(app);
  return { app, tookMs: Date.now() - started };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      received.push(req.url ?? '');
      res.statusCode = 200;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // A sibling's public name on http and a port: only the fleet list lets it pass on the cloud edition.
  siblingOrigin = `http://crm.stack.localhost:${(server.address() as AddressInfo).port}`;
  [container, hub] = await Promise.all([
    startPostgres(),
    FakeHub.start({ clientId: host.hubClientId, clientSecret: HUB_SECRET })
  ]);
  hub.setTools([{ slug: 'crm', name: 'CRM', launchUrl: `${siblingOrigin}/welcome` }]);
}, 180_000);

afterAll(async () => {
  for (const app of apps) await app.stop();
  await Promise.all([container?.stop(), hub?.stop()]);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

describe.skipIf(!host.webhooks)('HUB_FLEET_READ=lazy', () => {
  it('the boot returns before the list is read; a registration and a delivery to a fleet origin wait for it and pass', async () => {
    const url = await createDatabase(container, 'webhooks_fleet_lazy');
    // A first instance, on a hub that answers at once: the person, their workspace and one endpoint.
    hub.toolOriginsDelayMs = 0;
    const { app: first } = await boot(url, { HUB_FLEET_READ: 'lazy' });
    await first.fleetOrigins!.whenRead();
    const cookie = await sso.ssoLogin(first, hub, ADMIN);
    const workspaceId = (await readJson(await first.app.request('/api/v1/me', { headers: { cookie } })))
      .activeWorkspaceId as string;
    const send = (app: TestApp, method: string, path: string, body?: unknown) =>
      app.app.request(`/api/v1${path}`, {
        method,
        headers: {
          cookie,
          'x-workspace-id': workspaceId,
          'x-forwarded-for': sso.nextIp(),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
    const created = await send(first, 'POST', '/webhooks', {
      url: `${siblingOrigin}/hooks/one`,
      events: ['thing.*']
    });
    expect(created.status).toBe(201);
    const endpointId = (await readJson(created)).id as string;

    // A cold instance on a slow hub: the boot does not wait for the list.
    hub.toolOriginsDelayMs = SLOW_HUB_MS;
    const readsBefore = hub.toolOriginsRequests.length;
    const { app: cold, tookMs } = await boot(url, { HUB_FLEET_READ: 'lazy' });
    expect(hub.toolOriginsRequests.length).toBe(readsBefore + 1); // the read started…
    expect(cold.fleetOrigins!.fetchedAt).toBeNull(); // …and has not answered
    expect(cold.fleetOrigins!.get().size).toBe(0);
    expect(tookMs).toBeLessThan(SLOW_HUB_MS);

    // Both readers of the list, while it is not read yet: they wait for it instead of refusing.
    const before = received.length;
    const [ping, registered] = await Promise.all([
      send(cold, 'POST', `/webhooks/${endpointId}/test`),
      send(cold, 'POST', '/webhooks', { url: `${siblingOrigin}/hooks/two`, events: ['thing.*'] })
    ]);
    expect(ping.status).toBe(200);
    expect((await readJson(ping)).delivery).toMatchObject({ status: 'delivered', lastStatusCode: 200 });
    expect(received.length).toBe(before + 1);
    expect(received.at(-1)).toBe('/hooks/one');
    expect(registered.status).toBe(201);
    expect(cold.fleetOrigins!.fetchedAt).not.toBeNull();

    // A stranger on http with a port is still refused once the list is read.
    const stranger = await send(cold, 'POST', '/webhooks', {
      url: `http://stranger.stack.localhost:9/hook`,
      events: ['thing.*']
    });
    expect(stranger.status).toBe(400);
  });

  it('a hub that does not answer: the boot returns, and the first read settles as a failure with nothing opened', async () => {
    const url = await createDatabase(container, 'webhooks_fleet_lazy_down');
    hub.toolOriginsMode = 'network';
    hub.toolOriginsDelayMs = 0;
    try {
      const { app } = await boot(url, { HUB_FLEET_READ: 'lazy' });
      await app.fleetOrigins!.whenRead();
      expect(app.fleetOrigins!.fetchedAt).toBeNull();
      expect(app.fleetOrigins!.lastError).not.toBeNull();
      expect(app.fleetOrigins!.get().size).toBe(0);
    } finally {
      hub.toolOriginsMode = 'ok';
    }
  });
});

describe.skipIf(!host.webhooks)('HUB_FLEET_READ unset (boot)', () => {
  it('the boot waits for the list, as before', async () => {
    const url = await createDatabase(container, 'webhooks_fleet_boot_wait');
    hub.toolOriginsDelayMs = 1_500;
    try {
      const { app, tookMs } = await boot(url);
      expect(app.env.HUB_FLEET_READ).toBe('boot');
      expect(app.fleetOrigins!.fetchedAt).not.toBeNull();
      expect(app.fleetOrigins!.get().has(siblingOrigin)).toBe(true);
      expect(tookMs).toBeGreaterThanOrEqual(1_500);
    } finally {
      hub.toolOriginsDelayMs = 0;
    }
  });
});
