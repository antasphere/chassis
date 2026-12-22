import { and, eq, sql } from 'drizzle-orm';
import type { Principal } from '@antasphere/chassis-contract';
import { projects, type Db } from '@antasphere/chassis-db';
import type { Logger } from '../logger.js';
import type { WebhookEmitter } from '../webhooks/service.js';
import { projectRole } from './access.js';
import { bindWorkspaceProjects, type ProjectBindingReport, type ProjectTeamsBinding } from './binding.js';

/**
 * ENSURE: the project of a slug, for one caller (chassis 2.3.0). The one act
 * behind `POST /projects/ensure`, the SDK's `ensureProject` and the CLI's
 * `projects ensure`, and what a tool's own command runs before it puts
 * something in a project named on its command line.
 *
 *  1. A project of the workspace carries the slug. It is first given its
 *     chance to bind (a project team of that key may have appeared since the
 *     slug was written), then answered when the caller can READ it. A project
 *     the caller cannot read is `none`: the same answer as no project at all.
 *  2. No project carries it. One is CREATED, and bound in the same
 *     transaction, only when ALL of these hold:
 *       - the tool declared `createOnDemand`;
 *       - the workspace is hub-managed and mirrors a project team of that key;
 *       - the caller is an owner or an admin, or sits in that team on a live,
 *         non-guest membership (they would hold the declared role through it);
 *       - the binding took (the tool's guard, if any, said yes).
 *     The created project has NO personal manager: its people are its team's,
 *     at the declared role, and an owner or admin manages it like any other.
 *     Its name is the team's name at the hub.
 *
 * Two callers at once make one project: the unique index on the slug settles
 * it, and the loser answers the winner's project as `found`.
 */
export type EnsureOutcome = ({ kind: 'found' | 'created'; projectId: string } | { kind: 'none' }) & {
  /**
   * What the binding changed on the way, already committed, for the caller
   * to audit and count (`ProjectBindingRecorder`). A `none` may carry one: an
   * existing project was bound and the caller still does not read it.
   */
  bindings: ProjectBindingReport[];
};

interface EnsureDeps {
  webhooks: WebhookEmitter;
  logger?: Logger | undefined;
}

/** Rolls the creating transaction back when the project could not be bound. */
class NotBound extends Error {}

/** A Postgres unique violation, down drizzle's `cause` chain. */
function isUniqueViolation(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur instanceof Error && depth < 10; cur = cur.cause, depth++) {
    if ((cur as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

export async function ensureProject(
  db: Db,
  principal: Principal,
  slug: string,
  binding: ProjectTeamsBinding | null,
  deps: EnsureDeps
): Promise<EnsureOutcome> {
  if (principal.origin === 'guest') return { kind: 'none', bindings: [] };

  const existing = await findBySlug(db, principal.workspaceId, slug);
  if (existing) return answerExisting(db, principal, existing, slug, binding, deps);

  if (!binding?.createOnDemand) return { kind: 'none', bindings: [] };
  const team = await findProjectTeam(db, principal, slug);
  if (!team) return { kind: 'none', bindings: [] };

  try {
    const made = await db.transaction(async (tx) => {
      const [project] = await tx
        .insert(projects)
        .values({
          workspaceId: principal.workspaceId,
          name: team.name.trim().slice(0, 200) || slug,
          slug,
          createdBy: principal.userId
        })
        .returning({ id: projects.id });
      const report = await bindWorkspaceProjects(tx, principal.workspaceId, binding, {
        projectId: project!.id,
        logger: deps.logger
      });
      const [bound] = await tx
        .select({ hubTeamId: projects.hubTeamId })
        .from(projects)
        .where(eq(projects.id, project!.id))
        .limit(1);
      // The guard refused, or the team went between the read and the write:
      // a project nobody could reach is not left behind.
      if (!bound || bound.hubTeamId === null) throw new NotBound();
      await deps.webhooks.emit(tx, {
        workspaceId: principal.workspaceId,
        type: 'project.created',
        subjects: { project: project!.id },
        data: {
          projectId: project!.id,
          name: team.name.trim().slice(0, 200) || slug,
          createdBy: principal.userId
        }
      });
      return { projectId: project!.id, report };
    });
    return { kind: 'created', projectId: made.projectId, bindings: [made.report] };
  } catch (cause) {
    if (cause instanceof NotBound) return { kind: 'none', bindings: [] };
    if (!isUniqueViolation(cause)) throw cause;
    // Another caller made it a moment ago: answer theirs.
    const winner = await findBySlug(db, principal.workspaceId, slug);
    return winner
      ? answerExisting(db, principal, winner, slug, binding, deps)
      : { kind: 'none', bindings: [] };
  }
}

async function findBySlug(db: Db, workspaceId: string, slug: string): Promise<string | null> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.workspaceId, workspaceId), eq(projects.slug, slug)))
    .limit(1);
  return row?.id ?? null;
}

async function answerExisting(
  db: Db,
  principal: Principal,
  projectId: string,
  slug: string,
  binding: ProjectTeamsBinding | null,
  deps: EnsureDeps
): Promise<EnsureOutcome> {
  const bindings: ProjectBindingReport[] = [];
  if (binding !== null && principal.accountRef) {
    bindings.push(
      await bindWorkspaceProjects(db, principal.workspaceId, binding, { projectId, logger: deps.logger })
    );
    // The binding may have moved this project's slug to its team's new key
    // (a rename mirrored a moment ago): the project no longer carries the
    // slug asked for, and is not the answer to it.
    if ((await findBySlug(db, principal.workspaceId, slug)) !== projectId) return { kind: 'none', bindings };
  }
  return (await projectRole(db, principal, projectId)) === null
    ? { kind: 'none', bindings }
    : { kind: 'found', projectId, bindings };
}

/**
 * The project team of this key in the caller's HUB-MANAGED workspace, when
 * the caller may create its project: an owner or an admin, or a person seated
 * in it on a live, non-guest membership. null otherwise.
 */
async function findProjectTeam(
  db: Db,
  principal: Principal,
  key: string
): Promise<{ id: string; name: string } | null> {
  const operator = principal.role === 'owner' || principal.role === 'admin';
  const result = await db.execute(sql`
    SELECT t.id, t.name
      FROM workspace_teams t
      JOIN workspaces w ON w.id = t.workspace_id AND w.central_account_id IS NOT NULL
     WHERE t.workspace_id = ${principal.workspaceId}
       AND t.kind = 'project'
       AND t.hub_team_id IS NOT NULL
       AND t.project_key = ${key}
       AND (
         ${operator}
         OR EXISTS (
           SELECT 1
             FROM workspace_team_members tm
             JOIN workspace_members wm ON wm.id = tm.member_id
            WHERE tm.team_id = t.id
              AND wm.user_id = ${principal.userId}
              AND wm.workspace_id = t.workspace_id
              AND wm.is_active
              AND wm.origin <> 'guest'
         )
       )
     LIMIT 1
  `);
  const [row] = result.rows as Array<{ id: string; name: string }>;
  return row ?? null;
}
