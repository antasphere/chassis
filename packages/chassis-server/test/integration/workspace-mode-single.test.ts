import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDatabase,
  createTestApp,
  expectBootRefusal,
  extractCookie,
  readJson,
  SETUP_TOKEN,
  startPostgres,
  type TestApp,
  host
} from './helpers.js';

/**
 * One-workspace mode (WORKSPACE_MODE=single, PRDCT-6525) on the self-hosted
 * edition: the one workspace is the one setup creates; nobody creates
 * another (the route, `/me.canCreateWorkspace` and the registry's creation
 * primitive all refuse with `workspace_creation_disabled`); `/me` says which
 * mode the instance runs for every credential kind; people still enter by an
 * invitation to the one workspace, and a removed member stays out; a boot on
 * an instance holding several workspaces is refused, naming the count; back
 * to `multi`, creation goes through again with nothing to undo.
 */

const OWNER = { email: 'owner@single.test', name: 'Olga Owner', password: 'olga-owner-password-123' };
const INVITEE = { email: 'ivan@single.test', name: 'Ivan Invitee', password: 'ivan-invitee-password-1' };
const SINGLE = { WORKSPACE_MODE: 'single' };

let container: StartedPostgreSqlContainer;
const apps: TestApp[] = [];

let ipCounter = 0;
const nextIp = () => `10.62.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers },
  body: JSON.stringify(body)
});

async function boot(url: string, extra: Record<string, string> = {}): Promise<TestApp> {
  const app = await createTestApp(url, extra);
  apps.push(app);
  return app;
}

async function stop(app: TestApp): Promise<void> {
  apps.splice(apps.indexOf(app), 1);
  await app.stop();
}

async function setup(app: TestApp): Promise<string> {
  const res = await app.app.request(
    '/api/v1/setup',
    post({ setupToken: SETUP_TOKEN, instanceName: 'The one', owner: OWNER })
  );
  expect(res.status).toBe(201);
  return (await readJson(res)).workspaceId as string;
}

async function signIn(app: TestApp, who: { email: string; password: string }): Promise<string> {
  const res = await app.app.request('/api/v1/auth/sign-in/email', post(who));
  expect(res.status).toBe(200);
  return extractCookie(res);
}

const me = async (app: TestApp, headers: Record<string, string>) => {
  const res = await app.app.request('/api/v1/me', { headers });
  expect(res.status).toBe(200);
  return readJson(res);
};

const createWorkspace = (app: TestApp, cookie: string, name = 'Another') =>
  app.app.request('/api/v1/workspaces', post({ name }, { cookie }));

const workspaceCount = async (app: TestApp) =>
  Number((await app.db.pool.query<{ n: string }>('SELECT count(*) AS n FROM workspaces')).rows[0]!.n);

beforeAll(async () => {
  container = await startPostgres();
}, 180_000);

afterAll(async () => {
  for (const app of [...apps]) await app.stop();
  await container?.stop();
});

describe('WORKSPACE_MODE=single', () => {
  let url = '';
  let app: TestApp;
  let workspaceId = '';
  let ownerCookie = '';

  beforeAll(async () => {
    url = await createDatabase(container, 'ws_single');
    // Before setup the instance holds no workspace: the mode boots.
    app = await boot(url, SINGLE);
    workspaceId = await setup(app);
    ownerCookie = await signIn(app, OWNER);
  });

  it('setup creates the one workspace', async () => {
    expect(await workspaceCount(app)).toBe(1);
    const body = await me(app, { cookie: ownerCookie });
    expect(body.workspaces.map((w: { id: string }) => w.id)).toEqual([workspaceId]);
  });

  it('/me says single and offers no creation, to a session and to an API key alike', async () => {
    const session = await me(app, { cookie: ownerCookie });
    expect(session).toMatchObject({ workspaceMode: 'single', canCreateWorkspace: false });

    const minted = await app.app.request(
      '/api/v1/api-keys',
      post({ name: 'reader', scopes: [host.scopes.read] }, { cookie: ownerCookie })
    );
    expect(minted.status).toBe(201);
    const key = (await readJson(minted)).key as string;
    const byKey = await me(app, { authorization: `Bearer ${key}` });
    expect(byKey).toMatchObject({ via: 'api_key', workspaceMode: 'single', canCreateWorkspace: false });
  });

  it('POST /workspaces is refused for everyone, even an owner under the cap, and nothing is created', async () => {
    const res = await createWorkspace(app, ownerCookie);
    expect(res.status).toBe(403);
    expect((await readJson(res)).error.code).toBe('workspace_creation_disabled');
    expect(await workspaceCount(app)).toBe(1);
  });

  it("the registry's creation primitive refuses a second workspace too (a tool's own creation flow)", async () => {
    const ownerId = (await me(app, { cookie: ownerCookie })).user.id as string;
    await expect(app.registry.workspaces.create('Through the registry', ownerId)).rejects.toMatchObject({
      code: 'workspace_creation_disabled'
    });
    expect(await workspaceCount(app)).toBe(1);
  });

  it('a person enters by an invitation to the one workspace, and is offered nothing more', async () => {
    const invite = await app.app.request(
      '/api/v1/invitations',
      post({ email: INVITEE.email, role: 'member' }, { cookie: ownerCookie })
    );
    expect(invite.status).toBe(201);
    const invitation = await readJson(invite);
    const token = (invitation.acceptUrl as string).split('/invite/')[1]!;
    const accepted = await app.app.request(
      '/api/v1/invitations/accept',
      post({ token, name: INVITEE.name, password: INVITEE.password })
    );
    expect(accepted.status).toBe(200);
    expect((await readJson(accepted)).workspaceId).toBe(workspaceId);

    const cookie = await signIn(app, INVITEE);
    const body = await me(app, { cookie });
    expect(body).toMatchObject({
      workspaceMode: 'single',
      canCreateWorkspace: false,
      activeWorkspaceId: workspaceId
    });
    expect(body.workspaces).toHaveLength(1);
    expect((await createWorkspace(app, cookie)).status).toBe(403);
  });

  it('a removed member stays out: signed in, they reach no workspace and may create none', async () => {
    const member = await app.db.pool.query<{ id: string }>(
      `SELECT m.id FROM workspace_members m JOIN "user" u ON u.id = m.user_id WHERE u.email = $1`,
      [INVITEE.email]
    );
    const removed = await app.app.request(
      `/api/v1/members/${member.rows[0]!.id}/remove`,
      post({}, { cookie: ownerCookie })
    );
    expect(removed.status).toBe(200);

    const cookie = await signIn(app, INVITEE);
    const body = await me(app, { cookie });
    expect(body).toMatchObject({
      workspace: null,
      workspaces: [],
      workspaceMode: 'single',
      canCreateWorkspace: false
    });
    expect((await createWorkspace(app, cookie)).status).toBe(401);
    expect(
      (await app.app.request(host.probeRoute, { headers: { cookie, 'x-forwarded-for': nextIp() } })).status
    ).toBe(401);
    expect(await workspaceCount(app)).toBe(1);
  });

  it('back to multi, creation goes through again with nothing to undo', async () => {
    await stop(app);
    const multi = await boot(url);
    const cookie = await signIn(multi, OWNER);
    const body = await me(multi, { cookie });
    expect(body).toMatchObject({ workspaceMode: 'multi', canCreateWorkspace: true });
    const created = await createWorkspace(multi, cookie, 'Second, in multi');
    expect(created.status).toBe(201);
    expect(await workspaceCount(multi)).toBe(2);
  });

  it('a boot in single mode on an instance holding two workspaces is refused, naming the count and the ways out', async () => {
    await expectBootRefusal(
      createTestApp(url, SINGLE),
      /WORKSPACE_MODE=single but this instance holds 2 workspaces\. Set WORKSPACE_MODE=multi, or remove workspaces until one remains/
    );
  });
});

describe('WORKSPACE_MODE unset (multi)', () => {
  it('/me says multi, and creation is as before', async () => {
    const app = await boot(await createDatabase(container, 'ws_multi'));
    await setup(app);
    const cookie = await signIn(app, OWNER);
    expect(await me(app, { cookie })).toMatchObject({ workspaceMode: 'multi', canCreateWorkspace: true });
    expect((await createWorkspace(app, cookie)).status).toBe(201);
    const ownerId = (await me(app, { cookie })).user.id as string;
    await app.registry.workspaces.create('Through the registry', ownerId);
    expect(await workspaceCount(app)).toBe(3);
  });
});
