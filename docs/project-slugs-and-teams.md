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

- **A hub that sends no `kind`** (an older hub, or a hub rolled back) teaches the chassis nothing:
  the kind and the key stored earlier stay as they are, and no project is unbound. Against a hub that
  never sent one, nothing binds and the chassis runs as 2.2 did. After a rollback, a team mirrored as
  a project's while the hub spoke is still one here, so a slug written with its key still binds to
  it.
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
  it with `null`. A slug another project of the workspace holds answers 409 `slug_taken`, which names
  that project when the caller reads it (`details.heldBy`: its id and its name).
- **Who writes a slug by hand.** On a self-hosted instance, in a workspace the tool created itself,
  and in a tool that declares `projectTeams: false`: whoever may create or manage the project. In a
  workspace a hub manages, in a tool that binds: an owner or an admin of the workspace only. A member
  is answered 403 `slug_restricted`. A slug there is a claim on a project team's name; a member who
  could write one could name a project after a team and read what that team later puts in it. A
  member's way to the project of a team they sit in is `ensure` (below). **Removing** a slug is not
  such a claim: a member who manages a project that is bound to nothing may clear its slug (`null`),
  whoever gave it.
- **A slug says a name is taken.** Where members may write slugs, 409 `slug_taken` tells a member
  that some project of the workspace carries that name, including one they cannot read. Of a project
  they cannot read it tells nothing else (no `details.heldBy`), and reading it by that slug still
  answers 404.

## 3. The binding

It runs after every pass that mirrored the teams of an organization, and inside the request that
writes a slug. In a workspace the hub manages, and nowhere else:

- **Bind.** A project bound to nothing, whose slug is the key of a project team no other project
  holds, is bound to that team: `projects.hub_team_id` takes the team's id at the hub.
- **The managed entry.** A bound project holds one `project_teams` entry for its team, at the role
  you declared, written in the same transaction as the bind: a project is never bound without it. It
  is marked `managed: true` in the members list. A change of its role and its removal answer 403
  `managed_by_hub`, to a manager and to an owner alike, with the hub's address in
  `details.manageUrl`. An owner's way out for one project is the release
  ("Releasing one project", below). Every pass writes it again, role included, so a row changed behind the routes
  is put back.
- **An entry written by hand for that same team is taken over.** One entry at the declared role is
  the rule, so a team a manager had put on the project at `manager` holds `editor` (your declared
  role) from the binding on, and the entry goes with the binding when the team is retired. The audit
  of that binding says the role the entry had (`metadata.replacedRole`). Read what would be taken
  over before a team is marked as a project's ([below](#before-existing-teams-are-marked)).
- **Follow.** The binding is by the team's id. When the team's key changes at the hub, the project's
  slug changes with it. The slug of a bound project is therefore not changed by hand: `PATCH` with
  another slug, or with `null`, answers 403 `managed_by_hub`.
- **A name that is taken.** When the team's new key is the slug of another project of the workspace,
  the binding stands and the project is not written at all: its slug stays where it was, the conflict
  is logged once and then once a day while it lasts, and every pass looks again until the name is free. A project waiting for a name
  takes nobody else's: in a chain of renames whose last name is held, every project keeps its own.
- **Unbind.** When the team is gone from the hub, or is no longer a project team, the project is
  unbound and the managed entry dropped. The project, its content, its slug and every person's own
  entry stay. A new project team of the same key binds it again.
- **Writers that meet.** Every step takes project rows in the order of their ids, so two passes at
  the same moment wait for each other and neither is ended. A rename takes the lock a slug's own
  update takes and no stronger, so a transaction of your own that inserts rows pointing at projects
  (a member, a link of your tool's) is not made to wait for it. A step that still loses a deadlock
  to a writer of your own (one that locks project rows in another order) is not an error: the pass
  says so in a warning, reads again once, and its report carries what it then wrote. Lost a second
  time, the step is left to the next pass.

Access itself did not change in kind: a person's role on a project is still the highest of their own
entry and their teams' entries, a guest holds nothing through a team, and an owner or an admin acts
as a manager everywhere (`projectGrantPredicate`).

Each change is audited as the system's own (`project.team_bind`, `project.team_unbind`,
`project.slug_follow`, actor `system`) and counted (`hub_project_bindings_total{change}`), whoever
made it. `metadata.reason` says who: `hub_reconcile` (a pass), `slug_write` (a slug written at create
or by an edit), `ensure`, or `tool` (your own `core.projects.bind`); for a request,
`metadata.byUserId` is the person whose request it was. A release is on record too
(`project.team_release`, "Releasing one project" below).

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

