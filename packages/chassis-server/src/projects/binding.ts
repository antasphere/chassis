import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Principal, ProjectRole } from '@antasphere/chassis-contract';
import { projects, type Db, type DbConn } from '@antasphere/chassis-db';
import type { Logger } from '../logger.js';

/**
 * THE BINDING of a project to its project team (chassis 2.3.0), stated once.
 *
 * In a workspace the hub manages, a project's name is reserved at the hub as
 * a PROJECT TEAM: a hub team of kind `project` carrying the project's key.
 * The reconciler mirrors that team here with its kind and its key
 * (`workspace_teams.kind`, `.project_key`). This file is what turns the
 * mirror into access, with no grant written by hand in the tool:
 *
 *  - **Bind.** A project whose `slug` equals a project team's key, and which
 *    is bound to nothing, is bound to that team (`projects.hub_team_id` = the
 *    team's hub id), after the tool's guard, if it declared one, said yes. A
 *    guard that throws refuses that one project and no other.
 *  - **The managed entry.** A bound project holds ONE `project_teams` entry
 *    for its team, at the role the tool declares. It is written in the same
 *    transaction as the bind, so no project is ever bound without it; an
 *    entry a person had written by hand for that team is taken over, and the
 *    report says the role it had. Nobody edits or removes it by hand
 *    (`api/projects.ts` answers `managed_by_hub`), and every run here writes
 *    it again, role included.
 *  - **Follow.** The binding is by the team's hub ID. When the team's key
 *    changes at the hub, the bound project's slug moves with it, unless
 *    another project holds that name: then nothing is written, and the run
 *    reports the conflict.
 *  - **Unbind.** A bound project whose team is gone (or is no longer a
 *    project team) is unbound and its managed entry dropped. The project, its
 *    content and its slug stay.
 *  - **Release.** The one exit a person has, for one project
 *    (`releaseProjectBinding`): an owner or an admin of the workspace takes
 *    the project back from its team. The managed entry is dropped, the
 *    binding undone AND the slug cleared, in one transaction, so no later run
 *    binds the project again; giving it the slug again binds it again,
 *    unless another project took the name meanwhile (a tool that creates on
 *    demand makes one at the next `ensure` of that slug).
 *
 * It runs from the reconciler, right after a pass mirrored the teams, and at
 * the moment a project receives or changes its slug. Every statement is
 * idempotent and conditional on the state it read, so two passes at once (two
 * replicas, two people) leave the same rows; the unique index on
 * `projects.hub_team_id` is what makes "one project per team" a fact rather
 * than a hope.
 *
 * What it never does: touch a workspace the hub does not manage (a
 * self-hosted or a cloud-local one has slugs and no binding), touch a
 * person's own entry on a project, or delete a project.
 */

/** A project about to be bound to a project team: what a tool's guard is asked about. */
export interface ProjectBindingCandidate {
  workspaceId: string;
  projectId: string;
  /** The project's slug, equal to the team's key. */
  slug: string;
  /** The mirrored team's row id (`workspace_teams.id`). */
  teamId: string;
  /** The team's id at the hub. */
  hubTeamId: string;
}

/**
 * The tool's say before a project is bound: true binds, false leaves the
 * project as it is (and the question is asked again on the next run). For a
 * tool that must prove more than the name, e.g. that the project is the one
 * its own records say carries this slug. It runs inside a transaction of its
 * own on the connection the binding runs on (a savepoint, in a request), and
 * it must not write. A guard that THROWS refuses that one project for this
 * run: the error is logged and reported, the caller's write and the other
 * projects go on. Write a guard to answer, and to catch its own read errors.
 */
export type ProjectBindingGuard = (
  candidate: ProjectBindingCandidate,
  conn: DbConn
) => boolean | Promise<boolean>;

/** The tool's declaration, resolved: what the binding and the ensure route read. */
export interface ProjectTeamsBinding {
  /** The role the project's team holds on its project. */
  role: ProjectRole;
  /** Whether `ensure` may create a missing project from an existing project team. */
  createOnDemand: boolean;
  guard?: ProjectBindingGuard | undefined;
}

