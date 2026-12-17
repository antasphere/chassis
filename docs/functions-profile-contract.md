# The functions profile: the contract a tool codes against (chassis 2.2.0, PRDCT-6525)

This file is the seam between the chassis and a tool that runs on function hosting (Vercel
functions + Neon Postgres, nothing always on). It names the variables, the functions and the
entry points. It lives on the branch `lane/chassis-functions` until 2.2.0 is released; every
change to it is announced to the tab « Lane · product-template ». The long form for an operator is
`docs/functions-profile.md`.

Status: every item below is **fixed** and built on the branch (all three builders merged, the
chassis gates green on `b92172a`, 16 December 2026). Only section 7 stays open: what needs the real
host to check.

## 1. Every addition is off unless set

A tool that upgrades to 2.2.0 and sets none of the variables below behaves exactly as on 2.1.2.

## 2. The variables

| Variable              | Values (default first)               | What it does                                                                                                                                                                                                                                                                              | Status |
| --------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `DATABASE_DIRECT_URL` | unset, or a Postgres URL             | The direct (unpooled) address for what holds one server session: the session advisory locks (migrations, the job install, last-owner, hub grant, connections) and the release step. `DATABASE_URL` stays the pooled one the app and the job runtime use. Unset = `DATABASE_URL` for both. | fixed  |
| `DATABASE_POOL_MAX`   | `10`, 1 to 500                       | Connections the app's pool may hold per instance.                                                                                                                                                                                                                                         | fixed  |
| `JOBS_POOL_MAX`       | `10`, 1 to 500                       | Connections the job runtime's own pool (pg-boss) may hold per instance.                                                                                                                                                                                                                   | fixed  |
| `DEPLOYMENT_PROFILE`  | unset, `functions`                   | `functions` refuses the boot, naming every gap, unless: `SERVICE_ROLE=api`, `AUTO_MIGRATE=false`, `AUTH_SECRET` set, `SETUP_TOKEN` set, `STORAGE_DRIVER=s3`, `ERASURE_LOG_STORE=storage`, and rate limits shared (`RATE_LIMIT_STORE=postgres`, or Redis).                                 | fixed  |
| `UNCAUGHT_EXCEPTION`  | `close`, `exit`                      | `exit`: an exception nothing caught is logged and the process ends (the host starts a fresh instance) instead of the instance answering 503 until restarted.                                                                                                                              | fixed  |
| `WORKSPACE_MODE`      | `multi`, `single`                    | `single`: one workspace, see section 5. Refused with `EDITION=cloud` in 2.2.0 (ruled, section 7).                                                                                                                                                                                         | fixed  |
| `RATE_LIMIT_STORE`    | unset, `memory`, `redis`, `postgres` | Unset = 2.1's rule (Redis when `REDIS_URL` is set, else memory). `postgres`: counters shared between instances in the app's database, no Redis.                                                                                                                                           | fixed  |
| `ERASURE_LOG_STORE`   | `data-dir`, `storage`                | `storage`: the erasure record goes to the storage driver's bucket instead of `DATA_DIR/erasures.jsonl` (a legacy file is still read when present).                                                                                                                                        | fixed  |
| `FILES_DIRECT_UPLOAD` | `false`, `true`                      | Presigned direct-to-bucket uploads beside the streamed one. Needs `STORAGE_DRIVER=s3`. Section 6.                                                                                                                                                                                         | fixed  |
| `HUB_FLEET_READ`      | `boot`, `lazy`                       | Cloud edition only: `lazy` starts the hub fleet read without waiting for it, so a cold start does not wait on the hub.                                                                                                                                                                    | fixed  |

Unchanged variables the profile needs set (the trial's list): `SERVICE_ROLE=api`,
`AUTO_MIGRATE=false`, `AUTH_SECRET`, `SETUP_TOKEN`, `STORAGE_DRIVER=s3` with the `S3_*` keys,
`DATA_DIR` under `/tmp` (only scratch is written there: upload spools), `TRUST_PROXY=true`,
`PUBLIC_BASE_URL`.

## 3. The entry points a tool writes (three files)

The tool's `apps/server/src/boot.ts` keeps `boot` and adds `release` (one line each, from
`createPlatform`):

```ts
const platform = createPlatform(theTool);
export const boot = (source?: NodeJS.ProcessEnv, overrides?: BootOverrides) =>
  platform.boot(source, overrides);
export const release = (source?: NodeJS.ProcessEnv, overrides?: BootOverrides) =>
  platform.release(source, overrides);
```

**The request function** (one boot per instance, memoised; a failed boot is not cached, and from
2.2.0 a failed boot closes every pool and connection it had opened before it throws, PRDCT-6532,
so retrying on the next request leaks nothing):

