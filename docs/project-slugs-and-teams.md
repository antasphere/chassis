# Project slugs and project teams

A project in a tool has an id and a name. Since 2.3.0 it may also have a **slug**: a short name,
unique in its workspace, by which the project is called in an address, a command and an agent call.
And in a workspace a hub manages, a project whose slug is the key of one of the hub's **project
teams** is bound to that team by the chassis: the people seated in the team at the hub hold a role
on the project in your tool, and nobody writes that grant in the tool.

| You want                                                 | You do                                   | Then                                                         |
| -------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------ |
| the fleet's rule: one project, one team, every tool      | nothing                                  | a project binds to the team of its slug, at `editor`         |
| another role for the team, or projects created on demand | declare the `projectTeams` slot          | the team holds that role; `ensure` creates a missing project |
| a say before one of your projects is bound               | give the slot a `guard`                  | the chassis asks it before every binding                     |
| no binding at all                                        | `projectTeams: false`                    | slugs work, no project team ever reaches a project by itself |
| a project named on your own command line                 | call `resolveProject` or `ensureProject` | your command takes the slug or the id                        |

## 1. What the hub sends, and what the chassis keeps

Every team the hub serves may carry two fields: `kind` (`team` or `project`) and `projectKey` (the
project's key, for a project's team). The chassis reads them in one place (`parseTeams`) and keeps
them on the mirrored team (`workspace_teams.kind`, `.project_key`). The teams routes answer them
(`kind`, `projectKey` on every team). A hub serves the two fields from its contract 0.24.1 on
(`@antasphere/contract`).

- **A hub that sends no `kind`** (an older hub, or a hub rolled back) changes nothing: the stored kind
  stays, no project is bound, no project is unbound. The chassis runs against it as 2.2 did.
- **A project team whose key is not a slug** (absent, malformed, shaped like an id) is read as an
  ordinary team and said in the log. It binds nothing.

## 2. The slug

`projects.slug` is nullable and unique in its workspace. It is lowercase letters, digits and single
hyphens, 60 characters at most, and never shaped like an id (a uuid): that last rule is what lets
one place take either.

- **Every `/projects/{id}` route takes the id or the slug.** The server tells them apart by shape,
  so the SDK, the CLI and the agent tools pass what they were given. A slug that names nothing the
  caller reads answers 404, like an id.
- `POST /projects` takes an optional `slug`; `PATCH /projects/{id}` sets one, changes it, or removes
  it with `null`. A slug another project of the workspace holds answers 409 `slug_taken`.
- **Who writes a slug by hand.** On a self-hosted instance, in a workspace the tool created itself,
  and in a tool that declares `projectTeams: false`: whoever may create or manage the project. In a
  workspace a hub manages, in a tool that binds: an owner or an admin of the workspace only. A member
  is answered 403 `slug_restricted`. A slug there is a claim on a project team's name; a member who
  could write one could name a project after a team and read what that team later puts in it. A
  member's way to the project of a team they sit in is `ensure` (below).

## 3. The binding

It runs after every pass that mirrored the teams of an organization, and inside the request that
writes a slug. In a workspace the hub manages, and nowhere else:

- **Bind.** A project bound to nothing, whose slug is the key of a project team no other project
  holds, is bound to that team: `projects.hub_team_id` takes the team's id at the hub.
- **The managed entry.** A bound project holds one `project_teams` entry for its team, at the role
  you declared. It is marked `managed: true` in the members list. A change of its role and its
  removal answer 403 `managed_by_hub`, to a manager and to an owner alike, with the hub's address in
  `details.manageUrl`. Every pass writes it again, role included, so a row changed behind the routes
  is put back.
- **Follow.** The binding is by the team's id. When the team's key changes at the hub, the project's
  slug changes with it. The slug of a bound project is therefore not changed by hand: `PATCH` with
  another slug, or with `null`, answers 403 `managed_by_hub`.
- **A name that is taken.** When the team's new key is the slug of another project of the workspace,
  the binding stands, the slug stays where it was, the conflict is logged, and every pass tries again
  until the name is free.
- **Unbind.** When the team is gone from the hub, or is no longer a project team, the project is
  unbound and the managed entry dropped. The project, its content, its slug and every person's own
  entry stay. A new project team of the same key binds it again.

Access itself did not change in kind: a person's role on a project is still the highest of their own
entry and their teams' entries, a guest holds nothing through a team, and an owner or an admin acts
as a manager everywhere (`projectGrantPredicate`).

Each change is audited as the system's own (`project.team_bind`, `project.team_unbind`,
`project.slug_follow`, actor `system`, `metadata.reason: 'hub_reconcile'`) and counted
(`hub_project_bindings_total{change}`).