/** What one run changed. Empty arrays and `entries: 0` = nothing to do. */
export interface ProjectBindingReport {
  bound: Array<{
    projectId: string;
    slug: string;
    hubTeamId: string;
    /**
     * The role of an entry a person had written by hand for this team on
     * this project, which the binding took over (it now holds the declared
     * role). null = there was none.
     */
    replacedRole: ProjectRole | null;
  }>;
  unbound: Array<{ projectId: string; hubTeamId: string }>;
  /** A bound project whose slug followed its team's new key. */
  renamed: Array<{ projectId: string; from: string | null; to: string }>;
  /** A candidate the tool's guard refused; `error` is set when it threw instead of answering. */
  refused: Array<{ projectId: string; slug: string; hubTeamId: string; error?: string }>;
  /**
   * A bound project whose slug could NOT follow its team's key because
   * another project of the workspace holds that slug. The binding stands (it
   * is by id); the slug stays behind until the other project gives the name up.
   */
  conflicts: Array<{ projectId: string; slug: string | null; key: string }>;
  /** How many managed entries were written or had their role put back. */
  entries: number;
  /**
   * A project a person released from its team (`releaseProjectBinding`). Set
   * by a release and by nothing else: a run of the binding never fills it.
   */
  released?: ProjectRelease[];
}

/** What a release undid: the project, the team it was bound to, and what that team held. */
export interface ProjectRelease {
  projectId: string;
  /** The slug the project carried, its team's key; the release cleared it. */
  slug: string | null;
  /** The hub id of the team the project was bound to. */
  hubTeamId: string;
  /** The team's mirror here, or null when the tool no longer holds one. */
  team: { id: string; slug: string; name: string } | null;
  /** The role the team's entry held, or null when the entry was missing. */
  role: ProjectRole | null;
}

/**
 * Who ran the binding: a pass of the reconciler, a slug written through the
 * routes, `ensure`, the tool's own code, or an owner's release of one project
 * through the route.
 */
export type ProjectBindingReason = 'hub_reconcile' | 'slug_write' | 'ensure' | 'tool' | 'release';

/**
 * Audits and counts what one run changed (`HubOrgReconciler.recordBindings`).
 * Every caller of `bindWorkspaceProjects` hands it its report once its own
 * write is committed, so a binding is on record whoever made it.
 */
export type ProjectBindingRecorder = (
  workspaceId: string,
  report: ProjectBindingReport,
  by: {
    reason: ProjectBindingReason;
    userId?: string | undefined;
    /**
     * A release through the route is a person's own act, not a consequence
     * of one: its audit line carries them as the actor. Every other line is
     * the system's, with `byUserId` in its metadata.
     */
    principal?: Principal | undefined;
  }
) => Promise<void>;

export interface BindOptions {
  logger?: Logger | undefined;
  /** Only this project (a slug write on it); absent = the whole workspace. */
  projectId?: string | undefined;
}

interface DriftRow {
  project_id: string;
  slug: string | null;
  bound_hub_team_id: string | null;
  bound_team_id: string | null;
  bound_kind: string | null;
  bound_key: string | null;
  entry_role: string | null;
  cand_team_id: string | null;
  cand_hub_team_id: string | null;
}

export const emptyBindingReport = (): ProjectBindingReport => ({
  bound: [],
  unbound: [],
  renamed: [],
  refused: [],
  conflicts: [],
  entries: 0
});

/** True when the report holds no change at all. */
export function isEmptyBindingReport(report: ProjectBindingReport): boolean {
  return (
    report.bound.length === 0 &&
    report.unbound.length === 0 &&
    report.renamed.length === 0 &&
    report.entries === 0 &&
    (report.released?.length ?? 0) === 0
  );
}

/** A Postgres error of this code, down drizzle's `cause` chain. */
function hasPgCode(e: unknown, code: string): boolean {
  for (let cur: unknown = e, depth = 0; cur instanceof Error && depth < 10; cur = cur.cause, depth++) {
    if ((cur as { code?: unknown }).code === code) return true;
  }
  return false;
}
/** A unique violation: another run wrote the same fact a moment ago. */
const isUniqueViolation = (e: unknown): boolean => hasPgCode(e, '23505');
/**
 * This statement lost a deadlock to another writer of the same rows. Every
 * step here takes its project rows in id order, so two runs never wait on
 * each other in a ring; what is left is a writer outside this file holding
 * rows in another order. Postgres undid the step's own transaction and
 * nothing else: the step is skipped and the next run settles it.
 */