```ts
let booted: Promise<BootResult> | null = null;
const instance = () =>
  (booted ??= boot().catch((e) => {
    booted = null;
    throw e;
  }));
export async function fetch(request: Request): Promise<Response> {
  return (await instance()).app.fetch(request);
}
```

**The scheduled function** (a cron every minute; same boot, same role `api`):

```ts
export async function GET(request: Request): Promise<Response> {
  // the tool checks its cron secret here (Vercel sends Authorization: Bearer $CRON_SECRET)
  const report = await (await instance()).jobs.runDue({ budgetMs: 50_000 });
  return Response.json(report);
}
```

**The release step** (once per deploy, before traffic; a build step or a one-off command):

```ts
const report = await release(); // applies migrations, installs the job schema and queues, then closes everything
```

**An invalid environment ends the process, by design (ruled 16 December 2026).** A missing or
invalid variable, a `DEPLOYMENT_PROFILE=functions` gap included, prints the table of every problem
on stderr and exits with code 1, in `boot()` and in `release()` alike, exactly as in 2.1. It is the
one failure that never throws: a configuration error is the same at every retry and only a new
deploy mends it, so the instance ends and the host reports the function as failed (Vercel answers
its own 500, not the entry's). Every other failure of a boot throws, closes what it opened, and is
retried by the next request.

## 4. The functions

### `platform.release(source?, overrides?): Promise<ReleaseReport>` (fixed)

Runs, with `DATABASE_DIRECT_URL` when set: the migrations under the advisory lock, then the job
runtime's install (pg-boss schema, every queue and schedule the tool declares, the runtime tables
of section 4.3), then closes every pool and timer it opened. It serves nothing and runs no job.
`AUTO_MIGRATE` and `SERVICE_ROLE` are ignored by it. Throws on any failure (the deploy must stop),
except an invalid environment (below),
a database AHEAD of the image included. It creates `chassis_runtime.rate_limits` too when
`RATE_LIMIT_STORE=postgres`. It parses the same environment as the boot: with
`DEPLOYMENT_PROFILE=functions` set, `AUTH_SECRET` is required there too (without the profile it may
be unset: the release encrypts nothing and writes nothing to `DATA_DIR`).

```ts
interface ReleaseReport {
  migrations: { applied: number; onDisk: number }; // applied = how many this run applied
  queues: string[]; // every queue installed, chassis and tool
  tookMs: number;
}
```

### `BootResult.jobs.runDue(options): Promise<RunDueReport>` (fixed)

```ts
runDue(options: { budgetMs: number; signal?: AbortSignal }): Promise<RunDueReport>;

interface RunDueReport {
  stoppedBy: 'drained' | 'budget' | 'signal';
  crons: Array<{ queue: string; dueAt: string }>;               // the cron runs it sent (catch-up included)
  queues: Record<string, { completed: number; failed: number }>; // what it ran, per queue
  tookMs: number;
}
```

`queues` names only the queues the call ran something on. `budgetMs` must be a positive, finite
number (a `TypeError` before any work otherwise). The maintenance pass and the due crons run even
when the budget is already spent; only the drain stops on it.

