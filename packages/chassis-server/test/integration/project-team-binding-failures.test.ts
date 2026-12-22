/**
 * What the binding owes when something fails or races (chassis 2.3.0,
 * `projects/binding.ts`), each case first met by the independent verifier of
 * the lane that wrote the binding, and kept here as a test:
 *
 *  - a guard that throws refuses ONE project, in a pass and in a request;
 *  - a tool that bound projects and then declares `projectTeams: false` gets
 *    them back as its own;
 *  - every binding is audited and counted, whoever made it, and one that took
 *    over an entry written by hand says the role it had;
 *  - a slug that cannot follow its team's key is not written at all, and no
 *    project loses its slug because another's rename is waiting;
 *  - renames, slug writes and ensures at once never answer 500;
 *  - an entry is never left behind an unbind;
 *  - the pieces a tool reads (`core.projects.bind`, the export, the event of
 *    a project made on demand, the bound on ensure's calls to the hub).
 *  - one bound project has a way out: an owner or an admin releases it, and
 *    a release meeting a run of the binding leaves one state or the other.
 *
 * `project-team-binding.test.ts` holds the rule itself.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import AdmZip from 'adm-zip';
import { sql } from 'drizzle-orm';
import { createDatabase, createTestApp, readJson, startPostgres, type TestApp, host } from './helpers.js';
import { FakeHub, type FakeHubTeam, type HubUserFixture } from '@antasphere/chassis-server/testing';
import {
  bindWorkspaceProjects,
  createToolProjects,
  ensureProject,
  releaseProjectBinding
} from '@antasphere/chassis-server/projects';
import * as sso from './sso-helpers.js';

const OWNER = { email: 'owner@owes.test', name: 'Op Owner', password: 'op-owner-password-owes-1' };
const org = (n: number) => `46460000-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const team = (n: number) => `46460000-dddd-4eee-8fff-${String(n).padStart(12, '0')}`;
const projectTeam = (n: number, key: string): FakeHubTeam => ({
  id: team(n),
  slug: `project-${key}`,
  name: `Project ${key}`,
  kind: 'project',
  projectKey: key
});

/** The production windows, so a test says which one it crosses. */
const DIALS = {
  reconcileTtlMs: 10_000,
  reconcileStaleMaxMs: 15 * 60_000,
  retryMs: 250,
  orgsTimeoutMs: 5_000,
  tokenTimeoutMs: 5_000,
  orgTeamsTtlMs: 5 * 60_000,
  orgTeamsEnsureFloorMs: 1_000
};
let clock = Date.now();
const now = () => clock;
const METRICS_TOKEN = 'owes-metrics-token';

let container: StartedPostgreSqlContainer;
let hub: FakeHub;
const apps: TestApp[] = [];

/** One instance on its own database, or a second boot on a database a first one filled (`setup: false`). */
async function boot(dbUrl: string, projectTeams: unknown, setup = true): Promise<TestApp> {
  const app = await createTestApp(
    dbUrl,
    {
      EDITION: 'cloud',
      HUB_ISSUER_URL: hub.issuer,
      HUB_CLIENT_ID: host.hubClientId,
      HUB_CLIENT_SECRET: 'integration-test-hub-secret-owes',
      METRICS_TOKEN
    },
    { hubDials: DIALS, hubNow: now, projectTeams: projectTeams as never }
  );
  apps.push(app);
  if (setup) {
    const res = await app.app.request(
      '/api/v1/setup',
      sso.json({ setupToken: 'integration-test-setup-token', instanceName: 'Owes', owner: OWNER })
    );
    expect(res.status).toBe(201);
  }
  return app;
}

interface Person {
  fixture: HubUserFixture;
  cookie: string;
}
const person = (sub: string, o: string, role: 'owner' | 'admin' | 'member'): Person => ({
  fixture: { sub, email: `${sub}@owes.test`, name: sub, workspaceId: o, role, workspaceName: `Org ${o}` },
  cookie: ''
});
const seat = (p: Person, teams: FakeHubTeam[]) =>
  hub.setUserOrg(p.fixture.sub, p.fixture.workspaceId, { name: 'Org', role: p.fixture.role!, teams });
const workspaceOf = async (app: TestApp, o: string) =>
  (await app.db.pool.query(`SELECT id FROM workspaces WHERE central_account_id = $1`, [o])).rows[0]
    .id as string;