const isDeadlock = (e: unknown): boolean => hasPgCode(e, '40P01');

/**
 * Everything in the workspace that is not as the binding wants it, in ONE
 * read (the steady state costs this query and nothing else):
 *  - a bound project whose team is gone or no longer a project team;
 *  - a bound project whose slug differs from its team's key;
 *  - a bound project without its managed entry, or with another role on it;
 *  - an unbound project whose slug is the key of a project team no project holds.
 * Only a hub-managed workspace is read (`central_account_id` set).
 */
async function readDrift(
  conn: DbConn,
  workspaceId: string,
  role: ProjectRole,
  projectId: string | undefined
): Promise<DriftRow[]> {
  const only = projectId ? sql`AND p.id = ${projectId}` : sql``;
  const result = await conn.execute(sql`
    SELECT p.id AS project_id, p.slug, p.hub_team_id AS bound_hub_team_id,
           bt.id AS bound_team_id, bt.kind AS bound_kind, bt.project_key AS bound_key,
           pt.role AS entry_role,
           ct.id AS cand_team_id, ct.hub_team_id AS cand_hub_team_id
      FROM projects p
      JOIN workspaces w ON w.id = p.workspace_id AND w.central_account_id IS NOT NULL
      LEFT JOIN workspace_teams bt
        ON bt.hub_team_id = p.hub_team_id AND bt.workspace_id = p.workspace_id
      LEFT JOIN project_teams pt ON pt.project_id = p.id AND pt.team_id = bt.id
      LEFT JOIN workspace_teams ct
        ON p.hub_team_id IS NULL
       AND ct.workspace_id = p.workspace_id
       AND ct.kind = 'project'
       AND ct.hub_team_id IS NOT NULL
       AND ct.project_key = p.slug
       AND NOT EXISTS (SELECT 1 FROM projects o WHERE o.hub_team_id = ct.hub_team_id)
     WHERE p.workspace_id = ${workspaceId}
       ${only}
       AND (
         (p.hub_team_id IS NOT NULL AND (
            bt.id IS NULL
            OR bt.kind <> 'project'
            OR bt.project_key IS DISTINCT FROM p.slug
            OR pt.id IS NULL
            OR pt.role <> ${role}
         ))
         OR (p.hub_team_id IS NULL AND ct.id IS NOT NULL)
       )
     ORDER BY p.created_at, p.id
  `);
  return result.rows as unknown as DriftRow[];
}

/**
 * Make the workspace's projects and their project teams agree. Runs on a
 * handle or inside a caller's transaction (each change is its own nested
 * transaction, so one conflicting row never undoes the others, nor the
 * caller's write). Never throws for a row it could not settle, nor for a
 * guard that throws: the row is in the report and the next run asks again.
 */
