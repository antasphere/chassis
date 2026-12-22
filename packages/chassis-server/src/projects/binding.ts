import { sql } from 'drizzle-orm';
import type { ProjectRole } from '@antasphere/chassis-contract';
import type { Db, DbConn } from '@antasphere/chassis-db';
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
 *    team's hub id), after the tool's guard, if it declared one, said yes.
 *  - **The managed entry.** A bound project holds ONE `project_teams` entry
 *    for its team, at the role the tool declares. Nobody edits or removes it
 *    by hand (`api/projects.ts` answers `managed_by_hub`), and every run here
 *    writes it again, role included.
 *  - **Follow.** The binding is by the team's hub ID. When the team's key
 *    changes at the hub, the bound project's slug moves with it.
 *  - **Unbind.** A bound project whose team is gone (or is no longer a
 *    project team) is unbound and its managed entry dropped. The project, its
 *    content and its slug stay.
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
 * its own records say carries this slug. It runs with the connection the
 * binding itself runs on; it must not write.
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
  bound: Array<{ projectId: string; slug: string; hubTeamId: string }>;
  unbound: Array<{ projectId: string; hubTeamId: string }>;
  /** A bound project whose slug followed its team's new key. */
  renamed: Array<{ projectId: string; from: string | null; to: string }>;
  /** A candidate the tool's guard refused. */
  refused: Array<{ projectId: string; slug: string; hubTeamId: string }>;
  /**
   * A bound project whose slug could NOT follow its team's key because
   * another project of the workspace holds that slug. The binding stands (it
   * is by id); the slug stays behind until the other project gives the name up.
   */
  conflicts: Array<{ projectId: string; slug: string | null; key: string }>;
  /** How many managed entries were written or had their role put back. */
  entries: number;
}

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

const emptyReport = (): ProjectBindingReport => ({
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
    report.entries === 0
  );
}

/** A Postgres unique violation, down drizzle's `cause` chain. */
function isUniqueViolation(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur instanceof Error && depth < 10; cur = cur.cause, depth++) {
    if ((cur as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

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
 * caller's write). Never throws for a row it could not settle: the row is in
 * the report and the next run asks again.
 */
export async function bindWorkspaceProjects(
  conn: DbConn,
  workspaceId: string,
  binding: ProjectTeamsBinding,
  opts: BindOptions = {}
): Promise<ProjectBindingReport> {
  const report = emptyReport();
  // A candidate the guard refused and a slug that could not follow are judged
  // ONCE per run: the next run asks again, this one does not.
  const refusedIds = new Set<string>();
  const conflictIds = new Set<string>();
  // A row unbound in one round may be a candidate in the next (its team was
  // retired and made again under the same key): the loop reads again after a
  // round that changed something, three times at most.
  for (let round = 0; round < 3; round++) {
    const actionable = await readDrift(conn, workspaceId, binding.role, opts.projectId);
    if (actionable.length === 0) break;
    let changed = false;

    // 1. Unbind: the team is gone, or is no longer a project team.
    for (const row of actionable) {
      if (row.bound_hub_team_id === null) continue;
      if (row.bound_team_id !== null && row.bound_kind === 'project') continue;
      const done = await (conn as Db).transaction(async (tx) => {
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
      });
      if (done) {
        report.unbound.push({ projectId: row.project_id, hubTeamId: row.bound_hub_team_id });
        changed = true;
      }
    }

    // 2. Follow: a bound project's slug moves to its team's key. In two
    // steps inside one transaction (every moving slug cleared, then each one
    // set), so two teams that exchanged their keys, or a chain of renames,
    // never meet the unique index half way.
    const moves = actionable.filter(
      (row) =>
        row.bound_hub_team_id !== null &&
        row.bound_team_id !== null &&
        row.bound_kind === 'project' &&
        row.bound_key !== null &&
        row.bound_key !== row.slug &&
        !conflictIds.has(row.project_id)
    );
    if (moves.length > 0) {
      await (conn as Db).transaction(async (tx) => {
        for (const row of moves) {
          await tx.execute(
            sql`UPDATE projects SET slug = NULL WHERE id = ${row.project_id} AND hub_team_id = ${row.bound_hub_team_id}`
          );
        }
        for (const row of moves) {
          const key = row.bound_key!;
          const moved = await setSlugIfFree(tx, row.project_id, row.bound_hub_team_id!, key);
          if (moved) {
            report.renamed.push({ projectId: row.project_id, from: row.slug, to: key });
            changed = true;
            continue;
          }
          // Another project of the workspace holds the name: the binding
          // stands, the slug goes back where it was (or stays empty when that
          // name was taken in this same run), and the next run asks again.
          if (row.slug !== null) await setSlugIfFree(tx, row.project_id, row.bound_hub_team_id!, row.slug);
          conflictIds.add(row.project_id);
          report.conflicts.push({ projectId: row.project_id, slug: row.slug, key });
          opts.logger?.warn(
            { workspaceId, projectId: row.project_id, slug: row.slug, key },
            'project binding: the bound project cannot take its team’s new key, another project of the workspace holds that slug'
          );
        }
      });
    }

    // 3. Bind: an unbound project whose slug is a free project team's key.
    let boundNow = 0;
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
      if (binding.guard && !(await binding.guard(candidate, conn))) {
        refusedIds.add(row.project_id);
        report.refused.push({ projectId: row.project_id, slug: row.slug, hubTeamId: row.cand_hub_team_id });
        continue;
      }
      try {
        const updated = await (conn as Db).transaction(async (tx) =>
          tx.execute(sql`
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
          `)
        );
        if (updated.rows.length > 0) {
          report.bound.push({ projectId: row.project_id, slug: row.slug, hubTeamId: row.cand_hub_team_id });
          boundNow++;
          changed = true;
        }
      } catch (cause) {
        // Another run bound this team to its project a moment ago (the unique
        // index on `hub_team_id`): the state is the one wanted.
        if (!isUniqueViolation(cause)) throw cause;
      }
    }

    // 4. The managed entries of every bound project of the scope, written or
    // put back at the declared role, in one statement.
    const needsEntry =
      boundNow > 0 ||
      actionable.some(
        (row) => row.bound_team_id !== null && row.bound_kind === 'project' && row.entry_role !== binding.role
      );
    if (needsEntry) {
      const only = opts.projectId ? sql`AND p.id = ${opts.projectId}` : sql``;
      const written = await conn.execute(sql`
        INSERT INTO project_teams (project_id, team_id, role)
        SELECT p.id, t.id, ${binding.role}
          FROM projects p
          JOIN workspaces w ON w.id = p.workspace_id AND w.central_account_id IS NOT NULL
          JOIN workspace_teams t
            ON t.hub_team_id = p.hub_team_id AND t.workspace_id = p.workspace_id AND t.kind = 'project'
         WHERE p.workspace_id = ${workspaceId}
           AND p.hub_team_id IS NOT NULL
           ${only}
        ON CONFLICT (project_id, team_id) DO UPDATE SET role = excluded.role
          WHERE project_teams.role <> excluded.role
        RETURNING id
      `);
      report.entries += written.rows.length;
      if (written.rows.length > 0) changed = true;
    }
    if (!changed) break;
  }
  return report;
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