interface Answer {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}
const call =
  (app: TestApp, p: Person, ws: string) =>
  async (path: string, method = 'GET', body?: unknown): Promise<Answer> => {
    const res = await app.app.request(`/api/v1${path}`, {
      method,
      headers: {
        cookie: p.cookie,
        'x-workspace-id': ws,
        'content-type': 'application/json',
        'x-forwarded-for': sso.nextIp()
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, body: await readJson(res) };
  };
/** A whole pass for this person: their own window and the team list's both expired, then a read. */
async function pass(app: TestApp, p: Person): Promise<void> {
  clock += DIALS.orgTeamsTtlMs + DIALS.reconcileTtlMs + 1_000;
  expect((await app.app.request('/api/v1/me', { headers: { cookie: p.cookie } })).status).toBe(200);
}
const rows = async (app: TestApp, text: string, values: unknown[] = []) =>
  (await app.db.pool.query(text, values)).rows;
const projectRow = async (app: TestApp, id: string) =>
  (await rows(app, `SELECT slug, hub_team_id, updated_at FROM projects WHERE id = $1`, [id]))[0] as {
    slug: string | null;
    hub_team_id: string | null;
    updated_at: Date;
  };
const entries = (app: TestApp, projectId: string) =>
  rows(
    app,
    `SELECT pt.role, t.hub_team_id FROM project_teams pt
       JOIN workspace_teams t ON t.id = pt.team_id WHERE pt.project_id = $1 ORDER BY t.hub_team_id`,
    [projectId]
  );
const bindAudits = (app: TestApp, projectId: string) =>
  rows(
    app,
    `SELECT actor_via, actor_user_id, metadata FROM audit_log
      WHERE action = 'project.team_bind' AND resource_id = $1 ORDER BY created_at`,
    [projectId]
  );
/** The audit is written after the answer: wait for the rows a request left. */
async function settledBindAudits(app: TestApp, projectId: string, count: number) {
  for (let i = 0; i < 100; i++) {
    const found = await bindAudits(app, projectId);
    if (found.length >= count) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  return bindAudits(app, projectId);
}

/** An instance, one organization on it, and its owner signed in. */
async function world(n: number, projectTeams: unknown, teams: FakeHubTeam[]) {
  const O = org(n);
  const app = await boot(await createDatabase(container, `owes_${n}`), projectTeams);
  const olga = person(`w${n}-olga`, O, 'owner');
  hub.setOrgTeams(O, teams);
  seat(olga, []);
  olga.cookie = await sso.ssoLogin(app, hub, olga.fixture);
  const ws = await workspaceOf(app, O);
  return { O, app, olga, ws, asOlga: call(app, olga, ws) };
}
/** A project written straight to the table, as a tool's own code would. */
const insertProject = async (app: TestApp, ws: string, slug: string) =>
  (
    await rows(app, `INSERT INTO projects (workspace_id, name, slug) VALUES ($1, $2, $2) RETURNING id`, [
      ws,
      slug
    ])
  )[0].id as string;

beforeAll(async () => {
  [container, hub] = await Promise.all([startPostgres(), FakeHub.start({ clientId: host.hubClientId })]);
}, 240_000);
// One instance per test, stopped with it: a dozen open at once exhaust the container's connections.
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
afterAll(async () => {
  await Promise.all([container?.stop(), hub?.stop()]);
});

describe('a guard that throws', () => {
  it('refuses that one project: the others are bound with their entry, audited, and a slug write is answered, never a 500', async () => {
    let down = false;
    const { app, O, ws, olga, asOlga } = await world(
      1,
      {
        createOnDemand: true,
        guard: (candidate: { slug: string }) => {
          if (down && candidate.slug.startsWith('bad')) throw new Error('the tool’s own registry is down');
          return true;
        }
      },
      []
    );
    const mia = person('w1-mia', O, 'member');
    seat(mia, []);
    mia.cookie = await sso.ssoLogin(app, hub, mia.fixture);
    // `bad` is the older project, so the guard throws BEFORE the pass reaches `good`.
    const bad = (await asOlga('/projects', 'POST', { name: 'Bad', slug: 'bad' })).body;
    const good = (await asOlga('/projects', 'POST', { name: 'Good', slug: 'good' })).body;

    down = true;
    const teams = [projectTeam(1, 'good'), projectTeam(2, 'bad'), projectTeam(3, 'bad-too')];
    hub.setOrgTeams(O, [...teams, projectTeam(4, 'bad-three'), projectTeam(5, 'bad-four')]);
    seat(mia, [projectTeam(1, 'good')]);
    await pass(app, mia);

    expect(await projectRow(app, good.id)).toMatchObject({ hub_team_id: team(1) });
    expect(await entries(app, good.id)).toEqual([{ role: 'editor', hub_team_id: team(1) }]);
    expect((await call(app, mia, ws)('/projects/good')).body).toMatchObject({ myRole: 'editor' });
    expect(await projectRow(app, bad.id)).toMatchObject({ hub_team_id: null });
    expect(await entries(app, bad.id)).toEqual([]);
    const audits = await bindAudits(app, good.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_via: 'system',
      metadata: { reason: 'hub_reconcile', slug: 'good' }
    });

    // In a request: the teams are mirrored (the owner's pass), the guard still throws.
    await pass(app, olga);
    const created = await asOlga('/projects', 'POST', { name: 'Bad too', slug: 'bad-too' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ slug: 'bad-too', hubTeamId: null });
    const blank = (await asOlga('/projects', 'POST', { name: 'Blank' })).body;
    const patched = await asOlga(`/projects/${blank.id}`, 'PATCH', { slug: 'bad-three' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ slug: 'bad-three', hubTeamId: null });
    // And an ensure the guard throws on creates nothing and answers 404.
    const ensured = await asOlga('/projects/ensure', 'POST', { slug: 'bad-four' });
    expect(ensured.status).toBe(404);
    expect(await rows(app, `SELECT id FROM projects WHERE slug = 'bad-four'`)).toEqual([]);

    // The guard answers again: the next pass binds what it refused.
    down = false;
    await pass(app, olga);
    expect(await projectRow(app, bad.id)).toMatchObject({ hub_team_id: team(2) });
    expect(await entries(app, bad.id)).toEqual([{ role: 'editor', hub_team_id: team(2) }]);
  });
});

describe('a tool that bound projects, then declares projectTeams: false', () => {
  it('gets them back: nobody loses access by the switch, nothing reads as bound or managed, and a manager edits and removes', async () => {
    const O = org(2);
    const url = await createDatabase(container, 'owes_2');
    const bound = await boot(url, {});
    const olga = person('w2-olga', O, 'owner');
    const mia = person('w2-mia', O, 'member');
    hub.setOrgTeams(O, [projectTeam(20, 'three')]);
    seat(olga, []);
    seat(mia, [projectTeam(20, 'three')]);
    olga.cookie = await sso.ssoLogin(bound, hub, olga.fixture);
    mia.cookie = await sso.ssoLogin(bound, hub, mia.fixture);
    const ws = await workspaceOf(bound, O);
    const project = (await call(bound, olga, ws)('/projects', 'POST', { name: 'T', slug: 'three' })).body;
    expect(project).toMatchObject({ hubTeamId: team(20) });
    expect(await entries(bound, project.id)).toEqual([{ role: 'editor', hub_team_id: team(20) }]);

    // The same database, the binding switched off.
    const off = await boot(url, false, false);
    await pass(off, olga);
    await pass(off, mia);
    const asOlga = call(off, olga, ws);
    const asMia = call(off, mia, ws);
    // Nothing was deleted and nobody lost access.
    expect((await asMia('/projects/three')).body).toMatchObject({ myRole: 'editor' });
    // Nothing reads as the hub's any more, in the routes and in the export alike.
    expect((await asOlga('/projects/three')).body).toMatchObject({ slug: 'three', hubTeamId: null });
    expect(await projectRow(off, project.id)).toMatchObject({ hub_team_id: team(20) });
    const exported = await off.app.request('/api/v1/workspace/export', {
      headers: { cookie: olga.cookie, 'x-workspace-id': ws, 'x-forwarded-for': sso.nextIp() }
    });
    expect(exported.status).toBe(200);
    const bundle = new AdmZip(Buffer.from(await exported.arrayBuffer()));
    expect(JSON.parse(bundle.readAsText('projects.json'))).toMatchObject([
      { slug: 'three', hubTeamId: null }
    ]);
    const listed = (await asOlga('/projects/three/members')).body.members as Array<Record<string, unknown>>;
    const entry = listed.find((m) => m.kind === 'team')!;
    expect(entry).toMatchObject({ managed: false, role: 'editor' });

    // The entry is an ordinary one: its role is changed, then it is removed.
    const role = await asOlga(`/projects/three/teams/${entry.teamId as string}`, 'PATCH', { role: 'viewer' });
    expect(role.status).toBe(200);
    expect((await asMia('/projects/three')).body).toMatchObject({ myRole: 'viewer' });
    const removed = await asOlga(`/projects/three/teams/${entry.teamId as string}`, 'DELETE');
    expect(removed.status).toBe(200);
    expect((await asMia('/projects/three')).status).toBe(404);
    // No pass writes it back.
    await pass(off, mia);
    expect(await entries(off, project.id)).toEqual([]);

    // The slug is the tool's own again, and a team retired at the hub holds nothing.
    hub.setOrgTeams(O, []);
    seat(mia, []);
    await pass(off, olga);
    const renamed = await asOlga('/projects/three', 'PATCH', { slug: 'other' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ slug: 'other', hubTeamId: null });
  });
});

describe('every binding is audited and counted, whoever made it', () => {
  it('a slug written at create, a slug written by an edit and an ensure each leave project.team_bind, with the person and the reason', async () => {
    const { app, olga, asOlga } = await world(4, { createOnDemand: true }, [
      projectTeam(31, 'viapost'),
      projectTeam(32, 'viapatch'),
      projectTeam(33, 'viaensure')
    ]);
    const [me] = await rows(app, `SELECT id FROM "user" WHERE email = $1`, [olga.fixture.email]);
    const posted = (await asOlga('/projects', 'POST', { name: 'x', slug: 'viapost' })).body;
    const blank = (await asOlga('/projects', 'POST', { name: 'y' })).body;
    const patched = (await asOlga(`/projects/${blank.id}`, 'PATCH', { slug: 'viapatch' })).body;
    const ensured = (await asOlga('/projects/ensure', 'POST', { slug: 'viaensure' })).body.project;
    expect([posted.hubTeamId, patched.hubTeamId, ensured.hubTeamId]).toEqual([team(31), team(32), team(33)]);

    const reasons: Array<[string, string]> = [
      [posted.id, 'slug_write'],
      [patched.id, 'slug_write'],
      [ensured.id, 'ensure']
    ];
    for (const [projectId, reason] of reasons) {
      const audits = await settledBindAudits(app, projectId, 1);
      expect(audits, reason).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actor_via: 'system',
        actor_user_id: null,
        metadata: { reason, role: 'editor', byUserId: me.id }
      });
    }
    const metrics = await (
      await app.app.request('/metrics', { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
    ).text();
    expect(metrics).toMatch(/hub_project_bindings_total\{change="bound"\} 3/);
  });

  it('a binding that takes over an entry written by hand lowers it to the declared role and says the role it had', async () => {
    const O = org(6);
    const plain: FakeHubTeam = {
      id: team(50),
      slug: 'project-six',
      name: 'Six',
      kind: 'team',
      projectKey: null
    };
    const { app, ws, asOlga } = await world(6, {}, [plain]);
    const mia = person('w6-mia', O, 'member');
    seat(mia, [plain]);
    mia.cookie = await sso.ssoLogin(app, hub, mia.fixture);
    const project = (await asOlga('/projects', 'POST', { name: 'Six', slug: 'six' })).body;
    const [mirrored] = await rows(app, `SELECT id FROM workspace_teams WHERE hub_team_id = $1`, [team(50)]);
    await asOlga(`/projects/${project.id}/members`, 'POST', { teamId: mirrored.id, role: 'manager' });
    expect((await call(app, mia, ws)('/projects/six')).body).toMatchObject({ myRole: 'manager' });

    // The team is marked as the project's own at the hub.
    hub.setOrgTeams(O, [projectTeam(50, 'six')]);
    seat(mia, [projectTeam(50, 'six')]);
    await pass(app, mia);
    expect((await call(app, mia, ws)('/projects/six')).body).toMatchObject({ myRole: 'editor' });
    expect(await entries(app, project.id)).toEqual([{ role: 'editor', hub_team_id: team(50) }]);
    const audits = await bindAudits(app, project.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({ role: 'editor', replacedRole: 'manager' });
  });
});

describe('a slug that cannot follow its team’s key', () => {
  it('is not written at all while the name is held, and follows once it is given up', async () => {
    const { app, O, olga, asOlga } = await world(7, {}, [projectTeam(10, 'aaa')]);
    const a = (await asOlga('/projects', 'POST', { name: 'A', slug: 'aaa' })).body;
    const b = (await asOlga('/projects', 'POST', { name: 'B', slug: 'bbb' })).body;
    expect(a).toMatchObject({ hubTeamId: team(10) });
    // The team's key becomes a name another project holds.
    hub.setOrgTeams(O, [projectTeam(10, 'bbb')]);
    await pass(app, olga);
    const first = await projectRow(app, a.id);
    expect(first).toMatchObject({ slug: 'aaa', hub_team_id: team(10) });
    for (let i = 0; i < 3; i++) {
      await pass(app, olga);
      const again = await projectRow(app, a.id);
      expect(again.slug).toBe('aaa');
      expect(again.updated_at.getTime()).toBe(first.updated_at.getTime());
    }
    // The other project gives the name up: the next pass moves the slug.
    expect((await asOlga(`/projects/${b.id}`, 'PATCH', { slug: 'zzz' })).status).toBe(200);
    await pass(app, olga);
    expect(await projectRow(app, a.id)).toMatchObject({ slug: 'bbb', hub_team_id: team(10) });
  });

  it('a waiting rename takes no other project’s slug: in a chain whose end is held, every project keeps its own', async () => {
    const { app, O, olga, asOlga } = await world(8, {}, [projectTeam(11, 'k1'), projectTeam(12, 'k2')]);
    const one = (await asOlga('/projects', 'POST', { name: '1', slug: 'k1' })).body;
    const two = (await asOlga('/projects', 'POST', { name: '2', slug: 'k2' })).body;
    const three = (await asOlga('/projects', 'POST', { name: '3', slug: 'k3' })).body;
    // k1 → k2 while k2 → k3, and k3 is held by a project that goes nowhere.
    hub.setOrgTeams(O, [projectTeam(11, 'k2'), projectTeam(12, 'k3')]);
    await pass(app, olga);
    expect([
      (await projectRow(app, one.id)).slug,
      (await projectRow(app, two.id)).slug,
      (await projectRow(app, three.id)).slug
    ]).toEqual(['k1', 'k2', 'k3']);
    // The end of the chain is freed: both follow, in one pass.
    expect((await asOlga(`/projects/${three.id}`, 'PATCH', { slug: 'k9' })).status).toBe(200);
    await pass(app, olga);
    expect([(await projectRow(app, one.id)).slug, (await projectRow(app, two.id)).slug]).toEqual([
      'k2',
      'k3'
    ]);
  });
});

describe('writes that meet', () => {
  it('renames, passes, ensures, creates and slug edits at once: no 500, no pass throws, and every bound project ends with its slug and its one entry', async () => {
    const K = 6;
    const { app, ws, asOlga } = await world(
      14,
      { createOnDemand: true },
      Array.from({ length: K }, (_, i) => projectTeam(100 + i, `s${i}`))
    );
    const thrown: string[] = [];
    const statuses: Record<string, number> = {};
    const bind = () =>
      bindWorkspaceProjects(app.db.db, ws, { role: 'editor', createOnDemand: true }).catch((e: unknown) => {
        thrown.push(String((e as { cause?: Error }).cause?.message ?? (e as Error).message));
      });
    const tally = async (answer: Promise<Answer>) => {
      const res = await answer;
      const key = `${res.status} ${res.body?.error?.code ?? ''}`.trim();
      statuses[key] = (statuses[key] ?? 0) + 1;
    };
    for (let round = 0; round < 20; round++) {
      await Promise.all([
        rows(
          app,
          `UPDATE workspace_teams
              SET project_key = 's' || ((right(hub_team_id, 1)::int + $1) % ${K})
            WHERE workspace_id = $2 AND kind = 'project'`,
          [round % K, ws]
        ),
        bind(),
        bind(),
        bind(),
        tally(asOlga('/projects/ensure', 'POST', { slug: `s${round % K}` })),
        tally(asOlga('/projects/ensure', 'POST', { slug: `s${round % K}` })),
        tally(asOlga('/projects', 'POST', { name: 'n', slug: `s${(round + 1) % K}` })),
        tally(asOlga(`/projects/s${(round + 2) % K}`, 'PATCH', { slug: `t${round}` }))
      ]);
    }
    await bind();
    await bind();
    expect(thrown).toEqual([]);
    expect(Object.keys(statuses).filter((key) => key.startsWith('5'))).toEqual([]);
    // A bound project carries its team's key, or that key is held by another
    // project and the slug waits; and it has its one entry.
    const state = async () =>
      (
        await rows(
          app,
          `SELECT count(*) FILTER (
                    WHERE p.hub_team_id IS NOT NULL AND p.slug IS DISTINCT FROM t.project_key
                  )::int AS waiting,
                  count(*) FILTER (
                    WHERE p.hub_team_id IS NOT NULL AND p.slug IS DISTINCT FROM t.project_key
                      AND NOT EXISTS (
                        SELECT 1 FROM projects o
                         WHERE o.workspace_id = p.workspace_id AND o.slug = t.project_key AND o.id <> p.id
                      )
                  )::int AS wrong_slug,
                  count(*) FILTER (
                    WHERE (SELECT count(*) FROM project_teams x WHERE x.project_id = p.id)
                          <> (CASE WHEN p.hub_team_id IS NULL THEN 0 ELSE 1 END)
                  )::int AS bad_entries
             FROM projects p LEFT JOIN workspace_teams t ON t.hub_team_id = p.hub_team_id
            WHERE p.workspace_id = $1`,
          [ws]
        )
      )[0];
    expect(await state()).toMatchObject({ wrong_slug: 0, bad_entries: 0 });
    // Every name an unbound project holds is given up: nothing waits any more.
    await rows(app, `UPDATE projects SET slug = NULL WHERE workspace_id = $1 AND hub_team_id IS NULL`, [ws]);
    await bind();
    await bind();
    expect(thrown).toEqual([]);
    expect(await state()).toEqual({ waiting: 0, wrong_slug: 0, bad_entries: 0 });
  }, 240_000);

  it('a bind whose entry is still being written while the team turns ordinary leaves no entry behind', async () => {
    const { app, ws } = await world(12, {}, [projectTeam(80, 'elev')]);
    const id = await insertProject(app, ws, 'elev');
    await rows(
      app,
      `CREATE FUNCTION slow_entry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN NEW; END $$`
    );
    await rows(
      app,
      `CREATE TRIGGER slow_entry BEFORE INSERT ON project_teams FOR EACH ROW EXECUTE FUNCTION slow_entry()`
    );
    const bind = () => bindWorkspaceProjects(app.db.db, ws, { role: 'editor', createOnDemand: false });
    const first = bind();
    await new Promise((r) => setTimeout(r, 500));
    await rows(app, `UPDATE workspace_teams SET kind = 'team', project_key = NULL WHERE hub_team_id = $1`, [
      team(80)
    ]);
    await bind();
    await first;
    await rows(app, `DROP TRIGGER slow_entry ON project_teams`);
    await bind();
    expect(await projectRow(app, id)).toMatchObject({ slug: 'elev', hub_team_id: null });
    expect(await entries(app, id)).toEqual([]);
  });

  it('ensure never answers a project that no longer carries the slug asked for', async () => {
    const { app, asOlga } = await world(15, { createOnDemand: true }, [projectTeam(214, 'old-name')]);
    expect((await asOlga('/projects/ensure', 'POST', { slug: 'old-name' })).status).toBe(201);
    // Between the mirror of a pass and its binding: the team carries its new key, the project not yet.
    await rows(app, `UPDATE workspace_teams SET project_key = 'new-name' WHERE hub_team_id = $1`, [
      team(214)
    ]);
    const answer = await asOlga('/projects/ensure', 'POST', { slug: 'old-name' });
    if (answer.status !== 404) expect(answer.body.project).toMatchObject({ slug: 'old-name' });
  });
});

describe('what a tool reads', () => {
  it('a team of one organization is never rewritten by another organization’s answer', async () => {
    const { app } = await world(29, false, [projectTeam(229, 'mine')]);
    const other = person('w29-other', org(329), 'owner');
    // Another organization's list carries the same team id under another key.
    hub.setOrgTeams(org(329), [projectTeam(229, 'stolen')]);
    seat(other, []);
    await sso.ssoLogin(app, hub, other.fixture);
    expect(
      await rows(app, `SELECT project_key FROM workspace_teams WHERE hub_team_id = $1`, [team(229)])
    ).toEqual([{ project_key: 'mine' }]);
  });

  it('core.projects.bind binds the one project a tool names, and hands what it changed to the recorder', async () => {
    const { app, ws } = await world(35, false, [projectTeam(235, 'own')]);
    const id = await insertProject(app, ws, 'own');
    const recorded: Array<{ reason: string; bound: number }> = [];
    const quiet = { warn() {}, info() {}, error() {}, debug() {} } as never;
    const core = createToolProjects({
      db: app.db.db,
      binding: { role: 'editor', createOnDemand: false },
      logger: quiet,
      record: async (_ws, report, by) => {
        recorded.push({ reason: by.reason, bound: report.bound.length });
      }
    });
    const report = await core.bind(ws, { projectId: id });
    expect(report.bound).toEqual([{ projectId: id, slug: 'own', hubTeamId: team(235), replacedRole: null }]);
    expect(await projectRow(app, id)).toMatchObject({ hub_team_id: team(235) });
    expect(recorded).toEqual([{ reason: 'tool', bound: 1 }]);
    // A tool that binds nothing: an empty report, nothing bound, nothing recorded.
    const other = await insertProject(app, ws, 'own-two');
    const none = createToolProjects({ db: app.db.db, binding: null, logger: quiet });
    expect(await none.bind(ws, { projectId: other })).toMatchObject({ bound: [], entries: 0 });
  });

  it('the export carries the slug, the binding, and the kind and key of a team', async () => {
    const { app, ws, olga, asOlga } = await world(38, {}, [projectTeam(238, 'exported')]);
    await asOlga('/projects', 'POST', { name: 'E', slug: 'exported' });
    const res = await app.app.request('/api/v1/workspace/export', {
      headers: { cookie: olga.cookie, 'x-workspace-id': ws, 'x-forwarded-for': sso.nextIp() }
    });
    expect(res.status).toBe(200);
    const zip = new AdmZip(Buffer.from(await res.arrayBuffer()));
    expect(JSON.parse(zip.readAsText('projects.json'))[0]).toMatchObject({
      slug: 'exported',
      hubTeamId: team(238)
    });
    expect(JSON.parse(zip.readAsText('teams.json'))[0]).toMatchObject({
      kind: 'project',
      projectKey: 'exported'
    });
  });

  it('a loop of misses calls the hub once, not once per miss', async () => {
    const { asOlga } = await world(40, { createOnDemand: true }, []);
    await asOlga('/projects');
    const before = hub.orgsRequests.length;
    for (let i = 0; i < 6; i++) {
      expect((await asOlga('/projects/ensure', 'POST', { slug: `none-${i}` })).status).toBe(404);
    }
    expect(hub.orgsRequests.length - before).toBeLessThanOrEqual(2);
  });

  it('a project made on demand emits project.created', async () => {
    const { app, ws, olga } = await world(46, false, [projectTeam(246, 'hooked')]);
    const [me] = await rows(app, `SELECT id FROM "user" WHERE email = $1`, [olga.fixture.email]);
    const seen: string[] = [];
    const outcome = await ensureProject(
      app.db.db,
      {
        userId: me.id,
        workspaceId: ws,
        role: 'owner',
        origin: 'hub',
        accountRef: org(46),
        email: '',
        name: '',
        via: 'session'
      } as never,
      'hooked',
      { role: 'editor', createOnDemand: true },
      {
        webhooks: {
          emit: async (_tx: unknown, event: { type: string }) => void seen.push(event.type)
        } as never
      }
    );
    expect(outcome.kind).toBe('created');
    expect(seen).toEqual(['project.created']);
  });
});

describe('an owner releases one bound project', () => {
  const releaseAudits = (app: TestApp, projectId: string) =>
    rows(
      app,
      `SELECT actor_via, actor_user_id, metadata FROM audit_log
        WHERE action = 'project.team_release' AND resource_id = $1 ORDER BY created_at`,
      [projectId]
    );
  /** Until another session waits on a lock: the request under test has reached the held row. */
  async function untilSomeoneWaits(app: TestApp): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const waiting = await rows(
        app,
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      if (waiting.length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('nobody ever waited on the held row');
  }

  it('the team’s entry and the slug go, the project and people’s own entries stay, no pass binds it again, and the slug given again binds again', async () => {
    const { app, O, ws, olga, asOlga } = await world(60, {}, [projectTeam(400, 'rel')]);
    const mia = person('w40-mia', O, 'member');
    const max = person('w40-max', O, 'member');
    const zoe = person('w40-zoe', O, 'member');
    seat(mia, [projectTeam(400, 'rel')]);
    seat(max, []);
    seat(zoe, []);
    for (const p of [mia, max, zoe]) p.cookie = await sso.ssoLogin(app, hub, p.fixture);
    const asMia = call(app, mia, ws);
    const asMax = call(app, max, ws);
    const project = (await asOlga('/projects', 'POST', { name: 'Rel', slug: 'rel' })).body;
    expect(project).toMatchObject({ hubTeamId: team(400) });
    expect((await asMia('/projects/rel')).body).toMatchObject({ myRole: 'editor' });
    // Max manages the project in his own name, and is neither owner nor admin of the workspace.
    const added = await asOlga('/projects/rel/members', 'POST', {
      email: max.fixture.email,
      role: 'manager'
    });
    expect(added.status).toBe(201);

    // Who may: 404 to who cannot read it, 403 to a reader who is neither owner nor admin.
    expect((await call(app, zoe, ws)('/projects/rel/release', 'POST')).status).toBe(404);
    for (const refused of [
      await asMax('/projects/rel/release', 'POST'),
      await asMia('/projects/rel/release', 'POST')
    ]) {
      expect([refused.status, refused.body.error.code]).toEqual([403, 'forbidden']);
    }
    expect(await projectRow(app, project.id)).toMatchObject({ slug: 'rel', hub_team_id: team(400) });
    expect(await entries(app, project.id)).toEqual([{ role: 'editor', hub_team_id: team(400) }]);

    const released = await asOlga('/projects/rel/release', 'POST');
    expect(released.status).toBe(200);
    expect(released.body.project).toMatchObject({ id: project.id, name: 'Rel', slug: null, hubTeamId: null });
    expect(released.body.released).toEqual({
      hubTeamId: team(400),
      slug: 'rel',
      team: { id: expect.any(String), slug: 'project-rel', name: 'Project rel' },
      role: 'editor'
    });
    expect(await projectRow(app, project.id)).toMatchObject({ slug: null, hub_team_id: null });
    expect(await entries(app, project.id)).toEqual([]);
    // The seated person is out; the person with an entry of his own is not.
    expect((await asMia(`/projects/${project.id}`)).status).toBe(404);
    expect((await asMax(`/projects/${project.id}`)).body).toMatchObject({ myRole: 'manager' });

    // No pass binds it again, the seated person's or the owner's.
    await pass(app, mia);
    await pass(app, olga);
    expect(await projectRow(app, project.id)).toMatchObject({ slug: null, hub_team_id: null });
    expect(await entries(app, project.id)).toEqual([]);
    expect((await asMia(`/projects/${project.id}`)).status).toBe(404);

    // On record, as the owner's own act, with the team and the role it held.
    const [me] = await rows(app, `SELECT id FROM "user" WHERE email = $1`, [olga.fixture.email]);
    const audits = await releaseAudits(app, project.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_user_id: me.id,
      metadata: {
        reason: 'release',
        slug: 'rel',
        hubTeamId: team(400),
        teamSlug: 'project-rel',
        role: 'editor'
      }
    });
    expect(audits[0]!.actor_via).not.toBe('system');
    const metrics = await (
      await app.app.request('/metrics', { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
    ).text();
    expect(metrics).toMatch(/hub_project_bindings_total\{change="released"\} 1/);

    // Nothing to release a second time, and it says which refusal this is.
    const again = await asOlga(`/projects/${project.id}/release`, 'POST');
    expect([again.status, again.body.error.code]).toEqual([409, 'project_not_bound']);
    expect(await releaseAudits(app, project.id)).toHaveLength(1);

    // The slug given again binds again.
    const back = await asOlga(`/projects/${project.id}`, 'PATCH', { slug: 'rel' });
    expect(back.body).toMatchObject({ slug: 'rel', hubTeamId: team(400) });
    expect((await asMia('/projects/rel')).body).toMatchObject({ myRole: 'editor' });
  });

  it('on a tool that creates on demand, the released slug is taken by a new project at a seated person’s next ensure, and the owner who gives it back is told which project holds it', async () => {
    const { app, O, ws, asOlga } = await world(62, { createOnDemand: true }, [projectTeam(620, 'again')]);
    const mia = person('w62-mia', O, 'member');
    seat(mia, [projectTeam(620, 'again')]);
    mia.cookie = await sso.ssoLogin(app, hub, mia.fixture);
    const asMia = call(app, mia, ws);
    const first = (await asOlga('/projects', 'POST', { name: 'First', slug: 'again' })).body;
    expect((await asOlga('/projects/again/release', 'POST')).status).toBe(200);

    // The team is free: the next ensure of a person seated in it makes the team a new, empty project.
    const ensured = await asMia('/projects/ensure', 'POST', { slug: 'again' });
    expect(ensured.status).toBe(201);
    const second = ensured.body.project;
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ slug: 'again', hubTeamId: team(620) });
    expect((await asMia(`/projects/${first.id}`)).status).toBe(404);

    // The owner who gives the released project its slug back is refused, and told who holds it.
    const back = await asOlga(`/projects/${first.id}`, 'PATCH', { slug: 'again' });
    expect(back.status).toBe(409);
    expect(back.body.error).toMatchObject({
      code: 'slug_taken',
      details: { heldBy: { id: second.id, name: second.name } }
    });
    expect(back.body.error.message).toContain(`"${second.name}"`);
    // So does a create under that slug.
    const made = await asOlga('/projects', 'POST', { name: 'Third', slug: 'again' });
    expect([made.status, made.body.error.details]).toEqual([
      409,
      { heldBy: { id: second.id, name: second.name } }
    ]);
    // Released in turn, the slug is free and the first project takes it and binds again.
    expect((await asOlga('/projects/again/release', 'POST')).status).toBe(200);
    const again = await asOlga(`/projects/${first.id}`, 'PATCH', { slug: 'again' });
    expect([again.status, again.body.hubTeamId]).toEqual([200, team(620)]);
    expect(await entries(app, second.id)).toEqual([]);
  });

  it('an archived project is released like a live one, an admin may, and a tool that binds nothing has nothing to release', async () => {
    const { app, O, ws, asOlga } = await world(41, {}, [projectTeam(410, 'shut')]);
    const ada = person('w41-ada', O, 'admin');
    seat(ada, []);
    ada.cookie = await sso.ssoLogin(app, hub, ada.fixture);
    const project = (await asOlga('/projects', 'POST', { name: 'Shut', slug: 'shut' })).body;
    expect((await asOlga('/projects/shut/archive', 'POST')).status).toBe(200);
    const released = await call(app, ada, ws)('/projects/shut/release', 'POST');
    expect(released.status).toBe(200);
    expect(released.body.project).toMatchObject({ slug: null, hubTeamId: null });
    expect(released.body.project.archivedAt).not.toBeNull();
    expect(await entries(app, project.id)).toEqual([]);

    // A tool that binds nothing answers no project as bound, whatever its rows say.
    const off = await world(42, false, [projectTeam(420, 'kept')]);
    const id = await insertProject(off.app, off.ws, 'kept');
    await off.asOlga('/me');
    await rows(off.app, `UPDATE projects SET hub_team_id = $2 WHERE id = $1`, [id, team(420)]);
    const none = await off.asOlga(`/projects/${id}/release`, 'POST');
    expect([none.status, none.body.error.code]).toEqual([409, 'project_not_bound']);
    expect(await projectRow(off.app, id)).toMatchObject({ slug: 'kept', hub_team_id: team(420) });
  });

  it('a release that meets a bind in flight waits for it, then undoes it whole', async () => {
    const { app, ws, asOlga } = await world(43, {}, [projectTeam(430, 'meet')]);
    const id = await insertProject(app, ws, 'meet');
    const [mirrored] = await rows(app, `SELECT id FROM workspace_teams WHERE hub_team_id = $1`, [team(430)]);
    // A run of the binding, stopped between its writes and its commit.
    const run = await app.db.pool.connect();
    await run.query('BEGIN');
    await run.query(`UPDATE projects SET hub_team_id = $2 WHERE id = $1`, [id, team(430)]);
    await run.query(`INSERT INTO project_teams (project_id, team_id, role) VALUES ($1, $2, 'editor')`, [
      id,
      mirrored.id
    ]);
    const release = asOlga(`/projects/${id}/release`, 'POST');
    await untilSomeoneWaits(app);
    await run.query('COMMIT');
    run.release();
    const answer = await release;
    expect(answer.status).toBe(200);
    expect(answer.body.released).toMatchObject({ hubTeamId: team(430), slug: 'meet', role: 'editor' });
    expect(await projectRow(app, id)).toMatchObject({ slug: null, hub_team_id: null });
    expect(await entries(app, id)).toEqual([]);
  });

  it('a run that puts an entry back while a release holds the project writes nothing once the release lands', async () => {
    const { app, ws } = await world(44, {}, [projectTeam(440, 'back')]);
    const id = await insertProject(app, ws, 'back');
    await bindWorkspaceProjects(app.db.db, ws, { role: 'editor', createOnDemand: false });
    expect(await entries(app, id)).toEqual([{ role: 'editor', hub_team_id: team(440) }]);
    // The release holds the project's row while its delete of the entry is slowed.
    await rows(
      app,
      `CREATE FUNCTION slow_drop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN OLD; END $$`
    );
    await rows(
      app,
      `CREATE TRIGGER slow_drop BEFORE DELETE ON project_teams FOR EACH ROW EXECUTE FUNCTION slow_drop()`
    );
    const release = releaseProjectBinding(app.db.db, ws, id);
    await new Promise((r) => setTimeout(r, 500));
    // A run that reads the project as bound and its entry as carrying the wrong role: it wants to write the entry.
    const run = bindWorkspaceProjects(app.db.db, ws, { role: 'viewer', createOnDemand: false });
    const [undone, report] = await Promise.all([release, run]);
    await rows(app, `DROP TRIGGER slow_drop ON project_teams`);
    expect(undone).toMatchObject({ projectId: id, slug: 'back', hubTeamId: team(440), role: 'editor' });
    expect(report.entries).toBe(0);
    expect(await projectRow(app, id)).toMatchObject({ slug: null, hub_team_id: null });
    expect(await entries(app, id)).toEqual([]);
    // And the next runs leave it alone.
    await bindWorkspaceProjects(app.db.db, ws, { role: 'viewer', createOnDemand: false });
    expect(await projectRow(app, id)).toMatchObject({ slug: null, hub_team_id: null });
    expect(await entries(app, id)).toEqual([]);
  });

  it('releases, runs and slugs given again at once: no 500, and every project ends bound with its one entry or unbound with none', async () => {
    const K = 4;
    const { app, ws, asOlga } = await world(
      45,
      {},
      Array.from({ length: K }, (_, i) => projectTeam(450 + i, `r${i}`))
    );
    const ids: string[] = [];
    for (let i = 0; i < K; i++) {
      ids.push((await asOlga('/projects', 'POST', { name: `R${i}`, slug: `r${i}` })).body.id as string);
    }
    const statuses: Record<string, number> = {};
    const thrown: string[] = [];
    const tally = async (answer: Promise<Answer>) => {
      const res = await answer;
      const key = `${res.status} ${res.body?.error?.code ?? ''}`.trim();
      statuses[key] = (statuses[key] ?? 0) + 1;
    };
    const run = () =>
      bindWorkspaceProjects(app.db.db, ws, { role: 'editor', createOnDemand: false }).catch((e: unknown) => {
        thrown.push(String((e as { cause?: Error }).cause?.message ?? (e as Error).message));
      });
    for (let round = 0; round < 12; round++) {
      await Promise.all([
        ...ids.map((id) => tally(asOlga(`/projects/${id}/release`, 'POST'))),
        ...ids.map((id, i) => tally(asOlga(`/projects/${id}`, 'PATCH', { slug: `r${i}` }))),
        run(),
        run()
      ]);
    }
    expect(thrown).toEqual([]);
    expect(Object.keys(statuses).filter((k) => k.startsWith('5'))).toEqual([]);
    expect(Object.keys(statuses).sort()).toEqual(expect.arrayContaining(['200', '409 project_not_bound']));
    const state = await rows(
      app,
      `SELECT p.slug, p.hub_team_id, t.project_key,
              (SELECT count(*)::int FROM project_teams pt WHERE pt.project_id = p.id) AS entries
         FROM projects p LEFT JOIN workspace_teams t ON t.hub_team_id = p.hub_team_id
        WHERE p.workspace_id = $1 ORDER BY p.created_at`,
      [ws]
    );
    for (const row of state) {
      if (row.hub_team_id === null) expect(row).toMatchObject({ entries: 0 });
      else expect(row).toMatchObject({ slug: row.project_key, entries: 1 });
    }
  }, 240_000);

  it('core.projects.release, for a tool’s own code: it undoes the binding, hands the recorder what it undid, and follows the caller’s transaction', async () => {
    const { app, ws } = await world(61, {}, [projectTeam(460, 'tool')]);
    const id = await insertProject(app, ws, 'tool');
    const recorded: Array<{ reason: string; userId: string | undefined; released: unknown }> = [];
    const quiet = { warn() {}, info() {}, error() {}, debug() {} } as never;
    const core = createToolProjects({
      db: app.db.db,
      binding: { role: 'editor', createOnDemand: false },
      logger: quiet,
      record: async (_ws, report, by) => {
        recorded.push({ reason: by.reason, userId: by.userId, released: report.released });
      }
    });
    // Bound to nothing yet: nothing to release, nothing recorded.
    expect(await core.release(ws, { projectId: id })).toBeNull();
    await core.bind(ws, { projectId: id });
    recorded.length = 0;
    // Inside a transaction the tool rolls back, the release is undone with it: the function's own...
    await expect(
      app.db.db.transaction(async (tx) => {
        expect(await releaseProjectBinding(tx, ws, id)).toMatchObject({ hubTeamId: team(460) });
        throw new Error('the tool’s own write failed');
      })
    ).rejects.toThrow('the tool’s own write failed');
    expect(await projectRow(app, id)).toMatchObject({ slug: 'tool', hub_team_id: team(460) });
    expect(await entries(app, id)).toEqual([{ role: 'editor', hub_team_id: team(460) }]);
    // ...and the one a tool calls, handed the transaction as `conn`.
    await expect(
      app.db.db.transaction(async (tx) => {
        expect(await core.release(ws, { projectId: id, conn: tx })).toMatchObject({ hubTeamId: team(460) });
        // Nothing of it is seen from outside before the tool commits.
        expect(await projectRow(app, id)).toMatchObject({ slug: 'tool', hub_team_id: team(460) });
        throw new Error('the tool’s own write failed');
      })
    ).rejects.toThrow('the tool’s own write failed');
    expect(await projectRow(app, id)).toMatchObject({ slug: 'tool', hub_team_id: team(460) });
    expect(await entries(app, id)).toEqual([{ role: 'editor', hub_team_id: team(460) }]);
    recorded.length = 0;

    const undone = await core.release(ws, { projectId: id, userId: 'u-of-the-tool' });
    expect(undone).toMatchObject({ projectId: id, slug: 'tool', hubTeamId: team(460), role: 'editor' });
    expect(undone!.team).toMatchObject({ slug: 'project-tool' });
    expect(await projectRow(app, id)).toMatchObject({ slug: null, hub_team_id: null });
    expect(await entries(app, id)).toEqual([]);
    expect(recorded).toEqual([{ reason: 'tool', userId: 'u-of-the-tool', released: [undone] }]);
    // Another workspace's id releases nothing of this one.
    await core.bind(ws, { projectId: id });
    await rows(app, `UPDATE projects SET slug = 'tool' WHERE id = $1`, [id]);
    await core.bind(ws, { projectId: id });
    expect(await core.release('00000000-0000-4000-8000-000000000000', { projectId: id })).toBeNull();
    expect(await projectRow(app, id)).toMatchObject({ hub_team_id: team(460) });
    // A tool that binds nothing releases nothing.
    const none = createToolProjects({ db: app.db.db, binding: null, logger: quiet });
    expect(await none.release(ws, { projectId: id })).toBeNull();
    expect(await projectRow(app, id)).toMatchObject({ hub_team_id: team(460) });
  });
});

describe('what the second round of the verifier found no test for', () => {
  it('a guard whose own query fails inside a slug write costs the binding, never the write', async () => {
    let asked = 0;
    const { app, asOlga } = await world(
      47,
      {
        guard: async (_candidate: unknown, ctx: { db: { execute: (q: unknown) => Promise<unknown> } }) => {
          // A failed statement, not a thrown JavaScript error: without a transaction of the guard's
          // own it would abort the request's transaction, and the project with it.
          asked++;
          await ctx.db.execute(sql`SELECT 1 / 0`);
          return true;
        }
      },
      [projectTeam(470, 'div')]
    );
    const created = await asOlga('/projects', 'POST', { name: 'Div', slug: 'div' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ slug: 'div', hubTeamId: null });
    const blank = (await asOlga('/projects', 'POST', { name: 'Blank' })).body;
    expect(await rows(app, `UPDATE workspace_teams SET project_key = 'div-two' RETURNING id`)).toHaveLength(
      1
    );
    const patched = await asOlga(`/projects/${blank.id}`, 'PATCH', { slug: 'div-two' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ slug: 'div-two', hubTeamId: null });
    expect(asked).toBe(2);
  });

  it('a name that is held is reported as a conflict at every run and logged once', async () => {
    const { app, ws, asOlga } = await world(48, {}, [projectTeam(480, 'held-a')]);
    const a = (await asOlga('/projects', 'POST', { name: 'A', slug: 'held-a' })).body;
    await asOlga('/projects', 'POST', { name: 'B', slug: 'held-b' });
    expect(a).toMatchObject({ hubTeamId: team(480) });
    // The team's key becomes the other project's slug, with no pass in between.
    await rows(app, `UPDATE workspace_teams SET project_key = 'held-b' WHERE hub_team_id = $1`, [team(480)]);
    const warned: unknown[] = [];
    const logger = { warn: (...args: unknown[]) => warned.push(args), info() {}, error() {}, debug() {} };
    for (let i = 0; i < 3; i++) {
      const report = await bindWorkspaceProjects(
        app.db.db,
        ws,
        { role: 'editor', createOnDemand: false },
        { logger: logger as never }
      );
      expect(report.conflicts).toEqual([{ projectId: a.id, slug: 'held-a', key: 'held-b' }]);
      expect(report.renamed).toEqual([]);
    }
    expect(warned).toHaveLength(1);
    expect(await projectRow(app, a.id)).toMatchObject({ slug: 'held-a', hub_team_id: team(480) });
  });

  it('two people who miss at the same moment cost the organization one read of its teams, not two', async () => {
    const { app, O, ws, asOlga } = await world(49, { createOnDemand: true }, []);
    const ada = person('w49-ada', O, 'admin');
    seat(ada, []);
    ada.cookie = await sso.ssoLogin(app, hub, ada.fixture);
    const asAda = call(app, ada, ws);
    await asOlga('/projects');
    await asAda('/projects');
    const reads = () => hub.teamsRequests.filter((r) => r.orgId === O).length;
    // Past the floor since the list was last read: the first miss reads it, the second finds it fresh.
    clock += DIALS.orgTeamsEnsureFloorMs + 50;
    const before = reads();
    expect((await asOlga('/projects/ensure', 'POST', { slug: 'nope-one' })).status).toBe(404);
    expect(reads() - before).toBe(1);
    expect((await asAda('/projects/ensure', 'POST', { slug: 'nope-two' })).status).toBe(404);
    expect(reads() - before).toBe(1);
  });

  it('runs that rename and put entries back at once never lock each other out: no run throws and Postgres sees no deadlock', async () => {
    const K = 8;
    const { app, ws } = await world(
      51,
      {},
      Array.from({ length: K }, (_, i) => projectTeam(510 + i, `d${i}`))
    );
    for (let i = 0; i < K; i++) await insertProject(app, ws, `d${i}`);
    const thrown: string[] = [];
    const run = () =>
      bindWorkspaceProjects(app.db.db, ws, { role: 'editor', createOnDemand: false }).catch((e: unknown) => {
        thrown.push(String((e as { cause?: Error }).cause?.message ?? (e as Error).message));
      });
    await run();
    const deadlocks = async () => {
      // The counter is flushed a moment after the transaction that lost.
      await new Promise((r) => setTimeout(r, 1_200));
      const [row] = await rows(
        app,
        `SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`
      );
      return row.n as number;
    };
    const before = await deadlocks();
    for (let round = 0; round < 40; round++) {
      // Entries lowered and dropped behind the routes, and every team's key moved to another project's slug.
      await rows(app, `UPDATE project_teams SET role = 'viewer' WHERE random() < .7`);
      await rows(app, `DELETE FROM project_teams WHERE random() < .3`);
      await Promise.all([
        rows(
          app,
          `UPDATE workspace_teams SET project_key = 'd' || ((right(hub_team_id, 1)::int + $1) % ${K})
            WHERE workspace_id = $2 AND kind = 'project'`,
          [round % K, ws]
        ),
        ...Array.from({ length: 6 }, run)
      ]);
    }
    expect(thrown).toEqual([]);
    expect((await deadlocks()) - before).toBe(0);
    // Settled: every project bound, with its team's key and its one entry at the declared role.
    await run();
    await run();
    const state = await rows(
      app,
      `SELECT count(*) FILTER (WHERE p.slug IS DISTINCT FROM t.project_key)::int AS wrong_slug,
              count(*) FILTER (WHERE pt.role IS DISTINCT FROM 'editor')::int AS bad_entries,
              count(*)::int AS bound
         FROM projects p
         JOIN workspace_teams t ON t.hub_team_id = p.hub_team_id AND t.workspace_id = p.workspace_id
         LEFT JOIN project_teams pt ON pt.project_id = p.id AND pt.team_id = t.id
        WHERE p.workspace_id = $1`,
      [ws]
    );
    expect(state).toEqual([{ wrong_slug: 0, bad_entries: 0, bound: K }]);
  }, 240_000);

  it('a run that loses a deadlock to a writer holding project rows in another order reads again once: it does not throw and its report carries what it then wrote', async () => {
    const { app, ws } = await world(52, {}, [projectTeam(520, 'one'), projectTeam(521, 'two')]);
    const ids = [await insertProject(app, ws, 'one'), await insertProject(app, ws, 'two')].sort();
    const [lo, hi] = ids as [string, string];
    const warned: Array<{ readsAgain?: boolean }> = [];
    const logger = {
      warn: (o: { readsAgain?: boolean }) => warned.push(o),
      error() {},
      info() {},
      debug() {}
    };
    const run = () =>
      bindWorkspaceProjects(
        app.db.db,
        ws,
        { role: 'editor', createOnDemand: false },
        { logger: logger as never }
      );
    await run();
    // Both entries lowered behind the routes: the next run wants to put both back, in id order.
    await rows(app, `UPDATE project_teams SET role = 'viewer'`);
    // A writer that is not the binding takes the rows the other way round: the higher id first.
    const other = await app.db.pool.connect();
    await other.query('BEGIN');
    // The other writer looks for a deadlock late, so the one Postgres ends is the run.
    await other.query(`SET LOCAL deadlock_timeout = '30s'`);
    await other.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [hi]);
    const waiting = run();
    for (let i = 0; i < 200; i++) {
      const [w] = await rows(
        app,
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      if (w.n > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    // Now each waits on the other: Postgres ends one of the two.
    const lost = await other
      .query(`UPDATE projects SET updated_at = now() WHERE id = $1`, [lo])
      .then(() => 'the run')
      .catch(() => 'the other writer');
    await other.query('ROLLBACK');
    other.release();
    const report = await waiting;
    expect(lost).toBe('the run');
    // The run lost its step once, said so, read again and wrote both entries: nothing is left to a next run.
    expect(warned).toMatchObject([{ step: 'entry', readsAgain: true }]);
    expect(report.entries).toBe(2);
    for (const id of [lo, hi]) expect(await entries(app, id)).toMatchObject([{ role: 'editor' }]);
    expect(await run()).toMatchObject({ entries: 0 });
  });

  it('a guard that keeps throwing is said as an error once for a project, not at every run', async () => {
    const { app, ws } = await world(53, {}, [projectTeam(530, 'loud')]);
    const id = await insertProject(app, ws, 'loud');
    const said: unknown[] = [];
    const logger = { error: (...args: unknown[]) => said.push(args), warn() {}, info() {}, debug() {} };
    const binding = {
      role: 'editor' as const,
      createOnDemand: false,
      guard: () => {
        throw new Error('the tool’s own registry is down');
      }
    };
    for (let i = 0; i < 4; i++) {
      const report = await bindWorkspaceProjects(app.db.db, ws, binding, { logger: logger as never });
      expect(report.refused).toEqual([
        { projectId: id, slug: 'loud', hubTeamId: team(530), error: 'the tool’s own registry is down' }
      ]);
    }
    expect(said).toHaveLength(1);
    expect(await projectRow(app, id)).toMatchObject({ hub_team_id: null });

    // A guard that lasts is said again a day later, not never again.
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
    try {
      await bindWorkspaceProjects(app.db.db, ws, binding, { logger: logger as never });
      await bindWorkspaceProjects(app.db.db, ws, binding, { logger: logger as never });
    } finally {
      later.mockRestore();
    }
    expect(said).toHaveLength(2);
    // A guard that was repaired (it answers, here no) and throws again is a new failure: said at once.
    const answers = { ...binding, guard: () => false };
    expect(
      (await bindWorkspaceProjects(app.db.db, ws, answers, { logger: logger as never })).refused
    ).toEqual([{ projectId: id, slug: 'loud', hubTeamId: team(530) }]);
    expect(said).toHaveLength(2);
    await bindWorkspaceProjects(app.db.db, ws, binding, { logger: logger as never });
    await bindWorkspaceProjects(app.db.db, ws, binding, { logger: logger as never });
    expect(said).toHaveLength(3);
  });

  // The verifier's own way to make one step lose (confirm, mutations 92, 94, 95, 97): the first
  // `n` writes of that step are refused as Postgres refuses the loser of a deadlock.
  async function lose(app: TestApp, step: 'unbind' | 'follow' | 'bind' | 'entry', n: number) {
    const when = {
      unbind: 'OLD.hub_team_id IS NOT NULL AND NEW.hub_team_id IS NULL',
      follow:
        'OLD.hub_team_id IS NOT NULL AND NEW.hub_team_id = OLD.hub_team_id AND NEW.slug IS NULL AND OLD.slug IS NOT NULL',
      bind: 'OLD.hub_team_id IS NULL AND NEW.hub_team_id IS NOT NULL'
    };
    await unlose(app);
    await rows(
      app,
      `DROP SEQUENCE IF EXISTS lost_n; CREATE SEQUENCE lost_n;
       CREATE OR REPLACE FUNCTION lose() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF nextval('lost_n') <= ${n} THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF;
         RETURN NEW;
       END $$;`
    );
    await rows(
      app,
      step === 'entry'
        ? `CREATE TRIGGER lose BEFORE INSERT ON project_teams FOR EACH ROW EXECUTE FUNCTION lose()`
        : `CREATE TRIGGER lose BEFORE UPDATE ON projects FOR EACH ROW WHEN (${when[step]}) EXECUTE FUNCTION lose()`
    );
  }
  const unlose = (app: TestApp) =>
    rows(app, `DROP TRIGGER IF EXISTS lose ON projects; DROP TRIGGER IF EXISTS lose ON project_teams;`);

  it.each([
    ['unbind', 1, { unbound: 1 }],
    ['follow', 2, { renamed: 2 }],
    ['bind', 3, { bound: 2, entries: 2 }],
    ['entry', 4, { entries: 2 }]
  ] as const)(
    'a deadlock lost at the %s is never thrown: lost once, the run reads again and reports the change once; lost for good, the step is left to the next run',
    async (step, n, done) => {
      const X = projectTeam(540 + n * 2, 'x');
      const Y = projectTeam(541 + n * 2, 'y');
      const { app, ws } = await world(53 + n, {}, [X, Y]);
      const binding = { role: 'editor' as const, createOnDemand: false };
      const counts = (r: Awaited<ReturnType<typeof bindWorkspaceProjects>>) => ({
        bound: r.bound.length,
        unbound: r.unbound.length,
        renamed: r.renamed.length,
        conflicts: r.conflicts.length,
        entries: r.entries
      });
      const nothing = { bound: 0, unbound: 0, renamed: 0, conflicts: 0, entries: 0 };
      for (const times of [1, 99]) {
        // The same start each time: two projects, bound unless the step under test is the bind.
        await unlose(app);
        await rows(app, `DELETE FROM projects`);
        await rows(
          app,
          `UPDATE workspace_teams SET kind = 'project',
                  project_key = CASE hub_team_id WHEN $1 THEN 'x' ELSE 'y' END`,
          [X.id]
        );
        await insertProject(app, ws, 'x');
        await insertProject(app, ws, 'y');
        if (step !== 'bind') await bindWorkspaceProjects(app.db.db, ws, binding);
        // What the step under test has to do.
        if (step === 'unbind')
          await rows(
            app,
            `UPDATE workspace_teams SET kind = 'team', project_key = NULL WHERE hub_team_id = $1`,
            [X.id]
          );
        if (step === 'follow')
          await rows(
            app,
            `UPDATE workspace_teams SET project_key = CASE project_key WHEN 'x' THEN 'y' ELSE 'x' END`
          );
        if (step === 'entry') await rows(app, `DELETE FROM project_teams`);

        await lose(app, step, times);
        const warned: Array<{ step: string | undefined; readsAgain: boolean | undefined }> = [];
        const logger = {
          warn: (o: { step?: string; readsAgain?: boolean }) =>
            warned.push({ step: o.step, readsAgain: o.readsAgain }),
          error() {},
          info() {},
          debug() {}
        };
        const report = counts(
          await bindWorkspaceProjects(app.db.db, ws, binding, { logger: logger as never })
        );
        await unlose(app);
        const next = counts(await bindWorkspaceProjects(app.db.db, ws, binding));
        if (times === 1) {
          // Lost once: said once, done in the same run, reported once, and nothing is left.
          expect(warned, step).toEqual([{ step, readsAgain: true }]);
          expect(report, step).toEqual({ ...nothing, ...done });
          expect(next, step).toEqual(nothing);
        } else {
          // Lost for good: said at each loss (the bind is one step per project, so twice a round),
          // nothing of the step written or reported, and the next run does it.
          expect(
            warned.every((w) => w.step === step),
            step
          ).toBe(true);
          expect(
            warned.map((w) => w.readsAgain),
            step
          ).toEqual(step === 'bind' ? [true, true, false, false] : [true, false]);
          expect(report, step).toEqual(nothing);
          expect(next, step).toEqual({ ...nothing, ...done });
        }
      }
    },
    120_000
  );

  it('a tool’s own transaction that writes into two projects is not ended by a run that renames both', async () => {
    const { app, ws, olga } = await world(58, {}, [projectTeam(580, 'one'), projectTeam(581, 'two')]);
    const [lo, hi] = [await insertProject(app, ws, 'one'), await insertProject(app, ws, 'two')].sort() as [
      string,
      string
    ];
    const binding = { role: 'editor' as const, createOnDemand: false };
    await bindWorkspaceProjects(app.db.db, ws, binding);
    const [member] = await rows(
      app,
      `SELECT m.id FROM workspace_members m JOIN "user" u ON u.id = m.user_id WHERE u.email = $1`,
      [olga.fixture.email]
    );
    await rows(app, `UPDATE workspace_teams SET project_key = project_key || '-b'`);
    const tool = await app.db.pool.connect();
    await tool.query('BEGIN');
    // The tool's transaction looks for a deadlock sooner than the run, so it is the one Postgres would end.
    await tool.query(`SET LOCAL deadlock_timeout = '300ms'`);
    // A row that points at a project takes the light lock a foreign key takes on it, and no more.
    await tool.query(`INSERT INTO project_members (project_id, member_id, role) VALUES ($1, $2, 'viewer')`, [
      hi,
      member.id
    ]);
    const run = bindWorkspaceProjects(app.db.db, ws, binding);
    await new Promise((r) => setTimeout(r, 400));
    const second = await tool
      .query(`INSERT INTO project_members (project_id, member_id, role) VALUES ($1, $2, 'viewer')`, [
        lo,
        member.id
      ])
      .then(
        () => 'written',
        (e: { code?: string }) => `refused ${e.code}`
      );
    await tool.query(second === 'written' ? 'COMMIT' : 'ROLLBACK');
    tool.release();
    const report = await run;
    expect(second).toBe('written');
    expect(report.renamed).toHaveLength(2);
    expect((await projectRow(app, lo)).slug).toMatch(/-b$/);
    expect((await projectRow(app, hi)).slug).toMatch(/-b$/);
  });

  // Under a host whose tool hands `core.projects` out as `projects` (the chassis's own does):
  // a real tool's domain is its own, and the test skips under its host (`host.projects`).
  it.skipIf(!host.projects)(
    'in a booted tool, core.projects.bind and core.projects.release are on record as the tool’s',
    async () => {
      const { app, ws } = await world(50, {}, [projectTeam(500, 'booted')]);
      const id = await insertProject(app, ws, 'booted');
      const core = (app.tool as unknown as { projects: ReturnType<typeof createToolProjects> }).projects;
      const report = await core.bind(ws, { projectId: id });
      expect(report.bound).toHaveLength(1);
      const bound = await settledBindAudits(app, id, 1);
      expect(bound).toHaveLength(1);
      expect(bound[0]).toMatchObject({ actor_via: 'system', metadata: { reason: 'tool', slug: 'booted' } });

      expect(await core.release(ws, { projectId: id, userId: 'u-of-the-tool' })).toMatchObject({
        slug: 'booted'
      });
      const released = await rows(
        app,
        `SELECT actor_via, actor_user_id, metadata FROM audit_log
        WHERE action = 'project.team_release' AND resource_id = $1`,
        [id]
      );
      expect(released).toHaveLength(1);
      expect(released[0]).toMatchObject({
        actor_via: 'system',
        actor_user_id: null,
        metadata: { reason: 'tool', byUserId: 'u-of-the-tool', hubTeamId: team(500), role: 'editor' }
      });
    }
  );
});