Two things to know before you rely on it:

- An owner or an admin who gives a project a slug **before** the team of that key exists has the
  project bound when the team appears. Same name, same thing: that is the rule. A tool that must
  prove more than the name declares a guard.
- A project whose team was retired **keeps its slug**. While it does, `ensure` for that slug answers
  that project (to who reads it) and creates nothing. An owner or an admin clears the slug, or a new
  team of that key binds the project again.

## 4. Declare the slot

```ts
export const tool: ToolDefinition<Env, Domain> = {
  // …
  projectTeams: {
    role: 'editor', // what the project's team holds on its project: viewer, editor or manager
    createOnDemand: true, // `ensure` may create a missing project from an existing project team
    guard: async (candidate, { db, getTool }) => {
      // candidate: { workspaceId, projectId, slug, teamId, hubTeamId }
      // true binds; false leaves the project as it is, and the question comes back at the next pass
      return getTool()?.records.isTheProjectOf(candidate.projectId, candidate.slug) ?? false;
    }
  }
};
```

- **Absent**: the tool binds, at `editor`, creates nothing on demand, asks no guard.
- **`false`**: the tool binds nothing. For the tool that writes the project teams itself, or one where
  a project grants nothing worth sharing by team.
- A value the type would refuse (a role outside the three, a guard that is no function) stops the
  boot, naming the field.

The guard reads; it never writes. It runs on the connection the binding runs on, which is a
transaction when a slug write triggered it. It is asked once per run for each candidate.

## 5. `ensure`: the project of a slug

`POST /api/v1/projects/ensure` with `{ "slug": "…" }` answers `{ project, created }`:

- **A project of the workspace carries the slug.** It gets its chance to bind first, then it is
  answered (200, `created: false`) when the caller reads it. When the caller does not, the answer is
  404, the same as when there is none.
- **None carries it.** One is created (201, `created: true`) only when all of this holds: the tool
  declared `createOnDemand`; the workspace is managed by a hub and mirrors a project team of that
  key; the caller is an owner or an admin, or sits in that team on a live membership that is not a
  guest's; and the binding took (your guard said yes). When the team was made at the hub a moment
  ago, the route refreshes the caller's teams once and looks again.
- **What is created** is named after the team, bound in the same transaction, and gives its creator
  no entry of their own: its people are its team's, at the role you declared.
- Two callers at once make one project. A guest is refused as on every project route (403
  `guest_forbidden`).

From the SDK: `client.ensureProject(slug)`. From the CLI: `<tool> projects ensure <slug>`.

## 6. A project on your own command line

Your tool's commands and routes that take a project take the slug or the id with no work on your
side:

- **In a command** (`--project <project>`): `resolveProject(client, ref)` from
  `@antasphere/chassis-cli` reads the project and prints the usual sentence when there is none; then
  call your routes with `project.id`. When the command should create the project when it is missing,
  call `client.ensureProject(slug)` instead.
- **In the SDK**: `client.resolveProject(ref)`.
- **In your server code**: `core.projects.idByRef(workspaceId, ref)` gives the id (it grants
  nothing: ask `projectGrantPredicate` with the id, as for any project).
- **When your own code writes a project's slug** (not through the chassis routes), call
  `core.projects.bind(workspaceId, { projectId })` right after, inside the same transaction when you
  have one (`conn`), so the project binds at once instead of at the next pass.

## 7. Adopting it

The release adds four columns to two chassis tables, so a tool generates one additive migration
from the installed schema (`project_team_binding`): `projects.slug`, `projects.hub_team_id`,
`workspace_teams.kind` (default `team`), `workspace_teams.project_key`, two partial unique indexes,
one index and two checks. Nothing is backfilled: existing projects have no slug and are bound to
nothing until someone gives them one.

The wire grows and nothing is removed: `slug` and `hubTeamId` on a project, `managed` on a team
entry of a project, `kind` and `projectKey` on a team. A test of your own that pins a whole body
takes the new keys. A request for `/projects/<something that is no id>` answered 400 before; a
well-formed slug that names nothing now answers 404.

## 8. Testing it

`FakeHub` serves the two fields when a fixture gives them, and stays silent when it does not, which
is how an older hub is played:

```ts
hub.setOrgTeams(ORG, [{ id, slug: 'project-acme', name: 'Acme', kind: 'project', projectKey: 'acme' }]);
```

`createTestApp(db, env, { projectTeams: { createOnDemand: true } })` boots the app with a slot of
your choosing, whatever your tool declares, so a suite can prove each declaration.
`test/integration/project-team-binding.test.ts` of the installed package is the worked example, and
it runs against your own tool with the rest of the chassis suite.
