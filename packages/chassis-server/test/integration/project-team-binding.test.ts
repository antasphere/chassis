import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDatabase, createTestApp, readJson, startPostgres, type TestApp, host } from './helpers.js';
import { FakeHub, type FakeHubTeam, type HubUserFixture } from '@antasphere/chassis-server/testing';
import { bindWorkspaceProjects, projectRole } from '@antasphere/chassis-server/projects';
import * as sso from './sso-helpers.js';

/**
 * A project binds to its PROJECT TEAM by itself (chassis 2.3.0,
 * `projects/binding.ts`). In a workspace the hub manages, the hub's teams
 * carry a kind and, for a project's team, the project's key; the reconcile
 * mirrors both, and a project whose slug is that key is bound to the team:
 * one managed entry at the role the tool declares, nobody's to edit, written
 * again at every pass. Being seated in a project's team is then reading the
 * project here, with no grant written in the tool.
 *
 * Pinned here, each on the rows and on the wire:
 *  - the bind at the pass and at a slug write, and what a seated person, an
 *    unseated one and a guest read through it;
 *  - the managed entry: refused to a hand edit and a removal, put back;
 *  - the slug of a bound project is the hub's: it follows a rename by the
 *    team's id, through a conflict and through two teams exchanging keys;
 *  - a retired team unbinds and leaves the project, its slug and its people's
 *    own entries;
 *  - who writes a slug by hand in a hub-managed workspace;
 *  - `ensure`: found, created on demand for who sits in the team, refused to
 *    who does not, one project for two callers at once;
 *  - a hub that sends no kind binds nothing and unbinds nothing;
 *  - a tool that declares `false` binds nothing; a guard may refuse;
 *  - a self-hosted instance has slugs and no binding.
 *
 * Every app below boots with its own `projectTeams` through the boot's test
 * seam, so the suite proves each declaration on whatever host runs it.
 */

const OWNER = { email: 'owner@binding.test', name: 'Op Owner', password: 'op-owner-password-binding-1' };

const ORG = '23230000-aaaa-4bbb-8ccc-000000000001';
const ORG_OLD = '23230000-aaaa-4bbb-8ccc-000000000002';
const ORG_OFF = '23230000-aaaa-4bbb-8ccc-000000000003';
const ORG_GUARD = '23230000-aaaa-4bbb-8ccc-000000000004';
const ORG_ONE = '23230000-aaaa-4bbb-8ccc-000000000005';
const ORG_TWO = '23230000-aaaa-4bbb-8ccc-000000000006';

const team = (n: number) => `23230000-dddd-4eee-8fff-${String(n).padStart(12, '0')}`;
/** A project's team, as the hub serves it: kind, key, and the slug the hub derives from the key. */
const projectTeam = (n: number, key: string, name = `Project ${key}`): FakeHubTeam => ({
  id: team(n),
  slug: `project-${key}`,
  name,
  kind: 'project',
  projectKey: key
});
/** An ordinary team the hub says is one. */
const plainTeam = (n: number, slug: string): FakeHubTeam => ({
  id: team(n),
  slug,
  name: slug,
  kind: 'team',
  projectKey: null
});

const DIALS = {
  reconcileTtlMs: 120,
  reconcileStaleMaxMs: 60_000,
  retryMs: 250,
  orgsTimeoutMs: 400,
  tokenTimeoutMs: 2_000,
  orgTeamsTtlMs: 1_000,
  orgTeamsEnsureFloorMs: 100
};
let clock = Date.now();
const now = () => clock;
/** Let the person's reconcile cache AND the org's team list expire: the next request runs a whole pass. */
const expire = () => {
  clock += DIALS.orgTeamsTtlMs + DIALS.reconcileTtlMs + DIALS.retryMs + 100;
};

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
/** The main app: binds at editor and creates on demand. */
let app: TestApp;

const cloudEnv = (secret: string) => ({
  EDITION: 'cloud',
  HUB_ISSUER_URL: hub.issuer,
  HUB_CLIENT_ID: host.hubClientId,
  HUB_CLIENT_SECRET: secret
});

async function setup(target: TestApp, name: string): Promise<void> {
  const res = await target.app.request(
    '/api/v1/setup',
    sso.json({ setupToken: 'integration-test-setup-token', instanceName: name, owner: OWNER })
  );
  expect(res.status).toBe(201);
}

beforeAll(async () => {
  [container, hub] = await Promise.all([startPostgres(), FakeHub.start({ clientId: host.hubClientId })]);
  app = await createTestApp(
    await createDatabase(container, 'binding_main'),
    cloudEnv('integration-test-hub-secret-binding'),
    {
      hubDials: DIALS,
      hubNow: now,
      // One key the main app's guard refuses, for the ensure that must leave nothing.
      projectTeams: { createOnDemand: true, guard: (candidate) => candidate.slug !== 'vetoed' }
    }
  );
  await setup(app, 'Binding');
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await Promise.all([container?.stop(), hub?.stop()]);
});

/** One person of one organization at the hub, and how they call the tool. */
interface Person {
  fixture: HubUserFixture;
  cookie: string;
}
const person = (sub: string, org: string, role: 'owner' | 'admin' | 'member'): Person => ({
  fixture: {
    sub,
    email: `${sub}@binding.test`,
    name: sub,
    workspaceId: org,
    role,
    workspaceName: `Org ${org.slice(-1)}`
  },
  cookie: ''
});

/** What the hub says of one person in one org: their role and their own teams. */
function seat(p: Person, teams: FakeHubTeam[]): void {
  hub.setUserOrg(p.fixture.sub, p.fixture.workspaceId, {
    name: p.fixture.workspaceName ?? 'Org',
    role: p.fixture.role ?? 'member',
    teams
  });
}

async function workspaceIdOf(target: TestApp, org: string): Promise<string> {
  const { rows } = await target.db.pool.query(`SELECT id FROM workspaces WHERE central_account_id = $1`, [
    org
  ]);
  expect(rows).toHaveLength(1);
  return rows[0].id as string;
}

