import { z } from 'zod';
import { cursorPageQuerySchema, noControlChars, opaqueJsonChecks, plainText } from './common.js';

/**
 * A PROJECT is a subgroup of a workspace: a name, a description, members with
 * a role, and the tool's resources linked to it. The chassis owns the
 * concept; what a project HOLDS is the tool's (its own link table, its own
 * routes). A project is archived, never deleted.
 */

/**
 * The three project roles, each one containing the one before it:
 *  - `viewer`: reads the project and what is linked to it;
 *  - `editor`: viewer + writes what is linked to it, links resources of their own;
 *  - `manager`: editor + edits the project, archives it, manages its members.
 * A workspace owner or admin acts as a manager on every project.
 */
export const projectRoleSchema = z.enum(['manager', 'editor', 'viewer']);
export type ProjectRole = z.infer<typeof projectRoleSchema>;

const PROJECT_ROLE_RANK: Record<ProjectRole, number> = { viewer: 0, editor: 1, manager: 2 };

/** True when `role` is `min` or contains it (`manager` ≥ `editor` ≥ `viewer`). */
export function projectRoleAtLeast(role: ProjectRole, min: ProjectRole): boolean {
  return PROJECT_ROLE_RANK[role] >= PROJECT_ROLE_RANK[min];
}

/**
 * Serialized size cap for a project's owner-defined metadata object, in
 * JSON.stringify characters (an environment-free proxy for bytes: the
 * contract runs in browsers and Node alike).
 */
export const PROJECT_METADATA_MAX_LENGTH = 16 * 1024;

/**
 * Owner-defined structured metadata: a plain JSON object, opaque to the
 * server beyond shape and size. This is the tool's and the integrator's seam,
 * the reason no tool ever needs a column on the project. PATCH replaces the
 * whole object; merge is a client concern.
 */
export const projectMetadataSchema = opaqueJsonChecks(z.record(z.string(), z.unknown())).refine(
  (v) => JSON.stringify(v).length <= PROJECT_METADATA_MAX_LENGTH,
  `metadata must serialize to at most ${PROJECT_METADATA_MAX_LENGTH} characters`
);

const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The length cap of a project slug (a team slug's, so a key the hub accepts always fits). */
export const PROJECT_SLUG_MAX_LENGTH = 60;

/** True when the text reads as a uuid: an id, never a slug. */
export function isUuidShaped(value: string): boolean {
  return UUID_SHAPED.test(value);
}

/** True for a well-formed project slug (`projectSlugSchema`'s rule, as a predicate). */
export function isProjectSlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= PROJECT_SLUG_MAX_LENGTH &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) &&
    !UUID_SHAPED.test(value)
  );
}

/**
 * A project's SLUG: lowercase letters and digits in words joined by single
 * dashes, at most 60 characters, unique in its workspace. It is the name a
 * command line takes in place of the id (`--project acme`), and in a
 * workspace the Antasphere hub manages it is the key of the project's team
 * there. A slug never reads as a uuid: `{id}` in a project route is a slug OR
 * an id, and the two must never be mistaken for one another.
 */
export const projectSlugSchema = z.string().refine(isProjectSlug, {
  error:
    'a slug is lowercase letters and digits in words joined by single dashes, at most 60 characters, and never shaped like an id'
});

/**
 * How a project is NAMED in a route, a command or a tool input: its id (a
 * uuid) or its slug. The server resolves the slug inside the request's
 * workspace; a project the caller cannot read answers 404 either way.
 */
export const projectRefSchema = z.union([z.uuid(), projectSlugSchema]);
export type ProjectRef = z.infer<typeof projectRefSchema>;

export const projectSchema = z.object({
  id: z.string(),
  /** The project's slug, or null for a project nobody named. */
  slug: z.string().nullable(),
  /**
   * The hub id of the project team this project is bound to, or null. A bound
   * project's slug follows that team's key and its team entry is managed: both
   * are refused to a hand edit (`managed_by_hub`).
   */
  hubTeamId: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  /** Set while the project is archived: out of the default list, read-only. */
  archivedAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The CALLER's effective role (`manager` for a workspace owner or admin). */
  myRole: projectRoleSchema,
  memberCount: z.number().int()
});
export type Project = z.infer<typeof projectSchema>;

export const projectsListSchema = z.object({
  projects: z.array(projectSchema),
  nextCursor: z.string().nullable()
});
export type ProjectsList = z.infer<typeof projectsListSchema>;

/** `false` (the default) = the live projects, `true` = the archived ones, `all` = both. */
export const projectsArchivedFilterSchema = z.enum(['false', 'true', 'all']);
export type ProjectsArchivedFilter = z.infer<typeof projectsArchivedFilterSchema>;

export const projectsListQuerySchema = cursorPageQuerySchema.extend({
  archived: projectsArchivedFilterSchema.default('false')
});

export const projectCreateSchema = z.object({
  name: plainText(1, 200),
  /** Absent: the project has no slug. */
  slug: projectSlugSchema.optional(),
  description: plainText(0, 2000).optional(),
  metadata: projectMetadataSchema.optional()
});
export type ProjectCreate = z.infer<typeof projectCreateSchema>;

