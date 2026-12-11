import { describe, expect, it } from 'vitest';
import { routedHarness, tempConfigEnv, type Route } from '@antasphere/chassis-cli/testing';
import { cli, run } from '@chassis-cli-test/host';
import {
  exchangeRoutes,
  fresh,
  HUB,
  HUB_KEY,
  kept,
  key,
  namingInstanceRoute,
  seedHub,
  seedTool
} from './signin-fixtures.js';

/**
 * A machine's keys end (cli-core 0.8.0, PRDCT-6095), through the tool's own
 * command line: a login whose hub profile says `kind: service` (a service
 * account, signed in from a hub key) asks the tool for a key that lasts one
 * day and keeps its end (`expiresAt`); a kept key past its end is never sent
 * to the site, and the same command mints its successor from the hub key. A
 * person's sign-in is untouched: no life is asked and no end is kept.
 *
 * The behaviour is cli-core's; these cases are what says the kit a tool is
 * built from runs a cli-core that has it. On cli-core 0.7.0 the first and the
 * third fail. The three last hold what cli-core's own suite holds and the kit
 * must too (PRDCT-6146): the one-minute margin before a key's end, the hour a
 * tool from before the one-day rule is asked for, and the end the tool answers.
 */

const { loadConfig } = cli;

const MACHINE = 'machines@acme.example';
const OLD = key('old');
const NEW = key('new');
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** GET /files: 200 for the keys in `good`, else 401. */
function filesFor(good: string[]): Route {
  return {
    method: 'GET',
    path: /\/api\/v1\/files$/,
    reply: ({ headers }) =>
      good.includes(headers.get('authorization')?.replace(/^Bearer\s+/, '') ?? '')
        ? { body: { files: [], nextCursor: null } }
        : { status: 401, body: { error: { code: 'invalid_api_key', message: 'API key not recognized' } } }
  };
}

/** The site's own revoke of a tool key: it answers that the key is revoked. */
const revokeRoute: Route = {
  method: 'DELETE',
  path: /\/api\/v1\/cli\/auth\/key$/,
  reply: () => ({ body: { revoked: true, id: 'k' } })
};

/** What signing a machine in from a hub key leaves behind: the login at `HUB`, a service account's. */
function seedLogin(env: Record<string, string | undefined>, kind?: 'service'): void {
  seedHub(env, {
    activeProfile: 'default',
    profiles: { default: { apiKey: HUB_KEY, baseUrl: HUB, email: MACHINE, ...(kind ? { kind } : {}) } }
  });
}

/** A profile at a site that names `HUB`, holding the kept keys given. */
async function envWith(
  kind: 'service' | undefined,
  hubKeys: Array<ReturnType<typeof kept> & { expiresAt?: string }>
): Promise<Record<string, string>> {
  const env = await tempConfigEnv();
  seedLogin(env, kind);
  seedTool(env, {
    activeProfile: 'work',
    profiles: { work: { baseUrl: 'http://tool', site: fresh(HUB), hubKeys } }
  });
  return env;
}

const routes = (good: string[], exchange: Parameters<typeof exchangeRoutes>[1] = {}): Route[] => [
  filesFor(good),
  namingInstanceRoute(HUB),
  revokeRoute,
  ...exchangeRoutes([NEW], exchange)
];
const connects = (h: ReturnType<typeof routedHarness>) =>
  h.wire.filter((c) => c.path.endsWith('/sso/cli-connect'));
const toolTokens = (h: ReturnType<typeof routedHarness>) =>
  h.wire.filter((c) => c.path.endsWith('/sso/tool-token'));
const filesAuth = (h: ReturnType<typeof routedHarness>) =>
  h.wire.filter((c) => c.path === '/api/v1/files').map((c) => c.auth);