/** A request as a person, in their organization's workspace. */
function call(target: TestApp, p: Person, workspaceId: string) {
  return (path: string, init: { method?: string; body?: unknown } = {}) =>
    target.app.request(`/api/v1${path}`, {
      method: init.method ?? 'GET',
      headers: {
        cookie: p.cookie,
        'x-workspace-id': workspaceId,
        'content-type': 'application/json',
        'x-forwarded-for': sso.nextIp()
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
    });
}

/** A whole pass for this person: both windows expired, then any authenticated read. */
async function pass(target: TestApp, p: Person): Promise<void> {
  expire();
  const res = await target.app.request('/api/v1/me', { headers: { cookie: p.cookie } });
  expect(res.status).toBe(200);
}

interface ProjectRowView {
  id: string;
  slug: string | null;
  hub_team_id: string | null;
}
async function projectRow(target: TestApp, id: string): Promise<ProjectRowView> {
  const { rows } = await target.db.pool.query(`SELECT id, slug, hub_team_id FROM projects WHERE id = $1`, [
    id
  ]);
  expect(rows).toHaveLength(1);
  return rows[0] as ProjectRowView;
}

/** The team entries of a project, as rows: the team's hub id and the role. */
async function entriesOf(target: TestApp, projectId: string) {
  const { rows } = await target.db.pool.query(
    `SELECT pt.id, pt.role, t.hub_team_id FROM project_teams pt
       JOIN workspace_teams t ON t.id = pt.team_id
      WHERE pt.project_id = $1 ORDER BY t.hub_team_id`,
    [projectId]
  );
  return rows as Array<{ id: string; role: string; hub_team_id: string }>;
}

async function personGrants(target: TestApp, projectId: string): Promise<string[]> {
  const { rows } = await target.db.pool.query(
    `SELECT u.email FROM project_members pm
       JOIN workspace_members wm ON wm.id = pm.member_id
       JOIN "user" u ON u.id = wm.user_id
      WHERE pm.project_id = $1 ORDER BY u.email`,
    [projectId]
  );
  return rows.map((r) => r.email as string);
}

describe('a project binds to the project team whose key is its slug', () => {
  const olga = person('olga-owner', ORG, 'owner');
  const mia = person('mia-seated', ORG, 'member');
  const ned = person('ned-unseated', ORG, 'member');
  const WAT = projectTeam(1, 'wat', 'WAT');
  const DESIGN = plainTeam(2, 'design');
  let ws = '';
  let asOlga: ReturnType<typeof call>;
  let asMia: ReturnType<typeof call>;
  let asNed: ReturnType<typeof call>;
  let watId = '';

  it('a slug written before the team exists binds nothing; the unseated and the seated alike read nothing yet', async () => {
    hub.setOrgTeams(ORG, [DESIGN]);
    seat(olga, []);
    seat(mia, [DESIGN]);
    seat(ned, []);
    olga.cookie = await sso.ssoLogin(app, hub, olga.fixture);
    mia.cookie = await sso.ssoLogin(app, hub, mia.fixture);
    ned.cookie = await sso.ssoLogin(app, hub, ned.fixture);
    ws = await workspaceIdOf(app, ORG);
    asOlga = call(app, olga, ws);
    asMia = call(app, mia, ws);
    asNed = call(app, ned, ws);

    const created = await asOlga('/projects', { method: 'POST', body: { name: 'WAT', slug: 'wat' } });
    expect(created.status).toBe(201);
    const body = await readJson(created);
    expect(body).toMatchObject({ slug: 'wat', hubTeamId: null, myRole: 'manager' });
    watId = body.id as string;

    expect((await asMia('/projects/wat')).status).toBe(404);
    expect((await asNed('/projects/wat')).status).toBe(404);
    expect(await entriesOf(app, watId)).toEqual([]);
  });

  it('the project team appears at the hub: the project binds at the seated person’s own pass, and she reads it as an editor with no grant written', async () => {
    hub.setOrgTeams(ORG, [DESIGN, WAT]);
    seat(mia, [DESIGN, WAT]);
    await pass(app, mia);

    expect(await projectRow(app, watId)).toMatchObject({ slug: 'wat', hub_team_id: WAT.id });
    expect(await entriesOf(app, watId)).toEqual([
      { id: expect.any(String), role: 'editor', hub_team_id: WAT.id }
    ]);

    const read = await asMia('/projects/wat');
    expect(read.status).toBe(200);
    expect(await readJson(read)).toMatchObject({
      id: watId,
      slug: 'wat',
      hubTeamId: WAT.id,
      myRole: 'editor'
    });
    // By id too: the same project, the same answer.
    expect((await asMia(`/projects/${watId}`)).status).toBe(200);
    // Nothing was granted to her by name: the only person entry is the creator's.
    expect(await personGrants(app, watId)).toEqual([olga.fixture.email]);
  });

  it('a person of the organization who is not seated reads nothing, by slug or by id', async () => {
    await pass(app, ned);
    expect((await asNed('/projects/wat')).status).toBe(404);
    expect((await asNed(`/projects/${watId}`)).status).toBe(404);
    const list = await readJson(await asNed('/projects'));
    expect(list.projects).toEqual([]);
  });

  it('the bind is audited as the system’s own, once', async () => {
    const { rows } = await app.db.pool.query(
      `SELECT actor_user_id, actor_via, metadata FROM audit_log
        WHERE resource_id = $1 AND action = 'project.team_bind'`,
      [watId]
    );
    expect(rows).toEqual([
      {
        actor_user_id: null,
        actor_via: 'system',
        metadata: { reason: 'hub_reconcile', slug: 'wat', hubTeamId: WAT.id, role: 'editor' }
      }
    ]);
  });

  it('the members list marks the entry managed, and an entry a manager added is not', async () => {
    const design = await app.db.pool.query(`SELECT id FROM workspace_teams WHERE hub_team_id = $1`, [
      DESIGN.id
    ]);
    const added = await asOlga(`/projects/wat/members`, {
      method: 'POST',
      body: { teamId: design.rows[0].id, role: 'viewer' }
    });
    expect(added.status).toBe(201);
    expect(await readJson(added)).toMatchObject({ kind: 'team', managed: false, role: 'viewer' });

    const list = await readJson(await asOlga('/projects/wat/members'));
    const teams = (list.members as Array<Record<string, unknown>>).filter((m) => m.kind === 'team');
    expect(teams.map((m) => [m.hubTeamId, m.managed, m.role]).sort()).toEqual(
      [
        [DESIGN.id, false, 'viewer'],
        [WAT.id, true, 'editor']
      ].sort()
    );
  });

  it('the managed entry is refused to a role change and to a removal, by a manager and by an owner alike, with the hub’s address', async () => {
    const wat = await app.db.pool.query(`SELECT id FROM workspace_teams WHERE hub_team_id = $1`, [WAT.id]);
    const teamId = wat.rows[0].id as string;
    const role = await asOlga(`/projects/wat/teams/${teamId}`, {
      method: 'PATCH',
      body: { role: 'manager' }
    });
    expect(role.status).toBe(403);
    const refusal = await readJson(role);
    expect(refusal.error.code).toBe('managed_by_hub');
    expect(refusal.error.details).toEqual({ manageUrl: hub.issuer });
    const removed = await asOlga(`/projects/wat/teams/${teamId}`, { method: 'DELETE' });
    expect(removed.status).toBe(403);
    expect((await readJson(removed)).error.code).toBe('managed_by_hub');
    expect(await entriesOf(app, watId)).toContainEqual({
      id: expect.any(String),
      role: 'editor',
      hub_team_id: WAT.id
    });

    // The entry a manager added by hand stays hers to change and to remove.
    const design = await app.db.pool.query(`SELECT id FROM workspace_teams WHERE hub_team_id = $1`, [
      DESIGN.id
    ]);
    const own = await asOlga(`/projects/wat/teams/${design.rows[0].id}`, { method: 'DELETE' });
    expect(own.status).toBe(200);
  });

  it('an entry changed or deleted behind the routes is put back at the next pass, at the declared role', async () => {
    await app.db.pool.query(
      `UPDATE project_teams SET role = 'manager' WHERE project_id = $1 AND team_id IN
         (SELECT id FROM workspace_teams WHERE hub_team_id = $2)`,
      [watId, WAT.id]
    );
    await pass(app, mia);
    expect(await entriesOf(app, watId)).toEqual([
      { id: expect.any(String), role: 'editor', hub_team_id: WAT.id }
    ]);

    await app.db.pool.query(`DELETE FROM project_teams WHERE project_id = $1`, [watId]);
    expect((await asMia('/projects/wat')).status).toBe(404);
    await pass(app, mia);
    expect(await entriesOf(app, watId)).toEqual([
      { id: expect.any(String), role: 'editor', hub_team_id: WAT.id }
    ]);
    expect((await asMia('/projects/wat')).status).toBe(200);
  });

  it('the slug of a bound project is the hub’s: a hand change and a removal answer managed_by_hub, the same slug sent again does not', async () => {
    const change = await asOlga('/projects/wat', { method: 'PATCH', body: { slug: 'wat-renamed' } });
    expect(change.status).toBe(403);
    expect((await readJson(change)).error.code).toBe('managed_by_hub');
    const clear = await asOlga('/projects/wat', { method: 'PATCH', body: { slug: null } });
    expect(clear.status).toBe(403);
    expect((await readJson(clear)).error.code).toBe('managed_by_hub');
    expect(await projectRow(app, watId)).toMatchObject({ slug: 'wat', hub_team_id: WAT.id });

    const same = await asOlga('/projects/wat', {
      method: 'PATCH',
      body: { slug: 'wat', name: 'WAT project' }
    });
    expect(same.status).toBe(200);
    expect(await readJson(same)).toMatchObject({ slug: 'wat', name: 'WAT project', hubTeamId: WAT.id });
  });

  it('a seat removed at the hub is felt at the person’s next pass; seated again, she reads again', async () => {
    seat(mia, [DESIGN]);
    await pass(app, mia);
    expect((await asMia('/projects/wat')).status).toBe(404);
    seat(mia, [DESIGN, WAT]);
    await pass(app, mia);
    expect((await asMia('/projects/wat')).status).toBe(200);
  });

  it('a guest membership seated in the bound team holds nothing through it', async () => {
    const { rows: users } = await app.db.pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ('guest-binding', 'Guest', 'guest@binding.test', true, now(), now()) RETURNING id`
    );
    const { rows: members } = await app.db.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, origin, is_active)
       VALUES ($1, $2, 'member', 'guest', true) RETURNING id`,
      [ws, users[0].id]
    );
    await app.db.pool.query(
      `INSERT INTO workspace_team_members (team_id, member_id)
       SELECT id, $2 FROM workspace_teams WHERE hub_team_id = $1`,
      [WAT.id, members[0].id]
    );
    // Even read as a member would be: the row the seat rides on is a guest's.
    const asMember = {
      userId: users[0].id as string,
      workspaceId: ws,
      role: 'member',
      origin: 'hub'
    } as const;
    expect(await projectRole(app.db.db, asMember, watId)).toBeNull();
    const asGuest = { ...asMember, origin: 'guest' } as const;
    expect(await projectRole(app.db.db, asGuest, watId)).toBeNull();
    // The control: the same seat on a real membership reads as an editor.
    const { rows: miaRow } = await app.db.pool.query(`SELECT id FROM "user" WHERE email = $1`, [
      mia.fixture.email
    ]);
    expect(await projectRole(app.db.db, { ...asMember, userId: miaRow[0].id as string }, watId)).toBe(
      'editor'
    );
  });

  it('a slug written while its team is already mirrored binds in the same request, on create and on update', async () => {
    const BETA = projectTeam(3, 'beta');
    const GAMMA = projectTeam(4, 'gamma');
    hub.setOrgTeams(ORG, [DESIGN, WAT, BETA, GAMMA]);
    await pass(app, olga);

    const created = await asOlga('/projects', { method: 'POST', body: { name: 'Beta', slug: 'beta' } });
    expect(created.status).toBe(201);
    const beta = await readJson(created);
    expect(beta).toMatchObject({ slug: 'beta', hubTeamId: BETA.id });
    expect(await entriesOf(app, beta.id as string)).toEqual([
      { id: expect.any(String), role: 'editor', hub_team_id: BETA.id }
    ]);

    const plain = await readJson(await asOlga('/projects', { method: 'POST', body: { name: 'Gamma' } }));
    expect(plain).toMatchObject({ slug: null, hubTeamId: null });
    const named = await asOlga(`/projects/${plain.id}`, { method: 'PATCH', body: { slug: 'gamma' } });
    expect(named.status).toBe(200);
    expect(await readJson(named)).toMatchObject({ slug: 'gamma', hubTeamId: GAMMA.id });
  });

  it('a slug is unique in its workspace (409 slug_taken), never shaped like an id (400), and free again once removed', async () => {
    const taken = await asOlga('/projects', { method: 'POST', body: { name: 'Again', slug: 'wat' } });
    expect(taken.status).toBe(409);
    expect((await readJson(taken)).error.code).toBe('slug_taken');

    const uuidShaped = await asOlga('/projects', {
      method: 'POST',
      body: { name: 'Id-shaped', slug: '23230000-aaaa-4bbb-8ccc-0000000000ff' }
    });
    expect(uuidShaped.status).toBe(400);
    for (const bad of ['Wat', 'wat_x', '-wat', 'wat-', 'a--b', '']) {
      const res = await asOlga('/projects', { method: 'POST', body: { name: 'Bad', slug: bad } });
      expect(res.status, bad).toBe(400);
    }

    const local = await asOlga('/projects', { method: 'POST', body: { name: 'Local', slug: 'local-one' } });
    expect(local.status).toBe(201);
    const other = await readJson(await asOlga('/projects', { method: 'POST', body: { name: 'Other' } }));
    const clash = await asOlga(`/projects/${other.id}`, { method: 'PATCH', body: { slug: 'local-one' } });
    expect(clash.status).toBe(409);
    expect((await readJson(clash)).error.code).toBe('slug_taken');
    const cleared = await asOlga('/projects/local-one', { method: 'PATCH', body: { slug: null } });
    expect(cleared.status).toBe(200);
    expect((await readJson(cleared)).slug).toBeNull();
    expect((await asOlga('/projects/local-one')).status).toBe(404);
    const reused = await asOlga(`/projects/${other.id}`, { method: 'PATCH', body: { slug: 'local-one' } });
    expect(reused.status).toBe(200);
  });

  it('in a hub-managed workspace a member writes no slug by hand (slug_restricted), on create and on update; an owner does', async () => {
    const create = await asNed('/projects', { method: 'POST', body: { name: 'Squat', slug: 'delta' } });
    expect(create.status).toBe(403);
    expect((await readJson(create)).error.code).toBe('slug_restricted');
    const { rows } = await app.db.pool.query(`SELECT id FROM projects WHERE slug = 'delta'`);
    expect(rows).toEqual([]);

    // Without a slug the project is his, as before.
    const own = await asNed('/projects', { method: 'POST', body: { name: 'Ned’s own' } });
    expect(own.status).toBe(201);
    const ownId = (await readJson(own)).id as string;
    const update = await asNed(`/projects/${ownId}`, { method: 'PATCH', body: { slug: 'delta' } });
    expect(update.status).toBe(403);
    expect((await readJson(update)).error.code).toBe('slug_restricted');
    // The rest of the patch is still his to make.
    expect((await asNed(`/projects/${ownId}`, { method: 'PATCH', body: { name: 'Ned’s' } })).status).toBe(
      200
    );
    // An owner names it.
    const byOwner = await asOlga(`/projects/${ownId}`, { method: 'PATCH', body: { slug: 'neds' } });
    expect(byOwner.status).toBe(200);
    // And once named, a manager who is no admin may still remove the name.
    expect((await asNed('/projects/neds', { method: 'PATCH', body: { slug: null } })).status).toBe(200);
  });

  describe('a rename at the hub', () => {
    it('the bound project’s slug follows its team’s new key, on the same team and the same entry', async () => {
      const before = await entriesOf(app, watId);
      const WAT2: FakeHubTeam = { ...WAT, slug: 'project-watson', projectKey: 'watson', name: 'Watson' };
      hub.setOrgTeams(ORG, [DESIGN, WAT2, projectTeam(3, 'beta'), projectTeam(4, 'gamma')]);
      seat(mia, [DESIGN, WAT2]);
      await pass(app, mia);

      expect(await projectRow(app, watId)).toMatchObject({ slug: 'watson', hub_team_id: WAT.id });
      expect(await entriesOf(app, watId)).toEqual(before);
      expect((await asMia('/projects/watson')).status).toBe(200);
      expect((await asMia('/projects/wat')).status).toBe(404);
      const { rows } = await app.db.pool.query(
        `SELECT metadata FROM audit_log WHERE resource_id = $1 AND action = 'project.slug_follow'`,
        [watId]
      );
      expect(rows.map((r) => r.metadata)).toEqual([{ reason: 'hub_reconcile', from: 'wat', to: 'watson' }]);
    });

    it('a new key another project already holds: the binding stands, the slug waits, and follows once the name is given up', async () => {
      const squatter = await readJson(
        await asOlga('/projects', { method: 'POST', body: { name: 'Holder', slug: 'holmes' } })
      );
      const WAT3: FakeHubTeam = { ...WAT, slug: 'project-holmes', projectKey: 'holmes', name: 'Holmes' };
      hub.setOrgTeams(ORG, [DESIGN, WAT3, projectTeam(3, 'beta'), projectTeam(4, 'gamma')]);
      seat(mia, [DESIGN, WAT3]);
      await pass(app, mia);

      // Bound by id: the seated person still reads it, under the slug it kept.
      expect(await projectRow(app, watId)).toMatchObject({ slug: 'watson', hub_team_id: WAT.id });
      expect((await asMia('/projects/watson')).status).toBe(200);
      // The holder is not bound to a team that is another project's.
      expect(await projectRow(app, squatter.id as string)).toMatchObject({
        slug: 'holmes',
        hub_team_id: null
      });

      const freed = await asOlga('/projects/holmes', { method: 'PATCH', body: { slug: null } });
      expect(freed.status).toBe(200);
      await pass(app, mia);
      expect(await projectRow(app, watId)).toMatchObject({ slug: 'holmes', hub_team_id: WAT.id });
      expect((await asMia('/projects/holmes')).status).toBe(200);
    });

    it('two teams that exchanged their keys in one read: both projects follow', async () => {
      const beta = await app.db.pool.query(`SELECT id FROM projects WHERE slug = 'beta'`);
      const gamma = await app.db.pool.query(`SELECT id FROM projects WHERE slug = 'gamma'`);
      const betaId = beta.rows[0].id as string;
      const gammaId = gamma.rows[0].id as string;
      const WAT3: FakeHubTeam = { ...WAT, slug: 'project-holmes', projectKey: 'holmes', name: 'Holmes' };
      hub.setOrgTeams(ORG, [
        DESIGN,
        WAT3,
        { ...projectTeam(3, 'gamma'), id: team(3) },
        { ...projectTeam(4, 'beta'), id: team(4) }
      ]);
      await pass(app, olga);
      expect(await projectRow(app, betaId)).toMatchObject({ slug: 'gamma', hub_team_id: team(3) });
      expect(await projectRow(app, gammaId)).toMatchObject({ slug: 'beta', hub_team_id: team(4) });
    });
  });

  describe('a team retired at the hub', () => {
    it('unbinds its project and drops the managed entry; the project, its slug and its people’s own entries stay', async () => {
      hub.setOrgTeams(ORG, [DESIGN, projectTeam(3, 'gamma'), projectTeam(4, 'beta')]);
      seat(mia, [DESIGN]);
      await pass(app, mia);

      expect(await projectRow(app, watId)).toMatchObject({ slug: 'holmes', hub_team_id: null });
      expect(await entriesOf(app, watId)).toEqual([]);
      expect(await personGrants(app, watId)).toEqual([olga.fixture.email]);
      expect((await asMia('/projects/holmes')).status).toBe(404);
      const owner = await asOlga('/projects/holmes');
      expect(owner.status).toBe(200);
      expect(await readJson(owner)).toMatchObject({ slug: 'holmes', hubTeamId: null, name: 'WAT project' });
      const { rows } = await app.db.pool.query(
        `SELECT metadata FROM audit_log WHERE resource_id = $1 AND action = 'project.team_unbind'`,
        [watId]
      );
      expect(rows.map((r) => r.metadata)).toEqual([{ reason: 'hub_reconcile', hubTeamId: WAT.id }]);
      // Unbound, the slug is the project's own again: a manager changes it.
      expect((await asOlga('/projects/holmes', { method: 'PATCH', body: { slug: 'holmes' } })).status).toBe(
        200
      );
    });

    it('a new team of the same key binds the same project again', async () => {
      const AGAIN = projectTeam(9, 'holmes', 'Holmes again');
      hub.setOrgTeams(ORG, [DESIGN, AGAIN, projectTeam(3, 'gamma'), projectTeam(4, 'beta')]);
      seat(mia, [DESIGN, AGAIN]);
      await pass(app, mia);
      expect(await projectRow(app, watId)).toMatchObject({ slug: 'holmes', hub_team_id: AGAIN.id });
      expect((await asMia('/projects/holmes')).status).toBe(200);
    });

    it('a team the hub now calls an ordinary one unbinds its project too, and its entry goes', async () => {
      const ORDINARY: FakeHubTeam = {
        id: team(9),
        slug: 'holmes-club',
        name: 'Holmes club',
        kind: 'team',
        projectKey: null
      };
      hub.setOrgTeams(ORG, [DESIGN, ORDINARY, projectTeam(3, 'gamma'), projectTeam(4, 'beta')]);
      seat(mia, [DESIGN, ORDINARY]);
      await pass(app, mia);
      expect(await projectRow(app, watId)).toMatchObject({ slug: 'holmes', hub_team_id: null });
      expect(await entriesOf(app, watId)).toEqual([]);
      expect((await asMia('/projects/holmes')).status).toBe(404);
    });
  });

  describe('ensure', () => {
    const EPS = projectTeam(20, 'epsilon', 'Epsilon');
    const ZETA = projectTeam(21, 'zeta', 'Zeta');
    const ALL = () => [DESIGN, projectTeam(3, 'gamma'), projectTeam(4, 'beta'), EPS, ZETA];

    it('a project already there is answered as it is, to who reads it; to who does not, 404', async () => {
      const found = await asOlga('/projects/ensure', { method: 'POST', body: { slug: 'gamma' } });
      expect(found.status).toBe(200);
      const body = await readJson(found);
      expect(body.created).toBe(false);
      expect(body.project).toMatchObject({ slug: 'gamma', hubTeamId: team(3) });
      const hidden = await asNed('/projects/ensure', { method: 'POST', body: { slug: 'gamma' } });
      expect(hidden.status).toBe(404);
    });

    it('a seated person’s ensure creates the missing project, bound, named after its team, with no personal grant', async () => {
      hub.setOrgTeams(ORG, ALL());
      seat(mia, [DESIGN, EPS]);
      await pass(app, mia);

      const res = await asMia('/projects/ensure', { method: 'POST', body: { slug: 'epsilon' } });
      expect(res.status).toBe(201);
      const body = await readJson(res);
      expect(body.created).toBe(true);
      expect(body.project).toMatchObject({
        slug: 'epsilon',
        name: 'Epsilon',
        hubTeamId: EPS.id,
        myRole: 'editor'
      });
      const id = body.project.id as string;
      expect(await personGrants(app, id)).toEqual([]);
      expect(await entriesOf(app, id)).toEqual([
        { id: expect.any(String), role: 'editor', hub_team_id: EPS.id }
      ]);

      const again = await asMia('/projects/ensure', { method: 'POST', body: { slug: 'epsilon' } });
      expect(again.status).toBe(200);
      expect(await readJson(again)).toMatchObject({ created: false, project: { id } });
      const { rows } = await app.db.pool.query(`SELECT id FROM projects WHERE slug = 'epsilon'`);
      expect(rows).toHaveLength(1);
    });

    it('a person who is not seated creates nothing and learns nothing: 404, and no project is left', async () => {
      const res = await asNed('/projects/ensure', { method: 'POST', body: { slug: 'zeta' } });
      expect(res.status).toBe(404);
      const { rows } = await app.db.pool.query(`SELECT id FROM projects WHERE slug = 'zeta'`);
      expect(rows).toEqual([]);
    });

    it('a slug no project team carries creates nothing, for an owner either', async () => {
      const res = await asOlga('/projects/ensure', { method: 'POST', body: { slug: 'no-such-team' } });
      expect(res.status).toBe(404);
      // Nor does an ordinary team's slug: only a project team's key names a project.
      const plain = await asOlga('/projects/ensure', { method: 'POST', body: { slug: 'design' } });
      expect(plain.status).toBe(404);
    });

    it('an owner who is not seated may create it; two callers at once make one project', async () => {
      const [a, b] = await Promise.all([
        asOlga('/projects/ensure', { method: 'POST', body: { slug: 'zeta' } }),
        asOlga('/projects/ensure', { method: 'POST', body: { slug: 'zeta' } })
      ]);
      const bodies = [await readJson(a), await readJson(b)];
      expect([a.status, b.status].sort()).toEqual([200, 201]);
      expect(bodies[0].project.id).toBe(bodies[1].project.id);
      expect(bodies.map((x) => x.created).sort()).toEqual([false, true]);
      const { rows } = await app.db.pool.query(`SELECT hub_team_id FROM projects WHERE slug = 'zeta'`);
      expect(rows).toEqual([{ hub_team_id: ZETA.id }]);
    });

    it('a project team made at the hub a moment ago is mirrored by ensure’s own second look', async () => {
      const ivy = person('ivy-second-look', ORG, 'member');
      seat(ivy, [DESIGN]);
      ivy.cookie = await sso.ssoLogin(app, hub, ivy.fixture);
      const asIvy = call(app, ivy, ws);
      // Her pass is fresh (the login). The team and her seat are made now, inside every window.
      const ETA = projectTeam(22, 'eta', 'Eta');
      hub.setOrgTeams(ORG, [...ALL(), ETA]);
      seat(ivy, [DESIGN, ETA]);
      const res = await asIvy('/projects/ensure', { method: 'POST', body: { slug: 'eta' } });
      expect(res.status).toBe(201);
      expect((await readJson(res)).project).toMatchObject({
        slug: 'eta',
        hubTeamId: ETA.id,
        myRole: 'editor'
      });
    });

    it('a project team made a moment ago with nobody seated in it: an admin’s first ensure makes the project', async () => {
      const ada = person('ada-fresh-team', ORG, 'admin');
      seat(ada, []);
      // Her login reads the organization's whole team list: the mirror is full and its window fresh.
      ada.cookie = await sso.ssoLogin(app, hub, ada.fixture);
      const asAda = call(app, ada, ws);
      // The team is made now, at the hub only, and nobody sits in it: no
      // person's own seats will ever carry it to the tool.
      const THETA = projectTeam(23, 'theta', 'Theta');
      hub.setOrgTeams(ORG, [...ALL(), THETA]);
      // Past the floor of ensure's own read, far inside the list's ordinary window.
      clock += DIALS.orgTeamsEnsureFloorMs + 50;
      const res = await asAda('/projects/ensure', { method: 'POST', body: { slug: 'theta' } });
      expect(res.status).toBe(201);
      expect(await readJson(res)).toMatchObject({
        created: true,
        project: { slug: 'theta', name: 'Theta', hubTeamId: THETA.id }
      });
    });
  });
});

