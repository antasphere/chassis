import type { ProjectRole } from '@antasphere/chassis-contract';
import { projectRoleSchema } from '@antasphere/chassis-contract';
import type { Db, DbConn } from '@antasphere/chassis-db';
import type { Logger } from '../logger.js';
import {
  bindWorkspaceProjects,
  emptyBindingReport,
  releaseProjectBinding,
  type ProjectBindingCandidate,
  type ProjectBindingRecorder,
  type ProjectBindingReport,
  type ProjectRelease,
  type ProjectTeamsBinding
} from './binding.js';
import { projectIdByRef } from './ref.js';

/**
 * The tool's say before one of its projects is bound to a project team
 * (`projects/binding.ts`): true binds, false leaves the project as it is and
 * the question comes back on the next run. For a tool that must prove more
 * than the name (that the project is the one its own records give this slug).
 * `db` is the connection the binding runs on, a transaction when a slug write
 * triggered it; `getTool` is the tool's services, late-bound like the jobs
 * slot's. A guard reads; it never writes.
 */
export type ProjectTeamsGuard<TDomain> = (
  candidate: ProjectBindingCandidate,
  ctx: { db: DbConn; getTool: () => TDomain | null }
) => boolean | Promise<boolean>;

/**
 * The `projectTeams` slot of the tool definition (chassis 2.3.0): whether the
 * tool's projects take the hub's project teams, and how.
 *
 *  - ABSENT: the tool binds, at `editor`, and creates nothing on demand. The
 *    rule of the fleet is "one project, one team, every tool"; a tool that
 *    says nothing follows it.
 *  - `false`: the tool binds NOTHING. Its projects keep their slugs and no
 *    project team ever reaches one by itself (the tool that writes the
 *    project teams itself, or one where a project grants nothing).
 *  - an object: `role` is what the project's team holds on its project
 *    (default `editor`); `createOnDemand` lets `ensure` create a missing
 *    project from an existing project team (default false); `guard` is asked
 *    before every binding.
 */
export type ProjectTeamsDeclaration<TDomain> =
  | false
  | {
      role?: ProjectRole | undefined;
      createOnDemand?: boolean | undefined;
      guard?: ProjectTeamsGuard<TDomain> | undefined;
    };

/**
 * The slot, checked and resolved once at boot. null = the tool binds nothing.
 * A value the type would refuse (plain JS, a cast) stops the boot naming it,
 * like every other slot: a role outside the three would otherwise fail the
 * first binding's insert on the table's CHECK, long after the deploy.
 */
export function resolveProjectTeams<TDomain>(
  declaration: ProjectTeamsDeclaration<TDomain> | undefined,
  getTool: () => TDomain | null
): ProjectTeamsBinding | null {
  if (declaration === false) return null;
  const decl = declaration ?? {};
  if (typeof decl !== 'object' || decl === null) {
    throw new Error(
      'tool definition: projectTeams is `false` or an object ({ role, createOnDemand, guard })'
    );
  }
  const role = decl.role ?? 'editor';
  if (!projectRoleSchema.safeParse(role).success) {
    throw new Error('tool definition: projectTeams.role is one of viewer, editor, manager');
  }
  if (decl.createOnDemand !== undefined && typeof decl.createOnDemand !== 'boolean') {
    throw new Error('tool definition: projectTeams.createOnDemand is a boolean');
  }
  if (decl.guard !== undefined && typeof decl.guard !== 'function') {
    throw new Error('tool definition: projectTeams.guard is a function');
  }
  const guard = decl.guard;
  return {
    role,
    createOnDemand: decl.createOnDemand === true,
    ...(guard
      ? {
          guard: (candidate: ProjectBindingCandidate, conn: DbConn) => guard(candidate, { db: conn, getTool })
        }
      : {})
  };
}

/**
 * What a tool's services get as `core.projects` (chassis 2.3.0): the two acts
 * a tool needs when it handles projects in its own code rather than through
 * the chassis routes.
 */
export interface ToolProjects {
  /** The tool's `projectTeams` slot, resolved; null when the tool binds nothing. */
  readonly binding: ProjectTeamsBinding | null;
  /**
   * The id of the project a reference names in a workspace: an id as it is, a
   * slug looked up. null = no such slug. It grants nothing: ask the access
   * rule (`projectGrantPredicate`) with the id, as for any project.
   */
  idByRef(workspaceId: string, ref: string, conn?: DbConn): Promise<string | null>;
  /**
   * Run the binding for a workspace, or for one project of it: what a tool
   * calls right after it wrote a project's slug ITSELF (the chassis routes do
   * it on their own). Does nothing, and says so with an empty report, on a
   * tool that binds nothing and in a workspace the hub does not manage.
   * What it changed is audited and counted at once, like any binding: when
   * you pass your own transaction as `conn`, make this its last statement,
   * since an audit line written for a write you then roll back would stay.
   */
  bind(workspaceId: string, opts?: { projectId?: string; conn?: DbConn }): Promise<ProjectBindingReport>;
  /**
   * Release one bound project from its team, from the tool's own code (the
   * chassis route `POST /projects/{id}/release` does it for an owner or an
   * admin): for a tool whose own record is what proved the project's name,
   * when that record is taken away. The team's entry is dropped, the binding
   * undone and the project's slug cleared, so no later run binds it again;
   * the project and its content stay. Returns what was undone, or null when
   * there was nothing to release (no such project here, a project bound to
   * no team, a tool that binds nothing). The function checks no role: the
   * code that calls it checks owner or admin itself (the route does, this
   * does not). It is audited
   * (`project.team_release`) and counted at once, with `userId` as the
   * person whose act it was when you pass one: with your own transaction as
   * `conn`, make this its last statement, as for `bind`.
   */
  release(
    workspaceId: string,
    opts: { projectId: string; conn?: DbConn; userId?: string }
  ): Promise<ProjectRelease | null>;
}

export function createToolProjects(deps: {
  db: Db;
  binding: ProjectTeamsBinding | null;
  logger: Logger;
  /** Cloud only: audits and counts what a run changed (the reconciler's recorder). */
  record?: ProjectBindingRecorder | undefined;
}): ToolProjects {
  return {
    binding: deps.binding,
    idByRef: (workspaceId, ref, conn) => projectIdByRef(conn ?? deps.db, workspaceId, ref),
    bind: async (workspaceId, opts = {}) => {
      if (deps.binding === null) {
        return emptyBindingReport();
      }
      const report = await bindWorkspaceProjects(opts.conn ?? deps.db, workspaceId, deps.binding, {
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        logger: deps.logger
      });
      await deps.record?.(workspaceId, report, { reason: 'tool' });
      return report;
    },
    release: async (workspaceId, opts) => {
      if (deps.binding === null) return null;
      const released = await releaseProjectBinding(opts.conn ?? deps.db, workspaceId, opts.projectId);
      if (released === null) return null;
      await deps.record?.(
        workspaceId,
        { ...emptyBindingReport(), released: [released] },
        { reason: 'tool', ...(opts.userId ? { userId: opts.userId } : {}) }
      );
      return released;
    }
  };
}
