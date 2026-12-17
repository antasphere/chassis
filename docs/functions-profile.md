# Running a tool on function hosting (the « functions » profile, chassis 2.2.0)

A tool built on the chassis normally runs as one long-lived process: it serves requests, runs its
background jobs, fires its crons and keeps a folder on disk. The functions profile runs the same tool
where nothing stays up between two requests (Vercel functions with Neon Postgres is the host it was
built and tested for). Everything this page names is off by default: a tool that sets none of it
behaves exactly as on 2.1.

The contract a tool's code is written against (names, shapes, the three entry points) is
`docs/functions-profile-contract.md`. This page is the operator's side: what to set, what to run at
each deploy, what the bucket needs, and what is known to be different.

## What changes, in one table

| An always-on instance                                   | On functions                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Migrations run at boot (`AUTO_MIGRATE=true`)            | A **release step** runs them once per deploy, before traffic                                      |
| A worker polls the job queues and fires the crons       | A **scheduled function** calls `jobs.runDue` every minute: missed crons caught up, queues drained |
| One pool of database connections, sized for one process | Pool sizes set per instance; a **direct address** for the locks that need one session             |
| The erasure record in `DATA_DIR/erasures.jsonl`         | The erasure record in the **bucket**, one object per erased account                               |
| Uploads stream through the server                       | Large uploads go **straight to the bucket** on a presigned URL (the request body is capped)       |
| Rate limits counted in the process (or Redis)           | Counted in **Postgres** (or Redis), shared by every instance                                      |
| An uncaught exception leaves the instance answering 503 | The instance **exits**, the host starts a fresh one                                               |
| The hub's fleet list read before the first request      | Read **lazily**, so a cold start does not wait on the hub (cloud edition)                         |

## The variables

Set on every function (the request function and the scheduled one share them):