describe('a hub that sends no kind', () => {
  const ora = person('ora-old-hub', ORG_OLD, 'owner');
  const max = person('max-old-hub', ORG_OLD, 'member');
  /** A team as a hub that predates kinds serves it: named like a project's, saying nothing. */
  const SILENT: FakeHubTeam = { id: team(40), slug: 'project-legacy', name: 'Legacy' };

  it('binds nothing: a project of the matching slug stays unbound, the seated person reads nothing, every team is an ordinary one', async () => {
    hub.setOrgTeams(ORG_OLD, [SILENT]);
    seat(ora, []);
    seat(max, [SILENT]);
    ora.cookie = await sso.ssoLogin(app, hub, ora.fixture);
    max.cookie = await sso.ssoLogin(app, hub, max.fixture);
    const ws = await workspaceIdOf(app, ORG_OLD);
    const asOra = call(app, ora, ws);
    const asMax = call(app, max, ws);

    for (const slug of ['legacy', 'project-legacy']) {
      const created = await asOra('/projects', { method: 'POST', body: { name: slug, slug } });
      expect(created.status).toBe(201);
      expect(await readJson(created)).toMatchObject({ slug, hubTeamId: null });
    }
    await pass(app, max);
    expect((await asMax('/projects/legacy')).status).toBe(404);
    expect((await asMax('/projects/project-legacy')).status).toBe(404);
    const teams = await readJson(await asOra('/teams'));
    expect(teams.teams).toEqual([
      expect.objectContaining({ hubTeamId: SILENT.id, kind: 'team', projectKey: null })
    ]);
    // And nothing else of the tool is disturbed: the teams and the seats are mirrored as before.
    const { rows } = await app.db.pool.query(
      `SELECT count(*)::int AS n FROM workspace_team_members s JOIN workspace_teams t ON t.id = s.team_id
        WHERE t.hub_team_id = $1`,
      [SILENT.id]
    );
    expect(rows[0].n).toBe(1);
  });

  it('unbinds nothing: a project bound while the hub spoke stays bound through a pass where it is silent', async () => {
    const ws = await workspaceIdOf(app, ORG_OLD);
    const asOra = call(app, ora, ws);
    const asMax = call(app, max, ws);
    const SPOKEN: FakeHubTeam = { ...SILENT, kind: 'project', projectKey: 'legacy' };
    hub.setOrgTeams(ORG_OLD, [SPOKEN]);
    seat(max, [SPOKEN]);
    await pass(app, max);
    expect((await asMax('/projects/legacy')).status).toBe(200);

    // The hub is rolled back an hour: the same team, no kind.
    hub.setOrgTeams(ORG_OLD, [SILENT]);
    seat(max, [SILENT]);
    await pass(app, max);
    await pass(app, ora);
    const read = await asMax('/projects/legacy');
    expect(read.status).toBe(200);
    expect(await readJson(read)).toMatchObject({ slug: 'legacy', hubTeamId: SILENT.id, myRole: 'editor' });
    expect(await readJson(await asOra('/teams'))).toMatchObject({
      teams: [expect.objectContaining({ kind: 'project', projectKey: 'legacy' })]
    });
  });

  it('a project team whose key is no slug is read as an ordinary team and binds nothing', async () => {
    const ws = await workspaceIdOf(app, ORG_OLD);
    const asOra = call(app, ora, ws);
    const BAD: FakeHubTeam = {
      id: team(41),
      slug: 'project-Bad_Key',
      name: 'Bad',
      kind: 'project',
      projectKey: 'Bad_Key'
    };
    const ID_SHAPED: FakeHubTeam = {
      id: team(42),
      slug: 'project-x',
      name: 'X',
      kind: 'project',
      projectKey: team(42)
    };
    hub.setOrgTeams(ORG_OLD, [{ ...SILENT, kind: 'project', projectKey: 'legacy' }, BAD, ID_SHAPED]);
    await pass(app, ora);
    const teams = (await readJson(await asOra('/teams'))).teams as Array<Record<string, unknown>>;
    expect(teams.find((t) => t.hubTeamId === BAD.id)).toMatchObject({ kind: 'team', projectKey: null });
    expect(teams.find((t) => t.hubTeamId === ID_SHAPED.id)).toMatchObject({ kind: 'team', projectKey: null });
  });
});

