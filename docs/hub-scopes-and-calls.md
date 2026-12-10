# Hub scopes and hub calls

A tool on a hub holds, for each person who signed in, that person's own **grant**: what the person
let the tool do at the hub in their name. Out of the box the grant carries a fixed list of scopes
(`openid profile email offline_access account:read orgs:create`, plus `sso:connect` when the tool
declares a sibling), and the chassis uses it for its own reads and for one write, creating an
organization. A tool can do two more things with it (in the release that follows 2.0.0):

| You want to                                     | Declare                                  | Then                                                     |
| ----------------------------------------------- | ---------------------------------------- | -------------------------------------------------------- |
| the grant to carry **one more right**           | the `hubScopes` slot: `hubScopes: ['…']` | every sign-in asks the hub for it, beside the fixed list |
| **act on the hub** for a person, from your code | nothing more                             | your service calls `core.hub.request(userId, { … })`     |

The call goes to the hub **as the person**, never as your tool: the token is that person's own, no
service key exists anywhere on the path, and the hub applies the person's own rights. A tool never
does at the hub what the person could not do there themself.

## 1. Declare the scope

```ts
export const tool: ToolDefinition<Env, Domain> = {
  // …
  hubScopes: ['service-accounts:manage']
};
```

Each entry is a scope name as the hub spells it. A list that is not a list, a name with a space, a
name declared twice, or a name of the fixed list above stops the boot, naming the slot: declare only
what your tool adds. So does `sso:connect`: the `siblings` slot is the one way a tool earns it. A tool
that declares nothing asks the hub exactly what it asked before the slot existed.

### Deploy order: the hub first

The hub checks every scope of a sign-in against the scopes it lists for your tool's client. One
scope it does not list refuses the **whole** sign-in with `invalid_scope`, for every person, not
only for the feature that needs it. So the order is fixed, and it has no shortcut:

1. the hub lists the scope for your tool's client, and that hub is released wherever your tool runs
   (the cloud hub, and a team hub once it has synced);
2. the chassis version that carries the slot is released;
3. your tool declares the scope on that chassis and is released.

Never ship a build that declares a scope to an environment whose hub does not list it yet. In a pull
request, keep the declaration in a commit of its own, so the rest can merge and be released first.

### A person who signed in before

A grant is minted at sign-in and keeps the scopes it was minted with. A person who signed in before
your tool declared the scope holds a grant without it: the hub answers their call with a 403
`insufficient_scope`, which you receive as an answer (below). One browser sign-in mints a grant that
has the scope; say so in your own words, for example « Sign in again to finish this ». The same holds after a
sign-in from the command line: it **replaces** the person's stored grant with one the hub minted
itself, with `offline_access account:read` alone, so the declared scope is gone until the next
browser sign-in. A feature that needs the scope reads a 403 `insufficient_scope` as « sign in again
in the browser », every time, not only once after the release.

## 2. Call the hub from a service

`core.hub` reaches your services through the `services` slot, like `core.siblings`:

```ts
services: (core) => ({
  async createMachineAccount(userId: string, hubOrgId: string, slug: string, name: string) {
    const outcome = await core.hub.request(userId, {
      method: 'POST',
      path: '/service-accounts',
      body: { slug, name },
      hubOrgId
    });
    if (outcome.kind !== 'answer') return outcome; // not_on_hub, no_grant, dead, transient
    if (outcome.status === 200 || outcome.status === 201) return { kind: 'created', account: outcome.body };
    // A 403 has two meanings: the grant lacks the scope (a browser sign-in heals it), or the hub
    // refuses this person the act (signing in again would change nothing).
    if (outcome.status === 403) {
      const code = (outcome.body as { error?: { code?: string } } | null)?.error?.code;
      return { kind: code === 'insufficient_scope' ? 'sign_in_again' : 'not_allowed' };
    }
    return { kind: 'refused', status: outcome.status };
  }
});
```

| Field       | What it is                                                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userId`    | The person, by your tool's own user id (a principal's `userId`). You name the person, so a job or a resumed step can act for the person who asked.              |
| `method`    | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`.                                                                                                                      |
| `path`      | Relative to the hub's `/api/v1`: `/teams`, `/teams?limit=50`. It cannot leave it.                                                                               |
| `body`      | Sent as JSON. Not on a `GET`.                                                                                                                                   |
| `hubOrgId`  | The hub organization the request runs in, sent as `X-Workspace-Id`: the `centralAccountId` of one of your workspaces. Absent, the hub picks its own.            |
| `timeoutMs` | The budget of one send, 60 seconds at most. Absent, five seconds. Reading the person's token, and the renewal and second send a 401 earns, each have their own. |