export async function bindWorkspaceProjects(
  conn: DbConn,
  workspaceId: string,
  binding: ProjectTeamsBinding,
  opts: BindOptions = {}
): Promise<ProjectBindingReport> {
  const report = emptyBindingReport();
  // A candidate the guard refused and a slug that could not follow are judged
  // ONCE per run: the next run asks again, this one does not.
  const refusedIds = new Set<string>();
  const conflictIds = new Set<string>();
  // A row unbound in one round may be a candidate in the next (its team was
  // retired and made again under the same key): the loop reads again after a
  // round that changed something, three times at most. A round that lost a
  // deadlock to another writer is read again too, ONCE for the run: the other
  // writer has finished by then, and what the run did before and after is in
  // its report all the same.
  let rounds = 3;
  let readAgain = false;
  for (let round = 0; round < rounds; round++) {
    const actionable = await readDrift(conn, workspaceId, binding.role, opts.projectId);
    if (actionable.length === 0) break;
    let changed = false;
    let lost = false as boolean;
    const skipped = (step: string, cause: unknown) => {
      lost = true;
      saySkipped(opts.logger, workspaceId, step, cause, !readAgain);
    };

    // 1. Unbind: the team is gone, or is no longer a project team.
    for (const row of actionable) {
      if (row.bound_hub_team_id === null) continue;
      if (row.bound_team_id !== null && row.bound_kind === 'project') continue;
      const done = await settled('unbind', skipped, () =>
        (conn as Db).transaction(async (tx) => {
          const updated = await tx.execute(sql`
          UPDATE projects SET hub_team_id = NULL, updated_at = now()
           WHERE id = ${row.project_id}
             AND hub_team_id = ${row.bound_hub_team_id}
             AND NOT EXISTS (
               SELECT 1 FROM workspace_teams t
                WHERE t.hub_team_id = projects.hub_team_id
                  AND t.workspace_id = projects.workspace_id
                  AND t.kind = 'project'
             )
          RETURNING id
        `);
          if (updated.rows.length === 0) return false;
          if (row.bound_team_id !== null) {
            // The team is still mirrored, as an ordinary one: the entry was the
            // binding's, and goes with it. (A team that is gone took it by cascade.)
            await tx.execute(
              sql`DELETE FROM project_teams WHERE project_id = ${row.project_id} AND team_id = ${row.bound_team_id}`
            );
          }
          return true;
        })
      );
      if (done) {
        report.unbound.push({ projectId: row.project_id, hubTeamId: row.bound_hub_team_id });
        changed = true;
      }
    }

    // 2. Follow: a bound project's slug moves to its team's key. Which ones
    // can move is decided BEFORE anything is written: a key held by a project
    // that is not itself moving away in this run blocks the move, and a
    // blocked project blocks whoever wants ITS name in turn. A blocked
    // project is not written at all (no clear-and-restore, no `updated_at`).
    const wanting = actionable.filter(
      (row) =>
        row.bound_hub_team_id !== null &&
        row.bound_team_id !== null &&
        row.bound_kind === 'project' &&
        row.bound_key !== null &&
        row.bound_key !== row.slug &&
        !conflictIds.has(row.project_id)
    );
    if (wanting.length > 0) {
      const holders = await conn
        .select({ id: projects.id, slug: projects.slug })
        .from(projects)
        .where(
          and(
            eq(projects.workspaceId, workspaceId),
            inArray(
              projects.slug,
              wanting.map((row) => row.bound_key!)
            )
          )
        );
      const holderOf = new Map(holders.map((h) => [h.slug!, h.id]));
      const movable = new Map(wanting.map((row) => [row.project_id, row]));
      for (let again = true; again;) {
        again = false;
        const claimed = new Set<string>();
        for (const row of [...movable.values()]) {
          const key = row.bound_key!;
          const holder = holderOf.get(key);
          const held = holder !== undefined && holder !== row.project_id && !movable.has(holder);
          if (held || claimed.has(key)) {
            movable.delete(row.project_id);
            again = true;
          } else {
            claimed.add(key);
          }
        }
      }
      for (const row of wanting) {
        if (movable.has(row.project_id)) continue;
        const key = row.bound_key!;
        conflictIds.add(row.project_id);
        report.conflicts.push({ projectId: row.project_id, slug: row.slug, key });
        // Said once for one project and one key, then once a day while it
        // lasts: the conflict lasts until a person gives the name up, and
        // every pass meets it.
        if (firstTimeSaid(`${row.project_id}:${key}`)) {
          opts.logger?.warn(
            { workspaceId, projectId: row.project_id, slug: row.slug, key },
            'project binding: the bound project cannot take its team’s new key, another project of the workspace holds that slug'
          );
        }
      }
      if (movable.size > 0) {
        // Two steps inside one transaction (every moving slug cleared, then
        // each one set), so two teams that exchanged their keys, or a chain
        // of renames, never meet the unique index half way. A name taken
        // since the read undoes the whole move: nothing is left cleared, and
        // the next run reads again.
        try {
          await (conn as Db).transaction(async (tx) => {
            // Every moving row is taken first, in id order: the order every
            // step of every run takes project rows in. `NO KEY UPDATE`, the
            // lock the slug's own UPDATE takes and no stronger: `FOR UPDATE`
            // would also wait on, and deadlock with, a tool's transaction
            // that inserts rows pointing at two of these projects (a foreign
            // key takes `KEY SHARE` on the project), and Postgres would end
            // the tool's transaction, a person's request.
            await tx
              .select({ id: projects.id })
              .from(projects)
              .where(inArray(projects.id, [...movable.keys()]))
              .orderBy(projects.id)
              .for('no key update');
            for (const row of movable.values()) {
              await tx.execute(
                sql`UPDATE projects SET slug = NULL WHERE id = ${row.project_id} AND hub_team_id = ${row.bound_hub_team_id}`
              );
            }
            for (const row of movable.values()) {
              const moved = await setSlugIfFree(tx, row.project_id, row.bound_hub_team_id!, row.bound_key!);
              if (!moved) throw new MoveUndone();
            }
          });
          for (const row of movable.values()) {
            report.renamed.push({ projectId: row.project_id, from: row.slug, to: row.bound_key! });
            // The name was free: a conflict on it that comes back is a new one, and said.
            saidAt.delete(`${row.project_id}:${row.bound_key!}`);
          }
          changed = true;
        } catch (cause) {
          if (!(cause instanceof MoveUndone) && !isUniqueViolation(cause) && !isDeadlock(cause)) throw cause;
          // A name taken since the read is judged once per run. A lost
          // deadlock is not a judgment: the move is tried again if the run
          // reads again.
          if (isDeadlock(cause)) skipped('follow', cause);
          else for (const row of movable.values()) conflictIds.add(row.project_id);
        }
      }
    }

    // 3. Bind: an unbound project whose slug is a free project team's key,
    // with its managed entry, in ONE transaction per project: bound and
    // entered, or neither.
    for (const row of actionable) {
      if (row.bound_hub_team_id !== null || row.cand_team_id === null || row.cand_hub_team_id === null)
        continue;
      if (row.slug === null || refusedIds.has(row.project_id)) continue;
      const candidate: ProjectBindingCandidate = {
        workspaceId,
        projectId: row.project_id,
        slug: row.slug,
        teamId: row.cand_team_id,
        hubTeamId: row.cand_hub_team_id
      };
      const verdict = await askGuard(conn, binding, candidate, opts.logger);
      if (verdict !== true) {
        refusedIds.add(row.project_id);
        report.refused.push({
          projectId: row.project_id,
          slug: row.slug,
          hubTeamId: row.cand_hub_team_id,
          ...(verdict === false ? {} : { error: verdict.error })
        });
        continue;
      }
      try {
        const done = await (conn as Db).transaction(async (tx) => {
          const updated = await tx.execute(sql`
            UPDATE projects SET hub_team_id = ${row.cand_hub_team_id}, updated_at = now()
             WHERE id = ${row.project_id}
               AND hub_team_id IS NULL
               AND slug = ${row.slug}
               AND EXISTS (
                 SELECT 1 FROM workspace_teams t
                  WHERE t.id = ${row.cand_team_id}
                    AND t.workspace_id = projects.workspace_id
                    AND t.kind = 'project'
                    AND t.project_key = projects.slug
               )
            RETURNING id
          `);
          if (updated.rows.length === 0) return null;
          // An entry a person wrote by hand for this very team: the binding
          // takes it over, and the report keeps the role it had.
          const prior = await tx.execute(
            sql`SELECT role FROM project_teams WHERE project_id = ${row.project_id} AND team_id = ${row.cand_team_id} FOR UPDATE`
          );
          await tx.execute(sql`
            INSERT INTO project_teams (project_id, team_id, role)
            VALUES (${row.project_id}, ${row.cand_team_id}, ${binding.role})
            ON CONFLICT (project_id, team_id) DO UPDATE SET role = excluded.role
          `);
          const [had] = prior.rows as Array<{ role: ProjectRole }>;
          return { replacedRole: had?.role ?? null };
        });
        if (done) {
          report.bound.push({
            projectId: row.project_id,
            slug: row.slug,
            hubTeamId: row.cand_hub_team_id,
            replacedRole: done.replacedRole
          });
          report.entries++;
          changed = true;
        }
      } catch (cause) {
        // Another run bound this team to its project a moment ago (the unique
        // index on `hub_team_id`): the state is the one wanted. Or the step
        // lost a deadlock: the next run asks again.
        if (!isUniqueViolation(cause) && !isDeadlock(cause)) throw cause;
        if (isDeadlock(cause)) skipped('bind', cause);
      }
    }

    // 4. The managed entry of a project bound BEFORE this run, put back when
    // it was deleted or its role changed behind the routes (or the declared
    // role changed), in one statement. Each project row is locked for the
    // statement (`FOR SHARE`): an unbind running at the same moment either
    // waits and then drops the entry written here, or finished first and the
    // project is no longer read as bound. The rows are taken in id order,
    // like every other step, and the statement runs in a transaction of its
    // own, so losing a deadlock to a writer outside this file costs this
    // step and nothing of the caller's.
    const needsEntry = actionable.some(
      (row) => row.bound_team_id !== null && row.bound_kind === 'project' && row.entry_role !== binding.role
    );
    if (needsEntry) {
      const only = opts.projectId ? sql`AND p.id = ${opts.projectId}` : sql``;
      const written = await settled('entry', skipped, () =>
        (conn as Db).transaction((tx) =>
          tx.execute(sql`
        INSERT INTO project_teams (project_id, team_id, role)
        SELECT p.id, t.id, ${binding.role}
          FROM projects p
          JOIN workspaces w ON w.id = p.workspace_id AND w.central_account_id IS NOT NULL
          JOIN workspace_teams t
            ON t.hub_team_id = p.hub_team_id AND t.workspace_id = p.workspace_id AND t.kind = 'project'
         WHERE p.workspace_id = ${workspaceId}
           AND p.hub_team_id IS NOT NULL
           ${only}
         ORDER BY p.id
           FOR SHARE OF p
        ON CONFLICT (project_id, team_id) DO UPDATE SET role = excluded.role
          WHERE project_teams.role <> excluded.role
        RETURNING id
      `)
        )
      );
      const count = written ? written.rows.length : 0;
      report.entries += count;
      if (count > 0) changed = true;
    }
    if (lost && !readAgain) {
      readAgain = true;
      rounds++;
      continue;
    }
    if (!changed) break;
  }
  return report;
}