describe('a tool that declares projectTeams: false', () => {
  let off: TestApp;
  const pia = person('pia-off', ORG_OFF, 'owner');
  const quin = person('quin-off', ORG_OFF, 'member');
  const KEY = projectTeam(50, 'offkey');

  beforeAll(async () => {
    off = await createTestApp(
      await createDatabase(container, 'binding_off'),
      cloudEnv('integration-test-hub-secret-binding-off'),
      { hubDials: DIALS, hubNow: now, projectTeams: false }
    );
    await setup(off, 'Binding off');
  }, 240_000);
  afterAll(async () => {
    await off?.stop();
  });

  it('binds nothing: the team is mirrored with its kind, the project of its key stays unbound, the seated person reads nothing', async () => {
    hub.setOrgTeams(ORG_OFF, [KEY]);
    seat(pia, []);
    seat(quin, [KEY]);
    pia.cookie = await sso.ssoLogin(off, hub, pia.fixture);
    quin.cookie = await sso.ssoLogin(off, hub, quin.fixture);
    const ws = await workspaceIdOf(off, ORG_OFF);
    const asPia = call(off, pia, ws);
    const asQuin = call(off, quin, ws);

    const created = await asPia('/projects', { method: 'POST', body: { name: 'Off', slug: 'offkey' } });
    expect(created.status).toBe(201);
    const id = (await readJson(created)).id as string;
    await pass(off, quin);
    await pass(off, pia);
    expect(await projectRow(off, id)).toMatchObject({ slug: 'offkey', hub_team_id: null });
    expect(await entriesOf(off, id)).toEqual([]);
    expect((await asQuin('/projects/offkey')).status).toBe(404);
    expect(await readJson(await asPia('/teams'))).toMatchObject({
      teams: [expect.objectContaining({ kind: 'project', projectKey: 'offkey' })]
    });

    // A slug is only a name here: a member writes one, and ensure creates nothing.
    const own = await asQuin('/projects', { method: 'POST', body: { name: 'Hers', slug: 'hers' } });
    expect(own.status).toBe(201);
    const ensure = await asQuin('/projects/ensure', { method: 'POST', body: { slug: 'another' } });
    expect(ensure.status).toBe(404);
    const found = await asQuin('/projects/ensure', { method: 'POST', body: { slug: 'hers' } });
    expect(found.status).toBe(200);

    // A name that is held: the refusal names the holder to who reads it, and to nobody else.
    const hers = await asQuin('/projects', { method: 'POST', body: { name: 'Twice', slug: 'hers' } });
    expect(hers.status).toBe(409);
    expect((await readJson(hers)).error).toMatchObject({
      code: 'slug_taken',
      details: { heldBy: { id: (await readJson(own)).id, name: 'Hers' } }
    });
    // Quin does not read Pia's project: she learns the name is held, and nothing about what holds it.
    const pias = await asQuin('/projects', { method: 'POST', body: { name: 'Mine', slug: 'offkey' } });
    expect(pias.status).toBe(409);
    const refusal = (await readJson(pias)).error;
    expect(refusal).toEqual({
      code: 'slug_taken',
      message: 'Another project of this workspace already uses that slug'
    });
  });
});