The guard reads; it never writes. It runs in a transaction of its own on the connection the binding
runs on (a savepoint when a slug write triggered it), and it is asked once per run for each
candidate.

**Write a guard to answer, not to throw.** A guard that throws refuses that one project for that
run: the error is logged (`project binding: the tool's guard threw`, once for a project and then
once a day while it lasts) and reported with the project at every run,
the other projects of the pass are bound, and the request that wrote the slug is answered as if the
guard had said no (the slug is written, the project stays unbound, the next pass asks again). So a
guard whose own read keeps failing keeps a project unbound: catch your read errors and decide what
they mean.

### Turning the binding off

A tool that bound projects and later declares `projectTeams: false` gets them back as its own. From
that boot on no project is answered as bound (`hubTeamId: null`), no entry as managed, and the two
refusals `managed_by_hub` never fire: the entries the binding wrote are ordinary entries a manager
changes or removes, and the slugs are changed by hand. Nothing is deleted by the switch and nobody
loses access by it. Declared again later, the binding takes up where the rows are: a project still
pointing at its team is bound again, one whose team is gone is unbound.

Two things to read before you turn it on, again or for the first time on a tool that ran with `false`:

- **Every slug written meanwhile is a claim.** While a tool binds nothing, any project manager writes
  any slug (it is only a name there). Once the tool binds, a project whose slug is the key of a
  project team is bound to that team, whoever wrote the slug: the team's people work in a project a
  member made, and its maker reads what they put there. `slug_restricted` is what prevents this on a
  tool that binds, and it was not in force. This read lists the projects the first pass would bind:

  ```sql
  SELECT w.name AS workspace, p.slug AS project, p.created_by, t.slug AS team
    FROM projects p
    JOIN workspaces w ON w.id = p.workspace_id AND w.central_account_id IS NOT NULL
    JOIN workspace_teams t
      ON t.workspace_id = p.workspace_id AND t.kind = 'project' AND t.project_key = p.slug
   WHERE p.hub_team_id IS NULL
   ORDER BY 1, 2;
  ```

  Clear the slugs that should not bind, or declare a guard that proves more than the name.

- **The export answers like the routes.** With `projectTeams: false` a project's `hubTeamId` is
  `null` in the workspace export too. The stored column is kept in the database, since it is what a
  later boot that binds again reads.

### Releasing one project

`projectTeams: false` is the exit for a whole tool. One project has its own: an owner or an admin of
the workspace releases it from its team, in the tool, with no SQL.

- **What it does.** In one transaction the team's entry is dropped, the project is bound to nothing
  and its slug is cleared. The slug goes because it is what binds: a released project that kept its
  team's key would be bound again by the next pass. The project, everything in it and every entry a
  person holds on it stay; the team's people keep only the access they hold in their own name. An
  archived project is released like a live one.
- **After it.** The team is free: it is bound to no project, and it binds to whichever project next
  carries its key. Giving the released project the slug again binds it again. On a tool that creates
  on demand (`createOnDemand: true`), the slug may be taken by a new project the next time a seated
  person asks for it: the next `ensure` of that slug by a person seated in the team, an owner or an
  admin makes a **new, empty** project for the team, and that is the team's project in the tool from
  then on. The released project and its content stay closed to the team, and giving it the slug again
  then answers `409 slug_taken`, which names the project that holds the slug, until that one is
  released in turn. To keep a team out for good, retire it or rename it at the hub: the
  release closes one project, it does not close the team's name.
- **Who may.** An owner or an admin of the workspace. A reader who is neither is answered
  `403 forbidden`, a project manager included; a project bound to no team answers
  `409 project_not_bound`; a project the caller cannot read answers 404, as everywhere.
- **Where.** `POST /api/v1/projects/{id}/release` answers `{ project, released }`, `released` holding
  the team's `hubTeamId`, the `slug` the project carried, the `team` as the tool mirrors it and the
  `role` its entry held. `client.releaseProject(ref)` in the SDK. `projects release <project>` on the
  command line: without `--yes` it changes nothing and names the team that loses its way in, with
  `--yes` it releases. There is no MCP tool for it.
- **From your own code.** `core.projects.release(workspaceId, { projectId, conn, userId })`, for a
  tool whose own record is what proved the project's name, when that record is taken away. The function
  checks no role: the code that calls it checks owner or admin itself, as the route does for its own
  callers. It returns what it undid, or null when there was
  nothing to release. Like `bind`, make it the last statement of your own transaction.
