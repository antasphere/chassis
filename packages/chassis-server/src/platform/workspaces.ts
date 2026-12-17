import { count, sql } from 'drizzle-orm';
import { workspaceMembers, workspaces, type DbConn } from '@antasphere/chassis-db';

/**
 * The one-workspace mode's creation lock (PRDCT-6525): a single bigint key,
 * which never meets the two-key locks of the creation route or the
 * connections (Postgres keeps the two forms apart).
 */
const SINGLE_WORKSPACE_LOCK_KEY = 7432_0060_01;

/**
 * A creation refused because the instance runs one workspace
 * (`WORKSPACE_MODE=single`) and already holds it. Its code is the creation
 * route's own refusal, `workspace_creation_disabled`.
 */
export class WorkspaceCreationDisabledError extends Error {
  readonly code = 'workspace_creation_disabled' as const;
  constructor() {
    super('This instance holds one workspace (WORKSPACE_MODE=single): another cannot be created');
    this.name = 'WorkspaceCreationDisabledError';
  }
}

export interface WorkspaceServiceOptions {
  /**
   * `WORKSPACE_MODE=single`: `create` makes the first workspace (setup's)
   * and refuses every later one, whoever calls it. Absent = `multi`.
   */
  single?: boolean | undefined;
}

/**
 * Workspace lifecycle — the template's one creation path (ADR 014). Setup
 * creates the FIRST workspace through it; products that open their own
 * workspace-creation flow (a hub's sign-up, a cloud edition's lazy org
 * projection) call it via the platform registry instead of hand-rolling
 * the two inserts. The template exposed no HTTP endpoint for this (workspace
 * creation is a product decision); the chassis took that decision with
 * `POST /workspaces` (api/workspaces.ts, PRDCT-2444): sessions only, capped
 * per person, and still through THIS service — never a second insert path.
 */
export class WorkspaceService {
  private readonly single: boolean;

  constructor(
    private readonly db: DbConn,
    options: WorkspaceServiceOptions = {}
  ) {
    this.single = options.single === true;
  }

  /**
   * Create a workspace with `ownerUserId` as its ACTIVE OWNER — one unit:
   * pass a transaction handle (`conn`) to join an enclosing transaction
   * (setup does), or omit it to run the two inserts on this service's
   * connection inside their own transaction when it supports one. In
   * one-workspace mode a workspace already there refuses it
   * (`WorkspaceCreationDisabledError`), under a lock two creations share.
   */
  async create(name: string, ownerUserId: string, conn: DbConn = this.db): Promise<{ workspaceId: string }> {
    const run = async (tx: DbConn) => {
      if (this.single) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${SINGLE_WORKSPACE_LOCK_KEY}::bigint)`);
        const [held] = await tx.select({ n: count() }).from(workspaces);
        if ((held?.n ?? 0) > 0) throw new WorkspaceCreationDisabledError();
      }
      const [workspace] = await tx.insert(workspaces).values({ name }).returning({ id: workspaces.id });
      if (!workspace) throw new Error('workspace insert returned no row');
      await tx.insert(workspaceMembers).values({
        workspaceId: workspace.id,
        userId: ownerUserId,
        role: 'owner'
      });
      return { workspaceId: workspace.id };
    };
    // A DbConn may already BE a transaction (no .transaction on the type);
    // when the caller hands us a plain Db, wrap the pair so a workspace can
    // never exist without its owner membership.
    if ('transaction' in conn && typeof conn.transaction === 'function') {
      return conn.transaction(async (tx) => run(tx));
    }
    return run(conn);
  }
}