describe('a tool with a guard, a role of its own and no creation on demand', () => {
  let guarded: TestApp;
  const rae = person('rae-guard', ORG_GUARD, 'owner');
  const sam = person('sam-guard', ORG_GUARD, 'member');
  const YES = projectTeam(60, 'proven');
  const NO = projectTeam(61, 'unproven');
  const LATER = projectTeam(62, 'later');
  const RACY = projectTeam(63, 'racy');
  const ELSEWHERE = projectTeam(64, 'elsewhere');
  const READY = projectTeam(65, 'ready');
  /** What the guard answers for `ready`: a condition of the tool's own, false at first. */
  let readyOk = false;
  const asked: string[] = [];

  beforeAll(async () => {
    guarded = await createTestApp(
      await createDatabase(container, 'binding_guard'),
      cloudEnv('integration-test-hub-secret-binding-guard'),
      {
        hubDials: DIALS,
        hubNow: now,
        projectTeams: {
          role: 'viewer',
          guard: async (candidate) => {
            asked.push(candidate.slug);
            if (candidate.slug === 'racy') {
              // Another writer binds this project between the binding's read
              // and its write.
              await guarded.db.pool.query(`UPDATE projects SET hub_team_id = $1 WHERE id = $2`, [
                ELSEWHERE.id,
                candidate.projectId
              ]);
              return true;
            }
            if (candidate.slug === 'ready') return readyOk;
            return candidate.slug === 'proven' || candidate.slug === 'later';
          }
        }
      }
    );
    await setup(guarded, 'Binding guard');
  }, 240_000);
  afterAll(async () => {
    await guarded?.stop();
  });

  it('the guard is asked before a binding and may refuse it; an accepted one binds at the declared role', async () => {
    hub.setOrgTeams(ORG_GUARD, [YES, NO]);
    seat(rae, []);
    seat(sam, [YES, NO]);
    rae.cookie = await sso.ssoLogin(guarded, hub, rae.fixture);
    sam.cookie = await sso.ssoLogin(guarded, hub, sam.fixture);
    const ws = await workspaceIdOf(guarded, ORG_GUARD);
    const asRae = call(guarded, rae, ws);
    const asSam = call(guarded, sam, ws);

    const proven = await readJson(
      await asRae('/projects', { method: 'POST', body: { name: 'P', slug: 'proven' } })
    );
    const unproven = await readJson(
      await asRae('/projects', { method: 'POST', body: { name: 'U', slug: 'unproven' } })
    );
    expect(proven).toMatchObject({ hubTeamId: YES.id });
    expect(unproven).toMatchObject({ hubTeamId: null });
    expect(asked).toContain('proven');
    expect(asked).toContain('unproven');

    const read = await asSam('/projects/proven');
    expect(read.status).toBe(200);
    expect((await readJson(read)).myRole).toBe('viewer');
    expect((await asSam('/projects/unproven')).status).toBe(404);
    // Asked again at every pass, never bound while it says no.
    const before = asked.filter((s) => s === 'unproven').length;
    await pass(guarded, sam);
    expect(asked.filter((s) => s === 'unproven').length).toBeGreaterThan(before);
    expect(await projectRow(guarded, unproven.id as string)).toMatchObject({ hub_team_id: null });
  });

  it('without createOnDemand, ensure answers what exists and creates nothing', async () => {
    const ws = await workspaceIdOf(guarded, ORG_GUARD);
    const asSam = call(guarded, sam, ws);
    // `later` is a key the guard accepts and Sam is seated in its team: the
    // one thing that keeps the project from being created is the slot.
    hub.setOrgTeams(ORG_GUARD, [YES, NO, LATER]);
    seat(sam, [YES, NO, LATER]);
    await pass(guarded, sam);
    const missing = await asSam('/projects/ensure', { method: 'POST', body: { slug: 'later' } });
    expect(missing.status).toBe(404);
    const { rows } = await guarded.db.pool.query(`SELECT id FROM projects WHERE slug = 'later'`);
    expect(rows).toEqual([]);
    const found = await asSam('/projects/ensure', { method: 'POST', body: { slug: 'proven' } });
    expect(found.status).toBe(200);
  });

  it('a project bound by another writer since the read is left to that writer', async () => {
    const ws = await workspaceIdOf(guarded, ORG_GUARD);
    const asRae = call(guarded, rae, ws);
    // No team of that key yet: the project is created unbound, the guard not asked.
    const racy = await readJson(
      await asRae('/projects', { method: 'POST', body: { name: 'R', slug: 'racy' } })
    );
    expect(racy).toMatchObject({ hubTeamId: null });
    expect(asked).not.toContain('racy');

    hub.setOrgTeams(ORG_GUARD, [YES, NO, LATER, RACY, ELSEWHERE]);
    seat(sam, [YES, NO, LATER, RACY, ELSEWHERE]);
    await pass(guarded, sam);
    // The guard was asked, and while it answered the project was bound to
    // another team. The binding's write finds the project no longer unbound
    // and changes nothing.
    expect(asked).toContain('racy');
    expect(await projectRow(guarded, racy.id as string)).toMatchObject({ hub_team_id: ELSEWHERE.id });
  });

  it('ensure gives an existing unbound project its chance to bind before it answers', async () => {
    const ws = await workspaceIdOf(guarded, ORG_GUARD);
    const asRae = call(guarded, rae, ws);
    const asSam = call(guarded, sam, ws);
    const teams = [YES, NO, LATER, RACY, ELSEWHERE, READY];
    hub.setOrgTeams(ORG_GUARD, teams);
    seat(sam, teams);
    await pass(guarded, sam);
    // The team is mirrored and Sam sits in it; the guard still says no.
    const ready = await readJson(
      await asRae('/projects', { method: 'POST', body: { name: 'Y', slug: 'ready' } })
    );
    expect(ready).toMatchObject({ hubTeamId: null });
    const ensure = () => asSam('/projects/ensure', { method: 'POST', body: { slug: 'ready' } });
    expect((await ensure()).status).toBe(404);

    // The tool's own condition turns true, and no pass runs in between: this
    // tool creates nothing on demand, so ensure takes no second look at the
    // hub. Its own binding of the one project is what lets Sam in.
    readyOk = true;
    const res = await ensure();
    expect(res.status).toBe(200);
    expect(await readJson(res)).toMatchObject({
      created: false,
      project: { id: ready.id, slug: 'ready', hubTeamId: READY.id, myRole: 'viewer' }
    });
  });
});