// Every field optional, so an empty body is refused HERE (an empty drizzle
// `.set({})` is a Postgres error, not a client mistake answered 400).
export const projectUpdateSchema = z
  .object({
    name: plainText(1, 200).optional(),
    /** `null` removes the slug. Refused on a project bound to its team at the hub (`managed_by_hub`). */
    slug: projectSlugSchema.nullable().optional(),
    /** `null` clears the description. */
    description: plainText(0, 2000).nullable().optional(),
    metadata: projectMetadataSchema.optional()
  })
  .refine(
    (v) =>
      v.name !== undefined || v.slug !== undefined || v.description !== undefined || v.metadata !== undefined,
    { error: 'at least one of name, slug, description or metadata is required' }
  );
export type ProjectUpdate = z.infer<typeof projectUpdateSchema>;

/**
 * A project's members are people AND teams, each with a role (PRDCT-2794):
 * one list, told apart by `kind`. A team entry's role is what every active
 * non-guest member of the team holds through it; a person's effective role
 * is the highest of their own entry and their teams' entries. `kind` is
 * `person` on every entry that predates teams, so a reader that never asked
 * for teams still reads what it did.
 */
export const projectPersonMemberSchema = z.object({
  kind: z.literal('person'),
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: projectRoleSchema,
  addedBy: z.string().nullable(),
  createdAt: z.string()
});
export type ProjectPersonMember = z.infer<typeof projectPersonMemberSchema>;

export const projectTeamMemberSchema = z.object({
  kind: z.literal('team'),
  teamId: z.string(),
  slug: z.string(),
  name: z.string(),
  /**
   * How many seats the team holds here, the account site's count. A
   * deactivated member keeps their seat (a pause) and holds nothing through
   * it until reactivated; the team's page shows each seat's state.
   */
  membersCount: z.number().int(),
  /** The hub's team id when the team is the account site's projection; null for the tool's own. */
  hubTeamId: z.string().nullable(),
  /**
   * True when this entry is the project's OWN team, bound from the hub: the
   * tool wrote it and keeps it, and a change or a removal by hand answers
   * `managed_by_hub`. False for a team a manager added.
   */
  managed: z.boolean(),
  role: projectRoleSchema,
  addedBy: z.string().nullable(),
  createdAt: z.string()
});
export type ProjectTeamMember = z.infer<typeof projectTeamMemberSchema>;

export const projectMemberSchema = z.discriminatedUnion('kind', [
  projectPersonMemberSchema,
  projectTeamMemberSchema
]);
export type ProjectMember = z.infer<typeof projectMemberSchema>;

export const projectMembersListSchema = z.object({
  members: z.array(projectMemberSchema),
  nextCursor: z.string().nullable()
});
export type ProjectMembersList = z.infer<typeof projectMembersListSchema>;

/**
 * Add one of the workspace's OWN active members, named by user id or by
 * email, or one of the workspace's teams by its id: exactly one of the three.
 * No invitation, no claim token, no account is ever minted here.
 */
export const projectMemberAddSchema = z
  .object({
    userId: plainText(1, 200).optional(),
    email: z.email().optional(),
    teamId: z.uuid().optional(),
    role: projectRoleSchema
  })
  .refine((v) => [v.userId, v.email, v.teamId].filter((k) => k !== undefined).length === 1, {
    error: 'exactly one of userId, email or teamId is required'
  });
export type ProjectMemberAdd = z.infer<typeof projectMemberAddSchema>;

export const projectMemberRoleSchema = z.object({ role: projectRoleSchema });
export type ProjectMemberRoleUpdate = z.infer<typeof projectMemberRoleSchema>;

/** `{id}` of every project route: the project's id or its slug. */
export const projectParamsSchema = z.object({ id: projectRefSchema });

/** A user id is Better Auth's text id, never a uuid: bounded free text, no control characters. */
export const projectMemberParamsSchema = z.object({
  id: projectRefSchema,
  userId: noControlChars(z.string().min(1).max(200))
});

/** `{id}` the project (its id or its slug) and `{teamId}` the team (a uuid). */
export const projectTeamParamsSchema = z.object({ id: projectRefSchema, teamId: z.uuid() });

/**
 * `POST /projects/ensure`: the project of a slug, made first when the tool
 * creates projects on demand and the workspace holds a project team of that
 * key the caller may act through.
 */
export const projectEnsureSchema = z.object({ slug: projectSlugSchema });
export type ProjectEnsure = z.infer<typeof projectEnsureSchema>;

export const projectEnsureResultSchema = z.object({
  project: projectSchema,
  /** True when this call created the project; false when it was already there. */
  created: z.boolean()
});
export type ProjectEnsureResult = z.infer<typeof projectEnsureResultSchema>;

/**
 * `POST /projects/{id}/release`: a bound project taken back from its team by
 * an owner or an admin of the workspace. The team's entry is dropped and the
 * project's slug cleared, so nothing binds it again until someone gives it
 * the slug again; the project and its content stay. The team is free from
 * then on, for another project of that slug.
 */
export const projectReleaseResultSchema = z.object({
  /** The project after the release: no slug, bound to no team. */
  project: projectSchema,
  released: z.object({
    /** The hub id of the team the project was bound to. */
    hubTeamId: z.string(),
    /** The slug the project carried, its team's key. */
    slug: z.string().nullable(),
    /** The team as this tool mirrors it, or null when it no longer holds one. */
    team: z.object({ id: z.string(), slug: z.string(), name: z.string() }).nullable(),
    /** The role the team's entry held on the project, or null when the entry was missing. */
    role: projectRoleSchema.nullable()
  })
});
export type ProjectReleaseResult = z.infer<typeof projectReleaseResultSchema>;