- **On record.** `project.team_release`, counted as `hub_project_bindings_total{change="released"}`.
  Through the route the line is the person's own (they are its actor), with `reason: "release"`; from
  your code it is the system's, with `reason: "tool"` and `byUserId` when you passed one. Either way
  `metadata` names the team (`hubTeamId`, `teamSlug`, `teamName`), the `slug` and the `role` held.

Use the release for one project that should not be open to its team any more, or whose team was
marked by mistake. Use `projectTeams: false` when the tool should not bind at all. A release is not a
way to rename: a bound project's slug follows its team's key, changed at the hub.

### Before existing teams are marked

A team the hub already serves becomes a project's team when the hub marks it (`kind: project`, its
key). When a project of that slug exists here, the binding then takes over any entry a manager had
written for that team (above). This read lists them, with the role each holds today, for a hub whose
project teams carry a slug of the form `project-<key>`:

```sql
SELECT w.name AS workspace, p.slug AS project, t.slug AS team, pt.role
  FROM project_teams pt
  JOIN workspace_teams t ON t.id = pt.team_id
  JOIN projects p ON p.id = pt.project_id
  JOIN workspaces w ON w.id = p.workspace_id
 WHERE t.hub_team_id IS NOT NULL
   AND t.slug LIKE 'project-%'
   AND p.hub_team_id IS DISTINCT FROM t.hub_team_id
 ORDER BY 1, 2, 3;
```

A row whose role is above the role you declare is a team that will hold less after the mark.

## 5. `ensure`: the project of a slug

`POST /api/v1/projects/ensure` with `{ "slug": "…" }` answers `{ project, created }`:

- **A project of the workspace carries the slug.** It gets its chance to bind first, then it is
  answered (200, `created: false`) when the caller reads it. When the caller does not, the answer is
  404, the same as when there is none.
- **None carries it.** One is created (201, `created: true`) only when all of this holds: the tool
  declared `createOnDemand`; the workspace is managed by a hub and mirrors a project team of that
  key; the caller is an owner or an admin, or sits in that team on a live membership that is not a
  guest's; and the binding took (your guard said yes). When the team was made at the hub a moment
  ago, the route reads the hub once and looks again before it answers 404: the caller's own teams,
  and the organization's whole team list, so an owner or an admin who is not seated in the new team
  gets the project at the first call too. That read is bounded: one forced pass per person per five
  seconds, one read of the team list per organization per second.
- **What is created** is named after the team, bound in the same transaction, and gives its creator
  no entry of their own: its people are its team's, at the role you declared.
- Two callers at once make one project. A guest is refused as on every project route (403
  `guest_forbidden`).

From the SDK: `client.ensureProject(slug)`. From the CLI: `<tool> projects ensure <slug>`.

## 6. A project on your own command line

The chassis's own routes (`/projects/{id}` and below) take the slug or the id with no work on your
side. A route or a command of YOUR tool that takes a project takes what you make it take: a path
parameter you validate as a uuid still refuses a slug, until you resolve the reference yourself.
The pieces for that:

- **In a command** (`--project <project>`): `resolveProject(client, ref)` from
  `@antasphere/chassis-cli` reads the project and prints the usual sentence when there is none; then
  call your routes with `project.id`. When the command should create the project when it is missing,
  call `client.ensureProject(slug)` instead.
- **In the SDK**: `client.resolveProject(ref)`.
- **In your server code**: `core.projects.idByRef(workspaceId, ref)` gives the id (it grants
  nothing: ask `projectGrantPredicate` with the id, as for any project).
- **When your own code writes a project's slug** (not through the chassis routes), call
  `core.projects.bind(workspaceId, { projectId })` right after, so the project binds at once instead
  of at the next pass. Inside your own transaction pass it as `conn` and make the call its last
  statement: what it changed is audited at once, and an audit line for a write you then roll back
  would stay.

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

Two more things move:

- **A route of your own at `/api/v1/projects/<one word>`.** The scope rule of the chassis now reads
  any such path as a project named by its slug: a machine key with the read scope may `GET` it and
  one with the write scope may `PATCH` it, before your own scope rule is asked. A tool that mounted
  a route of its own there (none of ours does) moves it, or names it in its own scope rule knowing
  that.
- **`<tool> projects list` prints one more column**, the slug (`-` when there is none), after the
  id. A script that cuts the text output by position reads `--json` instead.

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

One test of that suite drives `core.projects.bind` and `core.projects.release` through a booted tool,
and reads them from the tool's domain as `projects`. It runs under a test host that says so
(`projects: true` in its `ChassisTestHost`), and skips under any other (2.3.1; at 2.3.0 it failed
there). A tool that binds and wants that proof on its own composition hands `core.projects` out as
`projects` in its `services` and sets the flag; a tool that does not expose it leaves both alone.