describe('two workspaces of one instance, and writes that cross', () => {
  const una = person('una-one', ORG_ONE, 'owner');
  const tao = person('tao-two', ORG_TWO, 'owner');
  const tim = person('tim-two', ORG_TWO, 'member');
  const TWIN = projectTeam(70, 'twin');
  const VETOED = projectTeam(71, 'vetoed');
  let wsOne = '';
  let wsTwo = '';

  beforeAll(async () => {
    hub.setOrgTeams(ORG_ONE, []);
    hub.setOrgTeams(ORG_TWO, [TWIN, VETOED]);
    seat(una, []);
    seat(tao, []);
    seat(tim, [TWIN, VETOED]);
    una.cookie = await sso.ssoLogin(app, hub, una.fixture);
    tao.cookie = await sso.ssoLogin(app, hub, tao.fixture);
    tim.cookie = await sso.ssoLogin(app, hub, tim.fixture);
    wsOne = await workspaceIdOf(app, ORG_ONE);
    wsTwo = await workspaceIdOf(app, ORG_TWO);
  }, 120_000);

  it('a project team of another workspace is no candidate, and a slug names the project of its own workspace', async () => {
    const asUna = call(app, una, wsOne);
    const asTao = call(app, tao, wsTwo);
    // The team `twin` is the other organization's. Una's project of that slug binds to nothing.
    const mine = await readJson(
      await asUna('/projects', { method: 'POST', body: { name: 'Mine', slug: 'twin' } })
    );
    expect(mine).toMatchObject({ slug: 'twin', hubTeamId: null });
    // And the guard is never asked about it: the other workspace's team is not even proposed.
    const asked: string[] = [];
    const report = await bindWorkspaceProjects(app.db.db, wsOne, {
      role: 'editor',
      createOnDemand: false,
      guard: (candidate) => {
        asked.push(candidate.hubTeamId);
        return true;
      }
    });
    expect(asked).toEqual([]);
    expect(report).toMatchObject({ bound: [], refused: [] });
    expect(await projectRow(app, mine.id as string)).toMatchObject({ hub_team_id: null });

    // The same slug in the team's own workspace binds, and each reader gets their own project by it.
    const theirs = await readJson(
      await asTao('/projects', { method: 'POST', body: { name: 'Theirs', slug: 'twin' } })
    );
    expect(theirs).toMatchObject({ slug: 'twin', hubTeamId: TWIN.id });
    expect(theirs.id).not.toBe(mine.id);
    expect(await readJson(await asUna('/projects/twin'))).toMatchObject({ id: mine.id });
    expect(await readJson(await asTao('/projects/twin'))).toMatchObject({ id: theirs.id });
  });

  it('an ensure the guard refuses creates nothing: 404, and no project is left behind', async () => {
    for (const who of [tim, tao]) {
      const res = await call(
        app,
        who,
        wsTwo
      )('/projects/ensure', { method: 'POST', body: { slug: 'vetoed' } });
      expect(res.status).toBe(404);
    }
    const { rows } = await app.db.pool.query(`SELECT id FROM projects WHERE slug = 'vetoed'`);
    expect(rows).toEqual([]);
  });

  it('a slug write that meets a binding made since its own read loses: managed_by_hub, the slug kept', async () => {
    const asTao = call(app, tao, wsTwo);
    const held = await readJson(
      await asTao('/projects', { method: 'POST', body: { name: 'Held', slug: 'held' } })
    );
    expect(held).toMatchObject({ hubTeamId: null });

    // Another writer binds the project and has not committed yet: it holds the row.
    const other = await app.db.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE projects SET hub_team_id = $1 WHERE id = $2`, [team(72), held.id]);
      // The slug write reads the project unbound, then waits on that row.
      const write = asTao('/projects/held', { method: 'PATCH', body: { slug: 'held-moved' } });
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        const { rows } = await app.db.pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' LIMIT 1`
        );
        waiting = rows.length > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiting, 'the slug write reached the held row').toBe(true);
      await other.query('COMMIT');
      const res = await write;
      expect(res.status).toBe(403);
      expect((await readJson(res)).error.code).toBe('managed_by_hub');
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
    expect(await projectRow(app, held.id as string)).toMatchObject({ slug: 'held', hub_team_id: team(72) });
  });
});