/**
 * RELEASE one bound project from its team: the exit a person has, for one
 * project, where `projectTeams: false` is the exit for a whole tool. In one
 * transaction, holding the project's row: the managed entry is dropped, the
 * binding undone and the slug cleared. The slug goes because it is what
 * binds: a released project that kept its team's key would be bound again by
 * the next run. The project and everything in it stay, and so does every
 * entry a person holds on it; the team's people keep only what they hold in
 * their own name. Giving the project the slug again binds it again, as
 * long as no other project took the name: the team is free once released,
 * and on a tool that creates on demand the next `ensure` of that slug makes
 * a new, empty project for it.
 *
 * null = nothing to release: no such project in this workspace, or it is
 * bound to no team. Who may ask is the caller's to decide (the route: an
 * owner or an admin of the workspace); nothing is audited here, the caller
 * hands the result to the recorder once its own write is committed.
 *
 * A run of the binding at the same moment leaves one state or the other,
 * whole: every write of a run is conditional on the row it read (bound to
 * this team, or unbound with this slug) and takes the project's row first,
 * so it either finished before the release took the row, and the release
 * undoes it, or it waits and then finds a project with no slug and no team.
 */
export async function releaseProjectBinding(
  conn: DbConn,
  workspaceId: string,
  projectId: string
): Promise<ProjectRelease | null> {
  return (conn as Db).transaction(async (tx) => {
    const held = await tx.execute(sql`
      SELECT slug, hub_team_id FROM projects
       WHERE id = ${projectId} AND workspace_id = ${workspaceId}
         FOR UPDATE
    `);
    const [row] = held.rows as Array<{ slug: string | null; hub_team_id: string | null }>;
    if (!row || row.hub_team_id === null) return null;
    const mirrored = await tx.execute(sql`
      SELECT id, slug, name FROM workspace_teams
       WHERE hub_team_id = ${row.hub_team_id} AND workspace_id = ${workspaceId}
    `);
    const [team] = mirrored.rows as Array<{ id: string; slug: string; name: string }>;
    let role: ProjectRole | null = null;
    if (team) {
      const dropped = await tx.execute(
        sql`DELETE FROM project_teams WHERE project_id = ${projectId} AND team_id = ${team.id} RETURNING role`
      );
      role = (dropped.rows[0] as { role: ProjectRole } | undefined)?.role ?? null;
    }
    await tx.execute(
      sql`UPDATE projects SET hub_team_id = NULL, slug = NULL, updated_at = now() WHERE id = ${projectId}`
    );
    return {
      projectId,
      slug: row.slug,
      hubTeamId: row.hub_team_id,
      team: team ? { id: team.id, slug: team.slug, name: team.name } : null,
      role
    };
  });
}