A wrong call is a bug of yours and is **thrown**, as a `TypeError`, before anything is asked: an
empty user id, another method, a path that is not under `/api/v1` (an absolute URL, `//host`, a `..`
segment), a body on a `GET`, a `hubOrgId` that is not an id.

**Name the person who asked.** The call takes a user id where the sibling call reads the person of
the request, because the work it serves often outlives the request: a creation parked and resumed, a
job. That makes the choice of the person yours. Keep the id of whoever started the act with the act,
and never act as one person on what another asked.

## 3. Every outcome of the call

Nothing is thrown for a refusal. `request` answers one of five values:

| `kind`       | What happened                                                                                                                      | What to do                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `answer`     | The hub answered. `status` is its HTTP status, whatever it is; `body` is its JSON body, `null` when it has none or it is not JSON. | Read the status. A 403, a 404, a 409 or a 500 means what your feature says. |
| `not_on_hub` | This instance is not on a hub (a local stack). Nobody was asked.                                                                   | Do without, or say the feature needs a hub.                                 |
| `no_grant`   | The person has no hub identity on this instance (an account that never signed in through the hub). Nothing was sent.               | Nothing to retry: this person cannot act on the hub from here.              |
| `dead`       | The person's grant is gone: revoked, expired, or refused by the hub when the token was renewed. Nothing was done by this request.  | Ask the person to sign in again, in the browser.                            |
| `transient`  | Nothing definitive: see `mayHaveLanded`.                                                                                           | Try again later, **your** decision, knowing what `mayHaveLanded` said.      |

`transient` carries `mayHaveLanded`:

- `false`: the hub's API did nothing. No token could be obtained, or the hub refused the token and
  renewing it got no answer. Sending again is safe.
- `true`: the send was attempted and no whole answer came back (the network, the timeout, an answer
  cut mid-body). The chassis cannot tell a request that never left from one the hub carried out, so a
  request that changes something **may have landed**. Send it again only when the route
  is idempotent at the hub (a creation that answers the existing resource when it exists is), or
  read the state first.

The chassis sends a request a second time in one case only: the hub answered 401, which it does
before doing anything, so the token is renewed once and the request sent once more. A 401 on that
second send comes back as an `answer` with status 401. A 5xx, a timeout or a lost connection is
never sent again by the chassis: the hub commits before it answers, and a blind second `POST` could
do the act twice.

## 4. One grant service

`core.hub` does not hold tokens. It reads the person's token from the one grant service the chassis
builds at boot, the same that serves the sign-in, the membership reads and the organization
creation: its cache, its single renewal at a time per person across replicas, its record of a
renewal the hub never answered. A hub call can therefore mark a grant dead (the hub refused the
renewal), and the person's next request to your tool then answers 401 `hub_grant_expired`, as it
would have without the call.

Nothing of a call is logged but its method, its path without the query string, and its outcome:
never a token, a body or a query string.

## 5. A local stack, with no hub

On a local instance `core.hub.request` answers `not_on_hub` and `core.hub.scopes` still lists what
you declared: the slot is read on every edition, the hub is asked on the cloud edition alone.

## 6. Testing your call

`BootOverrides.hubRequestFetch` replaces the transport of `core.hub.request`, and only that: your
suite answers the hub's routes itself and reads what your service sent.

```ts
const sent: Request[] = [];
const app = await boot(env, {
  hubRequestFetch: async (input, init) => {
    sent.push(new Request(input, init));
    return Response.json({ id: 'sa_1', slug: 'acme' }, { status: 201 });
  }
});
```

For a suite that signs people in against the fake hub (`@antasphere/chassis-server/testing`),
`hub.route(method, path, handler, { scope })` declares a route of the hub's `/api/v1`: the fake
checks the bearer like the real hub, answers 403 `insufficient_scope` when the grant lacks the
scope, and hands your handler the subject, the scopes, the organization and the body.
`hub.expireAccessTokens(sub)` makes the next call meet a 401, and `hub.revokeGrants(sub)` a dead
grant. The sign-in helper passes the fake exactly the scopes your tool asked, so a grant in your
suite carries a declared scope only if the declaration reached the authorize request.

## The one-day key of a machine

`POST /sso/cli-connect` takes `expiresInSeconds`, from 60 to 86400 (3600 up to 2.0.0): a
command line signed in as a service account asks for a key that lasts one day and signs in again by
itself when it ends. Absent, as a person's command line sends it, the key does not expire. A tool on
an older chassis refuses a lifetime above an hour with 400 `validation_error`.