describe('a self-hosted instance: slugs, and no binding', () => {
  let oss: TestApp;
  let cookie = '';
  const req = (path: string, init: { method?: string; body?: unknown } = {}) =>
    oss.app.request(`/api/v1${path}`, {
      method: init.method ?? 'GET',
      headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': sso.nextIp() },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
    });

  beforeAll(async () => {
    oss = await createTestApp(
      await createDatabase(container, 'binding_oss'),
      {},
      { projectTeams: { createOnDemand: true } }
    );
    await setup(oss, 'Binding oss');
    const signIn = await oss.app.request('/api/v1/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': sso.nextIp() },
      body: JSON.stringify({ email: OWNER.email, password: OWNER.password })
    });
    expect(signIn.status).toBe(200);
    cookie = (signIn.headers.get('set-cookie') ?? '')
      .split(/,(?=\s*[^;=\s]+=)/)
      .map((c) => c.split(';')[0]!.trim())
      .join('; ');
  }, 240_000);
  afterAll(async () => {
    await oss?.stop();
  });

  it('a project takes a slug, is read, changed and listed by it, and its team is the tool’s own', async () => {
    const created = await req('/projects', { method: 'POST', body: { name: 'Home', slug: 'home' } });
    expect(created.status).toBe(201);
    const project = await readJson(created);
    expect(project).toMatchObject({ slug: 'home', hubTeamId: null });
    expect((await req('/projects/home')).status).toBe(200);
    expect((await req('/projects/home/members')).status).toBe(200);
    const renamed = await req('/projects/home', { method: 'PATCH', body: { slug: 'house' } });
    expect(renamed.status).toBe(200);
    expect((await req('/projects/home')).status).toBe(404);
    expect((await req('/projects/house/archive', { method: 'POST' })).status).toBe(200);
    expect((await req('/projects/house/unarchive', { method: 'POST' })).status).toBe(200);
    const list = await readJson(await req('/projects'));
    expect(list.projects.map((p: { slug: string | null }) => p.slug)).toEqual(['house']);

    const teamRes = await req('/teams', { method: 'POST', body: { name: 'House', slug: 'house' } });
    expect(teamRes.status).toBe(201);
    const local = await readJson(teamRes);
    expect(local).toMatchObject({ kind: 'team', projectKey: null, hubTeamId: null });
    // A team added by hand is an ordinary entry, a manager's to change.
    const entry = await req('/projects/house/members', {
      method: 'POST',
      body: { teamId: local.id, role: 'viewer' }
    });
    expect(entry.status).toBe(201);
    expect(await readJson(entry)).toMatchObject({ managed: false });
    expect(
      (await req(`/projects/house/teams/${local.id}`, { method: 'PATCH', body: { role: 'editor' } })).status
    ).toBe(200);
  });

  it('nothing binds, even beside a team row that reads as a project’s, and ensure creates nothing', async () => {
    const { rows: wsRows } = await oss.db.pool.query(`SELECT id FROM workspaces LIMIT 1`);
    const ws = wsRows[0].id as string;
    await oss.db.pool.query(
      `INSERT INTO workspace_teams (workspace_id, hub_team_id, slug, name, kind, project_key)
       VALUES ($1, $2, 'project-house', 'House project', 'project', 'house')`,
      [ws, team(70)]
    );
    const report = await bindWorkspaceProjects(oss.db.db, ws, { role: 'editor', createOnDemand: true });
    expect(report).toEqual({ bound: [], unbound: [], renamed: [], refused: [], conflicts: [], entries: 0 });
    const { rows } = await oss.db.pool.query(`SELECT hub_team_id FROM projects WHERE slug = 'house'`);
    expect(rows).toEqual([{ hub_team_id: null }]);

    const missing = await req('/projects/ensure', { method: 'POST', body: { slug: 'nowhere' } });
    expect(missing.status).toBe(404);
    const found = await req('/projects/ensure', { method: 'POST', body: { slug: 'house' } });
    expect(found.status).toBe(200);
    expect(await readJson(found)).toMatchObject({
      created: false,
      project: { slug: 'house', hubTeamId: null }
    });
  });
});