describe('a machine’s keys end', () => {
  it('a service account’s login asks the tool for a key of one day, and the kept key carries its end', async () => {
    const env = await envWith('service', []);
    const h = routedHarness(routes([NEW]), env);
    const before = Date.now();
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(connects(h)).toHaveLength(1);
    expect(connects(h)[0]!.body).toMatchObject({ expiresInSeconds: 86_400 });
    expect(filesAuth(h)).toEqual([`Bearer ${NEW}`]);

    const keys = loadConfig(env).profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ hub: HUB, apiKey: NEW });
    const end = Date.parse(keys[0]!.expiresAt!);
    // One day after the mint, on this machine's clock (the site answered no end of its own).
    expect(end).toBeGreaterThanOrEqual(before + DAY_MS - 1_000);
    expect(end).toBeLessThanOrEqual(Date.now() + DAY_MS);
  });

  it('a person’s login asks no life and keeps no end', async () => {
    const env = await envWith(undefined, []);
    const h = routedHarness(routes([NEW]), env);
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(connects(h)).toHaveLength(1);
    expect(connects(h)[0]!.body).not.toHaveProperty('expiresInSeconds');
    const keys = loadConfig(env).profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toHaveProperty('expiresAt');
  });

  it('a kept key past its end is never sent: the same command mints its successor from the hub key', async () => {
    const env = await envWith('service', [
      { ...kept(HUB, MACHINE, OLD), expiresAt: new Date(Date.now() - 60_000).toISOString() }
    ]);
    // The site would still accept the old key: only its end date keeps it off the wire.
    const h = routedHarness(routes([OLD, NEW]), env);
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(filesAuth(h)).toEqual([`Bearer ${NEW}`]);
    expect(h.wire.filter((c) => c.path.endsWith('/sso/tool-token')).map((c) => c.auth)).toEqual([
      `Bearer ${HUB_KEY}`
    ]);
    expect(connects(h)[0]!.body).toMatchObject({ expiresInSeconds: 86_400 });
    // The ended key goes to its own site once, to be revoked, and nowhere else.
    const carriedOld = h.wire.filter((c) => (c.auth ?? '').includes(OLD));
    expect(carriedOld.map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /api/v1/cli/auth/key']);
    expect(h.out()).toContain('No files.');

    const config = loadConfig(env);
    expect(JSON.stringify(config)).not.toContain(OLD);
    const keys = config.profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ apiKey: NEW });
    expect(Date.parse(keys[0]!.expiresAt!)).toBeGreaterThan(Date.now() + DAY_MS - 60_000);
  });

  it('a kept key whose end is hours away is served as it is, with no call to the hub', async () => {
    const end = new Date(Date.now() + 6 * 3_600_000).toISOString();
    const env = await envWith('service', [{ ...kept(HUB, MACHINE, OLD), expiresAt: end }]);
    const h = routedHarness(routes([OLD, NEW]), env);
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(h.wire.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/v1/files']);
    expect(filesAuth(h)).toEqual([`Bearer ${OLD}`]);
    expect(loadConfig(env).profiles.work?.hubKeys).toEqual([{ ...kept(HUB, MACHINE, OLD), expiresAt: end }]);
  });
  it('a kept key whose end is less than a minute away is never sent: the same command mints its successor', async () => {
    const env = await envWith('service', [
      { ...kept(HUB, MACHINE, OLD), expiresAt: new Date(Date.now() + 59_000).toISOString() }
    ]);
    // The site would still accept the old key, for 59 seconds more: the one-minute margin keeps it off the wire.
    const h = routedHarness(routes([OLD, NEW]), env);
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(filesAuth(h)).toEqual([`Bearer ${NEW}`]);
    expect(toolTokens(h).map((c) => c.auth)).toEqual([`Bearer ${HUB_KEY}`]);
    expect(connects(h)[0]!.body).toMatchObject({ expiresInSeconds: 86_400 });
    const carriedOld = h.wire.filter((c) => (c.auth ?? '').includes(OLD));
    expect(carriedOld.map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /api/v1/cli/auth/key']);
    expect(h.out()).toContain('No files.');

    const config = loadConfig(env);
    expect(JSON.stringify(config)).not.toContain(OLD);
    const keys = config.profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ apiKey: NEW });
    expect(Date.parse(keys[0]!.expiresAt!)).toBeGreaterThan(Date.now() + DAY_MS - 60_000);
  });

  it('a tool from before the one-day rule refuses a day: it is asked once more for an hour, and that key ends an hour after its mint', async () => {
    const env = await envWith('service', []);
    // The tool caps a key's life at an hour and answers a longer ask with a 400 validation_error.
    const beforeTheRule = (body: unknown) =>
      ((body as { expiresInSeconds?: number }).expiresInSeconds ?? 0) > 3_600
        ? {
            status: 400,
            body: { error: { code: 'validation_error', message: 'expiresInSeconds: at most 3600' } }
          }
        : undefined;
    const h = routedHarness(routes([NEW], { cliConnect: beforeTheRule }), env);
    const before = Date.now();
    expect(await run(['files', 'list'], h.io)).toBe(0);
    const after = Date.now();
    expect(connects(h).map((c) => (c.body as { expiresInSeconds?: number }).expiresInSeconds)).toEqual([
      86_400, 3_600
    ]);
    // Each ask is a whole exchange: a fresh token from the hub, with the hub key, for each.
    expect(toolTokens(h).map((c) => c.auth)).toEqual([`Bearer ${HUB_KEY}`, `Bearer ${HUB_KEY}`]);
    expect(filesAuth(h)).toEqual([`Bearer ${NEW}`]);
    expect(h.out()).toContain('No files.');

    const keys = loadConfig(env).profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ hub: HUB, apiKey: NEW });
    const minted = Date.parse(keys[0]!.mintedAt);
    expect(minted).toBeGreaterThanOrEqual(before);
    expect(minted).toBeLessThanOrEqual(after);
    // The life the tool was asked and granted, counted from the mint: an hour, not a day.
    expect(Date.parse(keys[0]!.expiresAt!) - minted).toBe(HOUR_MS);
  });

  it('the end the tool answers for a key within the day is the end kept, not a day after the mint', async () => {
    const env = await envWith('service', []);
    let answered = '';
    const keyEnd = () => (answered = new Date(Date.now() + 20 * HOUR_MS).toISOString());
    const h = routedHarness(routes([NEW], { keyEnd }), env);
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(connects(h)).toHaveLength(1);
    expect(connects(h)[0]!.body).toMatchObject({ expiresInSeconds: 86_400 });
    expect(filesAuth(h)).toEqual([`Bearer ${NEW}`]);

    const keys = loadConfig(env).profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ hub: HUB, apiKey: NEW });
    expect(answered).not.toBe('');
    expect(keys[0]!.expiresAt).toBe(answered);
    expect(Date.parse(keys[0]!.expiresAt!) - Date.parse(keys[0]!.mintedAt)).toBeLessThan(DAY_MS - HOUR_MS);
  });

  it('an end the tool answers past the day asked is not kept: the kept key ends a day after its mint', async () => {
    const env = await envWith('service', []);
    const keyEnd = () => new Date(Date.now() + 2 * DAY_MS).toISOString();
    const h = routedHarness(routes([NEW], { keyEnd }), env);
    expect(await run(['files', 'list'], h.io)).toBe(0);
    expect(connects(h)[0]!.body).toMatchObject({ expiresInSeconds: 86_400 });

    const keys = loadConfig(env).profiles.work?.hubKeys ?? [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ hub: HUB, apiKey: NEW });
    // The life asked caps the end kept, whatever the tool says.
    expect(Date.parse(keys[0]!.expiresAt!) - Date.parse(keys[0]!.mintedAt)).toBe(DAY_MS);
  });

  // A refusal of the day that is not the 400 validation_error of a tool from before the rule:
  // said as the tool's own sentence, exit 1 (3 for a refusal of the person, a 403).
  const otherRefusals: Array<[string, number, string, number]> = [
    ['a 400 with another code', 400, 'bad_request', 1],
    ['a 403', 403, 'tool_access_denied', 3]
  ];
  for (const [what, status, code, exit] of otherRefusals) {
    it(`a tool that refuses the day with ${what} is not asked again for an hour: the command fails, nothing is kept`, async () => {
      const env = await envWith('service', []);
      const refuseAll = () => ({ status, body: { error: { code, message: `The tool says no (${code}).` } } });
      const h = routedHarness(routes([NEW], { cliConnect: refuseAll }), env);
      expect(await run(['files', 'list'], h.io)).toBe(exit);
      expect(h.err()).toContain(`The tool says no (${code}).`);
      // One ask, the day's; never the hour's.
      expect(connects(h).map((c) => (c.body as { expiresInSeconds?: number }).expiresInSeconds)).toEqual([
        86_400
      ]);
      expect(toolTokens(h)).toHaveLength(1);
      expect(filesAuth(h)).toEqual([]);
      expect(loadConfig(env).profiles.work?.hubKeys ?? []).toEqual([]);
    });
  }
});