| Variable                         | Set it to                      | Why                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEPLOYMENT_PROFILE`             | `functions`                    | The boot refuses, naming every gap, unless `SERVICE_ROLE`, `AUTO_MIGRATE`, `AUTH_SECRET`, `SETUP_TOKEN`, `STORAGE_DRIVER`, `ERASURE_LOG_STORE` and `RATE_LIMIT_STORE` are set as below.                                           |
| `SERVICE_ROLE`                   | `api`                          | No poller, no cron timer: the scheduled function does that work.                                                                                                                                                                  |
| `AUTO_MIGRATE`                   | `false`                        | Migrations belong to the release step; a cold start never migrates.                                                                                                                                                               |
| `DATABASE_URL`                   | the pooled address             | What the app and the job runtime use (Neon: the `-pooler` host). `sslmode=require` is read as `verify-full`, pg's own behaviour, without its warning; the parsed env a tool's hooks receive carries the address written that way. |
| `DATABASE_DIRECT_URL`            | the direct address             | What holds one server session: the advisory locks (migrations, the job install, last-owner, hub grant, connections).                                                                                                              |
| `DATABASE_POOL_MAX`              | small, e.g. `3`                | Connections each instance's app pool may hold; instances multiply it.                                                                                                                                                             |
| `JOBS_POOL_MAX`                  | small, e.g. `2`                | The same for the job runtime's own pool.                                                                                                                                                                                          |
| `AUTH_SECRET`, `SETUP_TOKEN`     | set                            | No disk to keep a generated secret or token between instances.                                                                                                                                                                    |
| `STORAGE_DRIVER`                 | `s3` with the `S3_*` keys      | No disk that outlives the instance.                                                                                                                                                                                               |
| `ERASURE_LOG_STORE`              | `storage`                      | The erasure record must outlive the instance so a database restore never brings an erased account back.                                                                                                                           |
| `RATE_LIMIT_STORE`               | `postgres` (or Redis)          | Counters shared by every instance.                                                                                                                                                                                                |
| `UNCAUGHT_EXCEPTION`             | `exit`                         | A broken instance is replaced rather than kept answering 503.                                                                                                                                                                     |
| `FILES_DIRECT_UPLOAD`            | `true` when files can be large | The host caps a request body (Vercel: 4.5 MB); direct uploads go around the cap.                                                                                                                                                  |
| `HUB_FLEET_READ`                 | `lazy` (cloud edition)         | A cold start does not wait on the hub's fleet list.                                                                                                                                                                               |
| `DATA_DIR`                       | under `/tmp`                   | Only scratch is written there (upload spools).                                                                                                                                                                                    |
| `TRUST_PROXY`, `PUBLIC_BASE_URL` | `true`, the public address     | As on any host behind a proxy.                                                                                                                                                                                                    |
| `WORKSPACE_MODE`                 | `single` if wanted             | One workspace only (below). Not with `EDITION=cloud` in 2.2.0.                                                                                                                                                                    |

## Every deploy: the release step

Run once per deploy, before the new version takes traffic (a build step, or a one-off command
against the production database):

```ts
const report = await release(); // { migrations: { applied, onDisk }, queues: [...], tookMs }
```

It applies the migrations under their lock, installs the job runtime's schema with every queue
and schedule the tool declares, creates the runtime tables (`chassis_runtime`), and closes
everything it opened. It uses `DATABASE_DIRECT_URL` when set. It throws on any failure: the deploy
must stop there. A request function started on a database the release never ran on refuses to
boot: migrations pending, or "pg-boss is not installed".

The release also creates `chassis_runtime.rate_limits` when `RATE_LIMIT_STORE=postgres`, and
`chassis_runtime.direct_upload_completions` on every release (turning `FILES_DIRECT_UPLOAD` on
later needs no new release). It reads the same
environment as the request function and refuses the same way: give it that environment. (Outside
the profile, `AUTH_SECRET` may be absent where the release runs: it encrypts nothing and writes
nothing to `DATA_DIR`. With `DEPLOYMENT_PROFILE=functions` set, the profile's checks apply and
`AUTH_SECRET` is required.)

The app may run on a database role that cannot create anything: the release creates every runtime
table with the owner's rights, and the request function only reads and writes them. Grant that role
`USAGE` on the schema `chassis_runtime`, and the table rights through the owner's default
privileges, so a table a later release adds (or `RATE_LIMIT_STORE=postgres` turned on later) is
covered without a new grant:

```sql
GRANT USAGE ON SCHEMA chassis_runtime TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE owner IN SCHEMA chassis_runtime
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA chassis_runtime TO app;
```

Run the release before the new code serves: on such a role, `runDue` cannot make a runtime table a
release has not made yet, and refuses until the release ran.

What a failure part-way leaves: the pending migrations apply in ONE transaction (all or none);
the job install that follows is idempotent. If the install fails, the migrations stay applied and
the next release only installs. The release has no time limit of its own: the migration and
install connections carry no statement timeout, and the advisory lock waits as long as another
release holds it. A build killed by its host's time limit drops the connection, so Postgres rolls
the migration transaction back and releases the lock. A migration set too long for the build
window is applied outside it: run the release as a one-off command against the direct address.

## Every minute: the scheduled function

The host's cron calls the scheduled function every minute; it calls
`jobs.runDue({ budgetMs })`. Each call: pg-boss's maintenance pass, then every cron whose time came
since its last recorded run is sent one job (a cron missed for hours runs once, not once per
miss), then every queue is run until empty or until the budget is spent. Set `budgetMs` below the
function's maximum duration by at least the longest job (a webhook delivery's timeout): a job that
started is let finish. Protect the route with the host's cron secret. Never run it beside an
always-on `worker` or `all` instance: that one already fires the crons.

## The bucket

- **CORS** (with direct uploads): allow `PUT` from the dashboard's origin with the request headers
  `content-type` and `x-amz-checksum-sha256`. The dashboard's own policy already allows the
  bucket's origin while the switch is on, and discovery says `features.directUpload: true`.
- **Lifecycle**: expire the `uploads/` prefix after one day (direct uploads that were started and
  never completed).
- The erasure record lives under `_chassis/erasures/`: never expire it, never delete it by hand.

## The dashboard shell

Serve `index.html` through the request function, not as a static file. The chassis computes the
page's content policy from the real file at boot (it hashes the inline script); a build names
itself with the clock inside that script, so a policy written at build time never matches the
build it ships with and the page stays blank. Only the hashed assets are static.

## One-workspace mode

`WORKSPACE_MODE=single`: the workspace setup creates is the only one. Creating another is refused
(`workspace_creation_disabled`), `/me` says `workspaceMode: 'single'` and the dashboard shows no
switcher and no « new workspace ». Everyone who can sign in is a member of that workspace: on a
self-hosted instance an account exists only through setup (the owner) or through an invitation to
it, so nobody is left outside it and nobody has a second one to go to. A boot on a database that already holds more
than one workspace is refused, naming the count. Going back to `multi` undoes nothing and needs
nothing.

## Known differences and risks

- **Direct uploads** cannot keep everything the streamed upload does: the bytes are not counted by
  the server while they arrive (the bucket enforces the signed size and checksum, and the server
  re-checks both at the completion); one object is at most 5 GB; with a store that keeps no
  checksum, the completion re-reads the whole object.
- **The erasure record on storage**: each cold start lists `_chassis/erasures/` and reads every
  object, so the read grows with the number of erased accounts.
- **Moving an always-on instance to functions**: the always-on clock keeps no record of its runs,
  so the first `runDue` on such a database runs each cron whose last due time is later than the
  cron's installation once, at once (a nightly purge, for instance, runs at the first call).
- **A failed boot retried**: from 2.2.0 a boot that throws closes every pool and connection it had
  opened, so the request function may retry it on the next request.
- **An invalid environment ends the process**: a missing or invalid variable (a gap of the
  functions profile included) prints the table of problems and exits 1, in the request function and
  in the release alike, as in 2.1; the host then reports the function as failed. Only a new deploy
  mends it, so nothing retries it.
- **The lazy fleet read** makes one extra read of the hub's fleet list about a minute after a cold
  start.
- **The Postgres rate-limit store** uses named prepared statements through the pooled address.
  Neon's pooler accepts them; an older transaction-mode pooler may not. Checked at the first real
  deploy.
- **The pooled address's startup parameters**: the app pool sends `statement_timeout` and
  `idle_in_transaction_session_timeout` when it connects; a transaction-mode pooler that refuses
  unknown startup parameters would refuse the connection. Checked at the first real deploy.
