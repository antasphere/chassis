import { and, eq } from 'drizzle-orm';
import { isProjectSlug, isUuidShaped } from '@antasphere/chassis-contract';
import { projects, type DbConn } from '@antasphere/chassis-db';

/**
 * A project is NAMED by its id or by its slug (chassis 2.3.0): `{id}` of every
 * project route, `--project` on a command line, a tool's own input. This is
 * the one resolution of that name to an id, inside ONE workspace.
 *
 *  - A uuid-shaped reference is an id and is returned as it is, WITHOUT a
 *    read: whether such a project exists, here, and for this caller, stays
 *    the question of the read that follows (`projectRole`, the grant
 *    predicate), which answers 404 for all three alike.
 *  - Anything else is looked up as a slug of the workspace. A slug is never
 *    uuid-shaped (`projectSlugSchema`), so the two cannot be mistaken.
 *
 * `null` = no project of this workspace carries that slug, or the text is
 * neither an id nor a slug. A resolved id grants nothing: a tool's own route
 * still asks the access rule (`projectGrantPredicate`) with it, and answers
 * 404 to whoever cannot read the project, so a READ by slug tells no more
 * than a read by id. (A slug WRITE is another matter: where members may
 * write slugs, 409 `slug_taken` says a name is held, by uniqueness itself.)
 */
export async function projectIdByRef(conn: DbConn, workspaceId: string, ref: string): Promise<string | null> {
  if (isUuidShaped(ref)) return ref.toLowerCase();
  if (!isProjectSlug(ref)) return null;
  const [row] = await conn
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.workspaceId, workspaceId), eq(projects.slug, ref)))
    .limit(1);
  return row?.id ?? null;
}