/** Thrown inside the follow's transaction to undo a move whose name was taken since the read. */
class MoveUndone extends Error {}

function saySkipped(
  logger: Logger | undefined,
  workspaceId: string,
  step: string,
  err: unknown,
  readsAgain: boolean
): void {
  logger?.warn(
    { err, workspaceId, step, readsAgain },
    readsAgain
      ? 'project binding: a step lost a deadlock to another writer; this run reads again once'
      : 'project binding: a step lost a deadlock to another writer a second time and was skipped; the next run settles it'
  );
}

/** Run one step's transaction; a lost deadlock is handed to `skipped` and answered as null, anything else is thrown. */
async function settled<T>(
  step: string,
  skipped: (step: string, cause: unknown) => void,
  run: () => Promise<T>
): Promise<T | null> {
  try {
    return await run();
  } catch (cause) {
    if (!isDeadlock(cause)) throw cause;
    skipped(step, cause);
    return null;
  }
}

/**
 * When each lasting thing (a conflict, a guard that throws) was last said in
 * this process, so one that lasts is logged once and then once a day, not at
 * every pass. One that ended is forgotten (`saidAt.delete`), so the same
 * failure coming back later is said at once.
 */
const SAY_AGAIN_MS = 24 * 60 * 60 * 1000;
const saidAt = new Map<string, number>();
function firstTimeSaid(key: string): boolean {
  const now = Date.now();
  const last = saidAt.get(key);
  if (last !== undefined && now - last < SAY_AGAIN_MS) return false;
  if (saidAt.size >= 2_000) saidAt.clear();
  saidAt.set(key, now);
  return true;
}