In order: pg-boss's maintenance pass (expire jobs whose run timed out, archive, drop); every cron
whose last fire time is after its last recorded run is sent ONE job (a cron missed several times
while nothing ran runs once, not once per miss), the record advanced in the same transaction so two
concurrent calls never send it twice; then every declared queue (the chassis' and the tool's, its
one-off timers included) is fetched and run, each queue at its declared concurrency, until every
queue is empty or `budgetMs` has passed or `signal` aborts. A handler that started is let finish:
leave a margin of the longest handler (a webhook delivery's timeout) between `budgetMs` and the
function's own maximum duration. Works in every `SERVICE_ROLE`; meant for `api`, where no poller
runs. Do not combine it with an always-on `worker` or `all` instance (that one already fires the
crons).

### 4.3 The runtime tables (fixed)

Outside the tool's migrations, in a schema of their own, `chassis_runtime`, created by the release
step (and by `runDue` if absent): `chassis_runtime.cron_runs` (the last run of each cron) and
`chassis_runtime.direct_upload_completions` (one recorded upload per completion token: a second
completion of the same token answers 400 `invalid_token`), whatever `FILES_DIRECT_UPLOAD` says,
so turning the switch on later needs no new release (rc.4); with `RATE_LIMIT_STORE=postgres`,
`chassis_runtime.rate_limits`. A tool's drizzle migrations never see
them; a tool that does not use the profile never gets them. Each is read before it is created, so
an app role with no right to create passes once the release made them (fixed in rc.2).

## 5. One-workspace mode (`WORKSPACE_MODE=single`, fixed)

Server side:

- The one workspace is the one setup creates. `POST /api/v1/workspaces` is refused for everyone
  with the existing code `workspace_creation_disabled` (403), and `/me.canCreateWorkspace` is false.
- `/me` carries a new field `workspaceMode: 'multi' | 'single'` (absent from an older server: read
  it as `multi`). The dashboard keys on it: no switcher, no « new workspace », no way to another
  workspace.
- People get in as today on the self-hosted edition: by an invitation, which in this mode can only
  be to the one workspace. A person removed from the workspace is not let back in by the mode.
- A boot in `single` mode on an instance that already holds more than one workspace is refused,
  naming the count. Back to `multi` at any time: nothing to undo.

## 6. Direct uploads (`FILES_DIRECT_UPLOAD=true`, fixed)

1. `POST /api/v1/files/direct-uploads` with `{ originalName, contentType, sizeBytes, sha256 }`
   (the hex SHA-256 of the bytes): the same checks as the streamed upload (scope, size cap, the
   priced action), answers 201 `{ url, method: 'PUT', headers, expiresAt, token }`.
2. The client sends the bytes to `url` with exactly `headers` (the signed size, type and SHA-256
   checksum: the bucket refuses other bytes or another size).
3. `POST /api/v1/files/direct-uploads/complete` with `{ token }`: the server checks the object
   (size, checksum; it re-reads and hashes it when the bucket keeps no checksum), moves it under its
   content address, records the file and its uploader, and answers like the streamed upload
   (`{ file, deduplicated }`).

With the switch on, discovery (`GET /api/v1/instance`) carries `features.directUpload: true`, and
the dashboard's Content-Security-Policy adds the bucket's exact origin to `connect-src` (read from
a presigned address at boot, so it is the origin the starts answer; rc.4, PRDCT-6539). With the
switch off (or `STORAGE_DRIVER` not `s3`) `features.directUpload` is absent, the policy is the
2.1 one byte for byte, and both routes answer 404 `direct_upload_unavailable`; the SDK has `uploadFileDirect(name, bytes, contentType)` (the three steps) and the two
calls apart (`startDirectUpload`, `completeDirectUpload`).

The URL and the token last 15 minutes, and the token records one upload: a completion that
recorded nothing gives it back (the client may PUT again and complete), a recorded one keeps it. The bytes wait under `uploads/<workspace>/<id>` until the
completion moves them; the staging object is deleted at the completion, success or not.

The bucket needs:

- a CORS rule allowing `PUT` from the dashboard's origin with the request headers `content-type`
  and `x-amz-checksum-sha256` (the two signed headers a browser sends; `content-length` is set by
  the browser itself);
- a lifecycle rule expiring the `uploads/` prefix after a day (abandoned uploads).

What the direct path cannot keep from the streamed one: the bytes are not scanned or counted by the
server while they arrive (the bucket enforces the signed size and checksum instead, and the server
re-checks both at the completion); one object is at most 5 GB (the bucket's single-copy limit at
the move); the completion re-reads the whole object when the bucket kept no checksum (a store
without checksums, such as an older MinIO).

## 6.1 Database addresses (rc.4)

`DATABASE_URL` and `DATABASE_DIRECT_URL` with `sslmode=prefer`, `require` or `verify-ca` are read
as `sslmode=verify-full`: what pg 8 already does with those three (it warns at every process start
that pg 9 will not). The TLS check is the same; the warning is gone. An address with
`uselibpqcompat=true` is left as written. The parsed env carries the address written that way: a
tool that hands `env.DATABASE_URL` to a libpq client (psql, pg_dump) gets libpq's `verify-full`,
which needs the server's root certificate; such a tool reads the address from `process.env`.

## 6.2 A workspace the person does not belong to (by design)

A request naming a workspace (`X-Workspace-Id`, or an API key's pin) that the signed-in person is
not an active member of answers 401 `unauthenticated`, exactly as a workspace that does not exist:
the membership rule fails closed so the answer never tells a stranger which workspaces exist
(`identity/resolve-membership.ts`, pinned by `test/integration/workspace-scoping.test.ts`).

## 7. Open

- **One-workspace mode on the cloud edition** (`EDITION=cloud`, sign-in through the hub): RULED by
  Romain on 16 December 2026: refused in 2.2.0 (the hub decides who belongs to which workspace).
  Binding the one workspace to one hub organisation is a later task (PRDCT-6528).
- **The Postgres rate-limit store through a transaction pooler**: `RATE_LIMIT_STORE=postgres`
  uses the app pool (`DATABASE_URL`, the pooled address) and `rate-limiter-flexible`, which sends
  named prepared statements. Neon's pooler (PgBouncer 1.21+ in transaction mode) supports them;
  an older transaction pooler does not. Checked at the first real deploy. A key longer than 255
  characters is refused by the table (the chassis' keys are far shorter).
- **The pooled address's startup parameters**: the app pool sends `statement_timeout` and
  `idle_in_transaction_session_timeout` at connection; some transaction-mode poolers refuse unknown
  startup parameters. Not testable without the real host; checked at the first real deploy.