/**
 * Ask the tool's guard about one candidate. true or false is its answer. A
 * guard that throws is a refusal of THIS project, with the error kept for the
 * report: it runs in a transaction of its own (a savepoint when the binding
 * runs inside a request's write), so a failed read in it undoes nothing of
 * the caller's and never aborts the caller's transaction.
 */
async function askGuard(
  conn: DbConn,
  binding: ProjectTeamsBinding,
  candidate: ProjectBindingCandidate,
  logger: Logger | undefined
): Promise<true | false | { error: string }> {
  if (!binding.guard) return true;
  const guard = binding.guard;
  const saidKey = `guard:${candidate.projectId}`;
  try {
    const answer = (await (conn as Db).transaction(async (tx) => guard(candidate, tx))) === true;
    // The guard answers: a failure that comes back later is a new one, and said.
    saidAt.delete(saidKey);
    return answer;
  } catch (err) {
    // Said once for one project, then once a day while it lasts: a guard that
    // fails keeps failing at every pass of every person, and the report
    // carries it each time.
    if (firstTimeSaid(saidKey)) {
      logger?.error(
        { err, workspaceId: candidate.workspaceId, projectId: candidate.projectId, slug: candidate.slug },
        'project binding: the tool’s guard threw, so this project is not bound; it is asked again at every run, and this is said once a day while it lasts'
      );
    }
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Set a bound project's slug when no other project of its workspace holds it. False = the name is taken. */
async function setSlugIfFree(
  tx: DbConn,
  projectId: string,
  hubTeamId: string,
  slug: string
): Promise<boolean> {
  const updated = await tx.execute(sql`
    UPDATE projects SET slug = ${slug}, updated_at = now()
     WHERE id = ${projectId}
       AND hub_team_id = ${hubTeamId}
       AND NOT EXISTS (
         SELECT 1 FROM projects o
          WHERE o.workspace_id = projects.workspace_id AND o.slug = ${slug} AND o.id <> projects.id
       )
    RETURNING id
  `);
  return updated.rows.length > 0;
}
