import { z } from 'zod';
import { parseApiKeyPeppers } from './apikeys/peppers.js';
import { parseSuperadminEmails } from './accounts/superadmin.js';
import { isDemoSignInHost, parseDemoEmailDomains, parseDemoHosts } from './identity/demo-pass-rules.js';
import { loadCliPackage } from './cli-package/index.js';

/**
 * The single entry point for configuration. Every env var the app reads is
 * declared here; the docs env reference is generated from this schema.
 * Parsing failures print a readable table and exit — the app never boots on a
 * half-valid environment.
 */

/**
 * Empty OR whitespace-only (e.g. `VAR=` or `VAR=" "` in compose) means unset.
 * The trim matters: `Number(' ')` is 0, so an untrimmed blank would silently
 * flip a `min(0)` numeric knob (like the API rate limit) to its 0/disabled
 * meaning instead of the default — a security control off by a stray space.
 */
export const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

export const booleanish = z.preprocess(
  blankToUndefined,
  z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')
);

/** Optional string where an empty value (e.g. `VAR=` in compose) means unset. */
export const optionalString = (inner: z.ZodString) => z.preprocess(blankToUndefined, inner.optional());

/**
 * Numeric knob where blank/whitespace means "use the default". EVERY numeric
 * var goes through this: `Number('')` is 0, so an unwrapped `min(0)` knob
 * (retention, quotas, sweeps) silently resolves to its 0/disabled meaning when
 * compose passes `VAR=${VAR:-}`. `min(1)` knobs would merely fail the boot,
 * but they ride the same preprocessor so a later `min(0)` cannot be added
 * without it.
 */
export const numeric = <T extends z.ZodType>(inner: T) => z.preprocess(blankToUndefined, inner);

/**
 * URL where only http(s) is acceptable. `z.url()` alone delegates to the WHATWG
 * parser, which happily accepts `javascript:alert(1)` and `data:…` (verified
 * against the pinned zod 4.4.3) — and PUBLIC_BASE_URL becomes the OIDC issuer,
 * the Better Auth baseURL, and the base of every link we mint, so a non-http
 * scheme there is a stored-XSS/redirect primitive rather than a typo.
 */
export const httpUrl = () => z.url({ protocol: /^https?$/ });

/** The public docs site, where every instance sends its people unless the operator names another. */
export const PUBLIC_DOCS_SITE_URL = 'https://docs.antasphere.com';

/**
 * An http(s) URL a path is appended to (`<url>/<slug>`): nothing may follow
 * its path, so a trailing slash, a query or a fragment refuses the boot
 * instead of minting `https://site//slug` or `https://site?x/slug`. The
 * check reads the raw value AND the parsed URL: the parser turns a trailing
 * backslash into a slash (verifier round 1, M1), and a credential in the
 * authority would be published on unauthenticated discovery.
 */
export const siteUrl = () =>
  httpUrl().refine(
    (value) => {
      if (/[?#\\]/.test(value) || value.endsWith('/')) return false;
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        return false; // the url check before this one already named the problem
      }
      return (
        url.username === '' &&
        url.password === '' &&
        url.search === '' &&
        url.hash === '' &&
        !url.pathname.endsWith('//') &&
        (url.pathname === '/' || !url.pathname.endsWith('/'))
      );
    },
    { message: 'an http(s) URL with no trailing slash, query, fragment or credential' }
  );

/**
 * Cheap, deterministic quality floor for operator-supplied secrets. `min(32)`
 * on its own accepts `'x'.repeat(32)` and `'changeme'.repeat(4)` — 32 bytes of
 * length with a handful of bits of entropy, which for AUTH_SECRET is forgeable
 * session/JWKS material. Three independent smells, all cheap:
 *
 *  - Shannon entropy of the observed character distribution, in bits over the
 *    whole string (a 32-char hex secret scores ~123 bits; `'x'.repeat(32)`
 *    scores 0).
 *  - distinct characters (a keyboard-mashed word list scores badly here even
 *    when its entropy estimate looks acceptable).
 *  - a short repeated pattern (`abcdefgh` × 4 passes both checks above).
 *
 * This is a floor, NOT a strength meter: it rejects the obviously-typed, it
 * cannot bless the merely-random-looking. `openssl rand -hex 32` always passes.
 */
export function shannonEntropyBits(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let perChar = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    perChar -= p * Math.log2(p);
  }
  return perChar * value.length;
}

const MIN_SECRET_ENTROPY_BITS = 64;
const MIN_SECRET_DISTINCT_CHARS = 8;

/** True when the whole string is one short block repeated (`'ab'.repeat(16)`). */
function isRepeatedPattern(value: string): boolean {
  for (let len = 1; len < 16 && len <= value.length / 2; len++) {
    if (value.length % len !== 0) continue;
    if (value === value.slice(0, len).repeat(value.length / len)) return true;
  }
  return false;
}

/** Human-readable reason a secret is too predictable, or null when acceptable. */
export function weakSecretReason(value: string): string | null {
  if (new Set(value).size < MIN_SECRET_DISTINCT_CHARS) {
    return `too predictable (fewer than ${MIN_SECRET_DISTINCT_CHARS} distinct characters) — generate one with \`openssl rand -hex 32\``;
  }
  if (isRepeatedPattern(value)) {
    return 'too predictable (a short pattern repeated) — generate one with `openssl rand -hex 32`';
  }
  if (shannonEntropyBits(value) < MIN_SECRET_ENTROPY_BITS) {
    return `too predictable (below ${MIN_SECRET_ENTROPY_BITS} bits of entropy) — generate one with \`openssl rand -hex 32\``;
  }
  return null;
}

/** A >=`min`-char secret that also has to look random (see weakSecretReason). */
const highEntropySecret = (min: number) =>
  z
    .string()
    .min(min)
    .superRefine((raw, ctx) => {
      const reason = weakSecretReason(raw);
      if (reason) ctx.addIssue({ code: 'custom', message: reason });
    });

/**
 * `sslmode=prefer|require|verify-ca` in a Postgres address, written as what
 * pg 8 does with it: `verify-full` (pg-connection-string 2.x treats the three
 * as aliases of it, and warns at every process start that pg 9 will not).
 * The connection is checked exactly as before and stays checked after pg 9;
 * the warning, which a function host logs as an error at every cold start, is
 * gone. An address that asks for libpq's own semantics (`uselibpqcompat`), or
 * any other mode, is left as written.
 */
export function pinSslMode(url: string): string {
  if (/[?&]uselibpqcompat=/i.test(url)) return url;
  return url.replace(/([?&]sslmode=)(prefer|require|verify-ca)(?=&|#|$)/, '$1verify-full');
}

/**
 * The generic keys, in the order the env reference lists them. `version` is
 * the TOOL's own package version: the chassis never reads a package.json, so
 * the APP_VERSION default is handed in by the tool that boots it.
 */
const chassisEnvShape = (version: string) => ({
  /** Postgres connection string. The only required variable. */
  DATABASE_URL: z.string().min(1, 'required — postgres://user:pass@host:5432/db').transform(pinSslMode),
  /**
   * A DIRECT (unpooled) Postgres address, for what must hold one server session:
   * the session-level advisory locks (migrations, the job install, the
   * last-owner and hub-grant locks, the connection locks) and the release step.
   * Set it when DATABASE_URL goes through a transaction-mode pooler (PgBouncer,
   * Neon's pooled host); unset = DATABASE_URL serves both (PRDCT-6525).
   */
  DATABASE_DIRECT_URL: optionalString(z.string().min(1)).transform((v) =>
    v === undefined ? v : pinSslMode(v)
  ),
  /** Connections the app's pool may hold per instance (the default keeps 2.1's ten). */
  DATABASE_POOL_MAX: numeric(z.coerce.number().int().min(1).max(500).default(10)),
  /** Connections the job runtime's own pool may hold per instance (the default keeps 2.1's ten). */
  JOBS_POOL_MAX: numeric(z.coerce.number().int().min(1).max(500).default(10)),
  /** Port the single HTTP listener binds. */
  PORT: numeric(z.coerce.number().int().min(1).max(65535).default(3000)),
  /** Bind address. */
  HOST: z.string().default('0.0.0.0'),
  /** Public origin of this instance (scheme matters: https => Secure cookies). */
  PUBLIC_BASE_URL: httpUrl().default('http://localhost:3000'),
  /** Writable data directory (auto-generated secret, local file storage). */
  DATA_DIR: z
    .string()
    .trim()
    .min(1, 'must not be empty — the app needs a writable directory')
    .default('/data'),
  /** Apply pending migrations at boot. When false the app only checks and refuses readiness while behind. */
  AUTO_MIGRATE: booleanish.default(true),
  /** all = API + workers in one process; api = HTTP only; worker = jobs only. */
  SERVICE_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  /**
   * `functions` checks, at boot, the settings a deployment with no always-on
   * process and no lasting disk needs (docs/functions-profile.md): a refused
   * boot names every one missing. Unset = no check, every 2.1 deployment as it
   * was (PRDCT-6525).
   */
  DEPLOYMENT_PROFILE: z.preprocess(blankToUndefined, z.enum(['functions']).optional()),
  /**
   * What an exception nothing caught does: `close` (default) closes this
   * instance's service surface with 503 until an operator restarts it; `exit`
   * logs it and ends the process, for a host that replaces a dead instance on
   * its own (function hosting, PRDCT-6525).
   */
  UNCAUGHT_EXCEPTION: z.preprocess(blankToUndefined, z.enum(['close', 'exit']).default('close')),
  /** Session/JWKS encryption secret. Auto-generated into DATA_DIR/secret when unset or empty. */
  AUTH_SECRET: optionalString(highEntropySecret(32)),
  /** Versioned API-key peppers for secret rotation: `<version>:<secret>` entries joined by `;` (e.g. `1:<historical AUTH_SECRET>;2:<new pepper>`, secrets >=32 chars). Version 1 defaults to AUTH_SECRET and, when pinned here, MUST keep the historical AUTH_SECRET-derived value or every existing key stops resolving; new keys mint under the highest version. Rotation runbook: internal/security-runbooks.md. */
  API_KEY_PEPPERS: optionalString(
    z.string().superRefine((raw, ctx) => {
      try {
        parseApiKeyPeppers(raw);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      }
    })
  ),
  /** The credential POST /api/v1/setup requires (constant-time compared). setup.sh generates one into .env. Unset, the server generates a token into `$DATA_DIR/setup-token` at first boot and prints it to the container log — the first-boot claim is never free (PRDCT-1347). */
  SETUP_TOKEN: optionalString(z.string().min(8)),
  /** Allow POST /api/v1/setup over plaintext HTTP on a non-loopback PUBLIC_BASE_URL. Default false: the wizard 403s, because the owner password and the setup token would cross the network in the clear on the one request that decides who owns the instance. Reach a TLS-less server through an SSH tunnel (`ssh -L`) instead; set this true only on a trusted private network. */
  ALLOW_INSECURE_SETUP: booleanish.default(false),
  /** Break-glass operator allowlist: comma-separated emails. A caller is superadmin ONLY on a SESSION whose VERIFIED email is listed here — machine credentials (API keys, OAuth tokens) never qualify, they 403 fail-closed. Unset (default) = the break-glass endpoints are dormant and 403 for everyone. Runbook: internal/security-runbooks.md. */
  SUPERADMIN_EMAILS: optionalString(
    z.string().superRefine((raw, ctx) => {
      try {
        parseSuperadminEmails(raw);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      }
    })
  ),
  /** Demo sign-in (self-hosted edition only): an owner can mint a demo link that signs a chosen member in without a password, for a demonstration. Default false: no demo route exists and every demo path answers like any unknown path. The boot refuses the switch unless the host of PUBLIC_BASE_URL is loopback or listed in DEMO_SIGN_IN_HOSTS. A link only ever opens an address on a domain reserved for examples and tests (example.com/.net/.org, `.test`, `.example`, `.invalid`, `.localhost`) or listed in DEMO_SIGN_IN_EMAIL_DOMAINS, never an owner but the one minting, never an account with a second factor. On EDITION=cloud it has no effect (the hub owns identity). */
  DEMO_SIGN_IN: booleanish.default(false),
  /** The public hosts DEMO_SIGN_IN may be on, beside loopback: comma-separated bare hostnames, matched exactly against the host of PUBLIC_BASE_URL (e.g. `demo.example.io`). An entry with a scheme, a path, a port, a space, a wildcard or an empty label refuses the boot. Unset = loopback only. */
  DEMO_SIGN_IN_HOSTS: optionalString(
    z.string().superRefine((raw, ctx) => {
      try {
        parseDemoHosts(raw);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      }
    })
  ),
  /** Domains a demo link may open beside the reserved example and test ones: comma-separated, each one matching itself and its subdomains (e.g. `demo.acme.io`). Name only domains whose every mailbox is a demonstration account. Same entry rules as DEMO_SIGN_IN_HOSTS. Unset = the reserved domains only. */
  DEMO_SIGN_IN_EMAIL_DOMAINS: optionalString(
    z.string().superRefine((raw, ctx) => {
      try {
        parseDemoEmailDomains(raw);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      }
    })
  ),
  /** Optional Google social login. */
  GOOGLE_CLIENT_ID: optionalString(z.string().min(1)),
  GOOGLE_CLIENT_SECRET: optionalString(z.string().min(1)),
  /** Edition selector (internal/federation.md): `oss` (default, self-host — zero hub surface at runtime) or `cloud` (federates human login + entitlements to the Antasphere hub; requires the HUB_* block). Any other value refuses to boot — the selector decides the identity binding, so a typo must fail loudly, never silently bind `oss`. Also surfaced in discovery + usage events. */
  EDITION: z.preprocess(blankToUndefined, z.enum(['oss', 'cloud']).default('oss')),
  /** Hub OIDC issuer, e.g. https://account.antasphere.com — discovery, JWKS, and the authorize/token endpoints all derive from it. Required when EDITION=cloud; never read when EDITION=oss. */
  HUB_ISSUER_URL: z.preprocess(blankToUndefined, httpUrl().optional()),
  /** OAuth client id from this tool's entry in the hub TOOL_REGISTRY (e.g. tool-acme-cloud). Required when EDITION=cloud. */
  HUB_CLIENT_ID: optionalString(z.string().min(4)),
  /** OAuth client secret matching the hub registry entry (confidential client; PKCE stays on regardless). Also authenticates the per-user refresh grant — there is NO service key: every hub read between logins presents the USER's own grant (internal/federation.md). Required when EDITION=cloud. */
  HUB_CLIENT_SECRET: optionalString(z.string().min(16)),
  /** Name of the hub-set shared SSO hint cookie the dashboard reads client-side (internal/federation.md; NEVER a security input — it only gates whether a silent connect is attempted). Cloud-only; unset = the cross-repo default `ant_sso_hint`. Never read when EDITION=oss. */
  HUB_HINT_COOKIE_NAME: optionalString(z.string().min(1)),
  /** Domain the hint cookie lives on (the hub sets it, tools clear it — both sides must agree). Cloud-only; unset = the hub issuer host minus its first label (account.antasphere.com → antasphere.com). Never read when EDITION=oss. */
  HUB_HINT_COOKIE_DOMAIN: optionalString(z.string().min(1)),
  /**
   * When the cloud edition reads the hub's fleet list: `boot` (default) waits
   * for the first read before serving; `lazy` starts it and serves at once,
   * the readers of the list waiting for that first read themselves (PRDCT-6525).
   */
  HUB_FLEET_READ: z.preprocess(blankToUndefined, z.enum(['boot', 'lazy']).default('boot')),
  /** The restricted bit on the tool itself (PRDCT-2947): `true` on the cloud edition makes this instance refuse to create an organization (`POST /workspaces` answers 403 `restricted_tool`, `/me.canCreateWorkspace` is false) and advertise `restricted: true` in discovery, so a tool that Antasphere opens to organizations one by one does not rest on the hub registry's flag alone. No effect on the self-hosted edition, where workspaces are local. */
  TOOL_RESTRICTED: booleanish.default(false),
  /** The tool's docs folder (PRDCT-4098): `nav.yml` and the PUBLIC pages it lists, answered on `GET /docs-source` and `GET /docs-source/pages/<path>`. Unset = beside the dashboard build (`/app/docs` in the image), else the workspace's root `docs/`. A folder that is not there is not a failure: the routes answer 404 and the boot logs one line. */
  DOCS_DIR: optionalString(z.string().min(1)),
  /** The docs source's credential (PRDCT-4098), at least 32 characters. Unset (the default) = `/docs-source` is off: every path under it answers 404 and the docs folder is never read. Set = the reader presents `Authorization: Bearer <this>`; anything else answers 401. A request carrying a proxy header (`X-Forwarded-*`, `Forwarded`, `Via`) answers 404 either way: only a direct network peer (the Handbook on the stack network) is served. */
  DOCS_SOURCE_TOKEN: optionalString(z.string().min(32)),
  /** The docs site this instance sends its people to (PRDCT-4110): the dashboard's Docs card, the first-run welcome and the agent prompt open `<DOCS_SITE_URL>/<slug>` (the identity's slug, the tool's section of that site), and `GET /api/v1/instance` carries that address as `docs.url`, so one setting moves every link. An http or https URL with no trailing slash, query, fragment or credential; anything else refuses the boot. Blank or unset = the public site, `https://docs.antasphere.com`. The team stack names its Handbook, whose pages mirror the docs paths. */
  DOCS_SITE_URL: z.preprocess(blankToUndefined, siteUrl().default(PUBLIC_DOCS_SITE_URL)),
  /** The tool's own CLI package as the release packed it (PRDCT-3312): a folder holding `package.tgz` (the output of `pnpm pack` of `packages/cli`) beside a copy of that package's `package.json`. The image sets it. Cloud edition: the instance serves the tarball on `POST /cli/package` to a member the hub lets into the tool, and discovery carries `cli { name, version }` so the `team` command knows what it installs and whether to update. Unset = the instance serves no CLI: discovery carries no `cli` and the route answers 404 `cli_not_packaged`. A set value whose folder does not hold both files, or whose `package.json` has no string `name` and `version`, refuses the boot with the path and what is missing: a misconfiguration is proven at the image, never discovered by a person's install. */
  CLI_PACKAGE_DIR: optionalString(
    z
      .string()
      .min(1)
      .superRefine((dir, ctx) => {
        try {
          loadCliPackage(dir);
        } catch (err) {
          ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
        }
      })
  ),
  /** R7 escape hatch (internal/federation.md): acknowledge an EDITION change on an already-set-up instance. Without it, boot refuses an EDITION that differs from the one stamped at setup — flipping editions under existing users/workspaces changes identity semantics and must be a conscious operator act. */
  EDITION_CHANGE_ALLOWED: booleanish.default(false),
  /** Reported version. Defaults to the code's own baked-in package version (PRDCT-1844) — the image knows its version intrinsically, CI injects nothing. The env var remains as a deliberate operator override only. */
  APP_VERSION: z.string().default(version),
  /** RFC 7591 dynamic client registration on the built-in authorization server: unauthenticated `POST /api/v1/auth/oauth2/register`, which is how MCP clients self-register. Default true (the connector-friendly posture, rate-limited in api/index.ts). Set false on an instance whose OAuth clients are provisioned by hand — the endpoint then refuses every caller instead of minting client records for anyone who asks. */
  OAUTH_DYNAMIC_CLIENT_REGISTRATION: booleanish.default(true),
  /** `Strict-Transport-Security` max-age in seconds, sent on every response when PUBLIC_BASE_URL is https (browsers ignore HSTS over plain http per RFC 6797 §7.2, so an http instance is unaffected). Default 180 days; 0 disables the header — the escape hatch for an operator who is not yet certain every subdomain can serve TLS. */
  HSTS_MAX_AGE: numeric(z.coerce.number().int().min(0).default(15552000)),
  /** Instance-level cap read by the default AllowAllEntitlements. */
  MAX_FILE_SIZE_MB: numeric(z.coerce.number().int().min(1).default(100)),
  /** A JSON file listing the other tools of the organization for the Apps page (PRDCT-3493): `[{ "slug": "finance", "name": "Antasphere Finance", "launchUrl": "https://finance.example.com", "description": "optional sentence", "icon": "landmark", "drawing": "ledger", "accent": "#B5542A" }]`, the last four the hub's descriptor keys (icon and drawing from the contract's closed lists; an invalid descriptor is dropped, the entry kept). Read on a self-hosted instance (`EDITION=oss`), and on the cloud edition when the hub cannot be asked (the cloud edition otherwise asks the hub as the person, `GET /me/apps`). Every `launchUrl` must be http(s); an entry that is not is left out, with a warning in the log. Absent: the Apps page lists no other tool. */
  APPS_FILE: optionalString(z.string().min(1).max(1000)),
  /** How many workspaces ONE person may own on this instance — the cap on creating another workspace from the dashboard (the first one comes from setup). Any signed-in member who is not a guest may create one until they own this many. 0 closes workspace creation for everyone. On the cloud edition the count is Antasphere's own organization limit; only the 0 switch applies here. */
  MAX_WORKSPACES_PER_USER: numeric(z.coerce.number().int().min(0).max(1000).default(10)),
  /**
   * `single`: the instance holds one workspace, the one setup creates; nobody
   * creates another and /me says so, so the dashboard offers no way to another
   * one. `multi` (default) = 2.1's behaviour. Back to `multi` at any time
   * (PRDCT-6525).
   */
  WORKSPACE_MODE: z.preprocess(blankToUndefined, z.enum(['multi', 'single']).default('multi')),
  /** General per-principal API quota: sustained requests/minute allowed to every authenticated /api/v1 principal (API key, OAuth token, session). 0 disables the general limiter. */
  API_RATE_LIMIT_PER_MINUTE: numeric(z.coerce.number().int().min(0).default(600)),
  /** Spike cap for the general API quota: max requests per principal in any 1-second burst. 0 disables burst smoothing (the per-minute window still applies). */
  API_RATE_LIMIT_BURST: numeric(z.coerce.number().int().min(0).default(100)),
  /** Cloud: CLI connects (`POST /sso/cli-connect`, what `<tool> login` and every first command after `antasphere login` call) one client address may make per 15 minutes. A venue's Wi-Fi is one address behind the proxy (TRUST_PROXY), so the default is sized for a room; each connect presents a one-time exchange token the hub minted for one person, which is what bounds a single account. Never disabled (minimum 1). */
  CLI_CONNECT_IP_LIMIT_PER_15_MIN: numeric(z.coerce.number().int().min(1).default(300)),
  /** Email delivery. `none` (default) never blocks a flow: links stay copyable. */
  EMAIL_DRIVER: z.preprocess(blankToUndefined, z.enum(['none', 'smtp', 'resend', 'brevo']).default('none')),
  /** smtp(s)://user:pass@host:port — required when EMAIL_DRIVER=smtp. */
  SMTP_URL: optionalString(z.string().min(1)),
  /** Required when EMAIL_DRIVER=resend. */
  RESEND_API_KEY: optionalString(z.string().min(1)),
  /** Required when EMAIL_DRIVER=brevo. */
  BREVO_API_KEY: optionalString(z.string().min(1)),
  /** Sender, e.g. `Acme <noreply@acme.example>`. Required when a driver delivers. */
  EMAIL_FROM: optionalString(z.string().min(3)),
  /** When set, rate limits (and later caches) are shared across replicas. */
  REDIS_URL: optionalString(z.string().min(1)),
  /**
   * Where rate-limit counters live. Unset = 2.1's rule: Redis when REDIS_URL is
   * set, else this instance's memory. `postgres` shares them between instances
   * through the app's database, with no Redis (PRDCT-6525).
   */
  RATE_LIMIT_STORE: z.preprocess(blankToUndefined, z.enum(['memory', 'redis', 'postgres']).optional()),
  /** File storage: local (default; DATA_DIR volume, single replica) or s3 (MinIO/AWS/R2). */
  STORAGE_DRIVER: z.preprocess(blankToUndefined, z.enum(['local', 's3']).default('local')),
  S3_BUCKET: optionalString(z.string().min(1)),
  S3_REGION: optionalString(z.string().min(1)),
  /** Endpoint override for MinIO/R2; leave unset for AWS. */
  S3_ENDPOINT: z.preprocess(blankToUndefined, httpUrl().optional()),
  S3_ACCESS_KEY_ID: optionalString(z.string().min(1)),
  S3_SECRET_ACCESS_KEY: optionalString(z.string().min(1)),
  /** Path-style addressing — required by MinIO and most S3-compatibles. */
  S3_FORCE_PATH_STYLE: booleanish.default(true),
  /**
   * Where the erasure record (the tombstones a restore replays) is kept:
   * `data-dir` (default, DATA_DIR/erasures.jsonl) or `storage`, the storage
   * driver's bucket, for an instance whose disk does not last. A legacy file
   * is still read when present (PRDCT-6525).
   */
  ERASURE_LOG_STORE: z.preprocess(blankToUndefined, z.enum(['data-dir', 'storage']).default('data-dir')),
  /**
   * Presigned direct-to-bucket uploads beside the streamed one (S3 driver
   * only): the client sends the bytes to the bucket, the server checks and
   * records them. Default false (PRDCT-6525).
   */
  FILES_DIRECT_UPLOAD: booleanish.default(false),
  /**
   * Trust x-forwarded-for for client IPs (rate limits, audit). The app reads
   * the RIGHTMOST hop — the one your proxy appended or set (Caddy ≥2.5
   * discards client-supplied X-Forwarded-* by default). Enable ONLY behind a
   * reverse proxy you control; when false the socket address is used and
   * spoofed headers are ignored.
   */
  TRUST_PROXY: booleanish.default(false),
  /** OTLP/HTTP endpoint for trace export. Unset (default) = no export, zero phone-home. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess(blankToUndefined, httpUrl().optional()),
  /** GET /metrics requires `Authorization: Bearer <token>`; unset = /metrics disabled (401). */
  METRICS_TOKEN: optionalString(z.string().min(8)),
  /** Days of audit_log to keep (nightly purge at 03:00). 0 = keep forever. */
  AUDIT_RETENTION_DAYS: numeric(z.coerce.number().int().min(0).default(365)),
  /** Days of webhook deliveries (the per-endpoint log) to keep (nightly purge at 03:00). 0 = keep forever. */
  WEBHOOK_DELIVERY_RETENTION_DAYS: numeric(z.coerce.number().int().min(0).default(30)),
  /** Let webhook endpoints target private, loopback and link-local addresses (a self-hoster's own n8n on the LAN). Default false: a webhook never reaches the instance's own network. Refused on EDITION=cloud. */
  WEBHOOKS_ALLOW_PRIVATE_NETWORKS: booleanish.default(false),
  /** Grace period for orphaned users (accounts with ZERO workspace memberships, e.g. setup-race losers): the nightly 03:00 sweep deletes them once older than this many hours. A user with ANY membership row — even deactivated — is never touched. 0 = sweep disabled. */
  ORPHAN_USER_RETENTION_HOURS: numeric(z.coerce.number().int().min(0).default(72)),
  /** pino level. */
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production')
});

export type ChassisEnvShape = ReturnType<typeof chassisEnvShape>;
export type ChassisEnvKey = keyof ChassisEnvShape;

/**
 * Vars the cloud edition cannot boot without. Enforced as a schema check so
 * a cloud instance missing ANY of them fails env parsing with one readable
 * table listing every gap — never a partial boot that dies later at the
 * first hub call. On EDITION=oss these stay plain optional strings: unset
 * is fine and nothing reads them.
 */
const HUB_REQUIRED_VARS = ['HUB_ISSUER_URL', 'HUB_CLIENT_ID', 'HUB_CLIENT_SECRET'] as const;

/**
 * The demo sign-in's boot refusal (the demo pass spec, section 1): a switch
 * that signs people in without a password is refused on a public host
 * nobody named. Loopback is always fine; any other host of PUBLIC_BASE_URL
 * must be listed in DEMO_SIGN_IN_HOSTS. Judged on both editions: the rule is
 * about where the instance answers, and a cloud boot that ignores the switch
 * today still names no host it was not meant for. A malformed list already
 * failed its own key; nothing more is said here then.
 */
function demoSignInRefusal(env: ChassisEnv, ctx: z.RefinementCtx): void {
  if (!env.DEMO_SIGN_IN) return;
  let hosts: ReadonlySet<string>;
  try {
    hosts = parseDemoHosts(env.DEMO_SIGN_IN_HOSTS);
  } catch {
    return;
  }
  if (isDemoSignInHost(env.PUBLIC_BASE_URL, hosts)) return;
  let host = env.PUBLIC_BASE_URL;
  try {
    host = new URL(env.PUBLIC_BASE_URL).hostname;
  } catch {
    // unparseable never reaches here (httpUrl validated it); the raw value names it
  }
  ctx.addIssue({
    code: 'custom',
    path: ['DEMO_SIGN_IN'],
    message: `DEMO_SIGN_IN is refused on ${host}: the host of PUBLIC_BASE_URL is not loopback and not listed in DEMO_SIGN_IN_HOSTS`
  });
}

/**
 * The functions profile's boot refusal (PRDCT-6525): on a host with no
 * always-on process and no lasting disk, each of these is a silent loss or a
 * boot that fails at its first request, so the profile names every one
 * missing at once. Judged only when DEPLOYMENT_PROFILE=functions.
 */
export const FUNCTIONS_PROFILE_RULES: ReadonlyArray<{
  key: ChassisEnvKey;
  holds: (env: ChassisEnv) => boolean;
  message: string;
}> = [
  {
    key: 'SERVICE_ROLE',
    holds: (env) => env.SERVICE_ROLE === 'api',
    message: 'must be api: no instance polls jobs, the scheduled call runs them (jobs.runDue)'
  },
  {
    key: 'AUTO_MIGRATE',
    holds: (env) => !env.AUTO_MIGRATE,
    message: 'must be false: the release step migrates, once, before traffic'
  },
  {
    key: 'AUTH_SECRET',
    holds: (env) => env.AUTH_SECRET !== undefined,
    message: 'required: a secret generated into DATA_DIR differs on every instance'
  },
  {
    key: 'SETUP_TOKEN',
    holds: (env) => env.SETUP_TOKEN !== undefined,
    message: 'required: a setup token generated into DATA_DIR differs on every instance'
  },
  {
    key: 'STORAGE_DRIVER',
    holds: (env) => env.STORAGE_DRIVER === 's3',
    message: 'must be s3: a file written to an instance disk is lost with the instance'
  },
  {
    key: 'ERASURE_LOG_STORE',
    holds: (env) => env.ERASURE_LOG_STORE === 'storage',
    message: 'must be storage: an erasure record written to an instance disk is lost with the instance'
  },
  {
    key: 'RATE_LIMIT_STORE',
    holds: (env) =>
      env.RATE_LIMIT_STORE === 'postgres' ||
      env.RATE_LIMIT_STORE === 'redis' ||
      (env.RATE_LIMIT_STORE === undefined && env.REDIS_URL !== undefined),
    message:
      'must be postgres (or redis with REDIS_URL): counters in one instance memory do not limit anything'
  }
];

function functionsProfileRefusal(env: ChassisEnv, ctx: z.RefinementCtx): void {
  if (env.DEPLOYMENT_PROFILE !== 'functions') return;
  for (const rule of FUNCTIONS_PROFILE_RULES) {
    if (!rule.holds(env)) {
      ctx.addIssue({
        code: 'custom',
        path: [rule.key],
        message: `DEPLOYMENT_PROFILE=functions: ${rule.message}`
      });
    }
  }
}

/**
 * What a tool adds to the environment: its own keys, where each one sits in
 * the merged schema, and its own cross-key checks. The env reference is
 * generated from the merged shape, so placement is part of the contract.
 */
export interface EnvExtension<TShape extends z.ZodRawShape> {
  shape: TShape;
  /**
   * The chassis key each tool key FOLLOWS. Tool keys naming the same chassis
   * key keep the order they have in `shape`; a tool key naming none sits after
   * the last chassis key, in `shape` order.
   */
  after?: Partial<Record<keyof TShape, ChassisEnvKey>>;
  /** Cross-key checks of the tool's own keys. Runs BEFORE the chassis checks. */
  refine?: (env: ToolEnv<TShape>, ctx: z.RefinementCtx) => void;
}

export interface EnvOptions<TShape extends z.ZodRawShape> {
  /** The tool's package version: the default of APP_VERSION. */
  version: string;
  extension?: EnvExtension<TShape>;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export function buildEnvSchema<TShape extends z.ZodRawShape = {}>(
  options: EnvOptions<TShape>
): z.ZodObject<ChassisEnvShape & TShape> {
  const chassis = chassisEnvShape(options.version);
  const extension = options.extension;
  const extra = extension?.shape ?? ({} as TShape);
  const after: Partial<Record<string, ChassisEnvKey>> = extension?.after ?? {};
  const extraKeys = Object.keys(extra);
  for (const key of extraKeys) {
    if (key in chassis) throw new Error(`env extension re-declares the chassis key ${key}`);
    const anchor = after[key];
    if (anchor !== undefined && !(anchor in chassis)) {
      throw new Error(`env extension places ${key} after ${anchor}, which is not a chassis key`);
    }
  }
  // Ordered splice: object key order IS the order of the generated reference.
  const merged: Record<string, z.ZodType> = {};
  for (const [key, schema] of Object.entries(chassis)) {
    merged[key] = schema;
    for (const extraKey of extraKeys) {
      if (after[extraKey] === key) merged[extraKey] = extra[extraKey] as z.ZodType;
    }
  }
  for (const extraKey of extraKeys) {
    if (after[extraKey] === undefined) merged[extraKey] = extra[extraKey] as z.ZodType;
  }

  return z.object(merged as unknown as ChassisEnvShape & TShape).superRefine((value, ctx) => {
    const env = value as unknown as ToolEnv<TShape>;
    extension?.refine?.(env, ctx);
    demoSignInRefusal(env, ctx);
    functionsProfileRefusal(env, ctx);
    if (env.FILES_DIRECT_UPLOAD && env.STORAGE_DRIVER !== 's3') {
      ctx.addIssue({
        code: 'custom',
        path: ['FILES_DIRECT_UPLOAD'],
        message: 'needs STORAGE_DRIVER=s3: a direct upload goes to a bucket'
      });
    }
    if (env.RATE_LIMIT_STORE === 'redis' && env.REDIS_URL === undefined) {
      ctx.addIssue({ code: 'custom', path: ['RATE_LIMIT_STORE'], message: 'redis needs REDIS_URL' });
    }
    if (env.EDITION !== 'cloud') return;
    if (env.WORKSPACE_MODE === 'single') {
      ctx.addIssue({
        code: 'custom',
        path: ['WORKSPACE_MODE'],
        message:
          'single is for the self-hosted edition (EDITION=oss) in this version: on the cloud edition the hub decides who belongs to which workspace'
      });
    }
    if (env.WEBHOOKS_ALLOW_PRIVATE_NETWORKS) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBHOOKS_ALLOW_PRIVATE_NETWORKS'],
        message: 'never on EDITION=cloud: a webhook of the cloud edition reaches public addresses only'
      });
    }
    for (const key of HUB_REQUIRED_VARS) {
      if (env[key] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required when EDITION=cloud — see internal/federation.md'
        });
      }
    }
  });
}

/** The parsed generic environment. A tool's env (`ChassisEnv & its own keys`) is assignable to it. */
export type ChassisEnv = z.infer<z.ZodObject<ChassisEnvShape>>;
/** A tool's parsed environment: the generic keys plus its own. */
export type ToolEnv<TShape extends z.ZodRawShape> = ChassisEnv & z.infer<z.ZodObject<TShape>>;
/** The name the chassis modules use for the environment they take. */
export type Env = ChassisEnv;

/**
 * The hub half of the edition split (internal/federation.md), extracted once at
 * boot. Returns null on EDITION=oss — the single switch every cloud seam
 * hangs off, so the self-host edition provably reads no hub config. The
 * tool's own OAuth resource URL is DERIVED (`<PUBLIC_BASE_URL>/mcp`, see
 * mcpResourceUrl), never configured.
 */
export interface HubConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  /**
   * The shared SSO hint cookie's name + domain (internal/federation.md,
   * cross-repo contract with the hub): the HUB sets the cookie on any
   * response that mints a session; this tool only READS it client-side (a
   * silent-connect hint, never a security input) and CLEARS it on logout /
   * login_required. Surfaced in `/instance` discovery so the dashboard
   * needs no env of its own.
   */
  hintCookieName: string;
  hintCookieDomain: string;
}

/**
 * Default hint-cookie domain: the hub issuer host minus its first label —
 * account.antasphere.com → antasphere.com, the shared parent domain both
 * the hub and every tool live under. When stripping a label leaves nothing
 * (a single-label host like `localhost`), the host itself is the honest
 * fallback; operators on unusual topologies override via
 * HUB_HINT_COOKIE_DOMAIN.
 */
function defaultHintCookieDomain(issuerUrl: string): string {
  const host = new URL(issuerUrl).hostname;
  const parent = host.split('.').slice(1).join('.');
  return parent || host;
}

/**
 * The comparable form of the hub issuer, the one discovery names as
 * `auth.hub`: the scheme, the host (case-folded, port kept) and the path
 * without its trailing slashes; query and fragment dropped. It is what a CLI
 * compares with the `baseUrl` of the logins it holds, so it is the same
 * normal form cli-core's `normalizeUrl` gives.
 */
export function hubUrlOf(issuerUrl: string): string {
  const u = new URL(issuerUrl);
  return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '');
}

export function hubConfig(env: Env): HubConfig | null {
  if (env.EDITION !== 'cloud') return null;
  // parseEnv already refused a cloud env missing any of these.
  return {
    issuerUrl: env.HUB_ISSUER_URL!,
    clientId: env.HUB_CLIENT_ID!,
    clientSecret: env.HUB_CLIENT_SECRET!,
    hintCookieName: env.HUB_HINT_COOKIE_NAME ?? 'ant_sso_hint',
    hintCookieDomain: env.HUB_HINT_COOKIE_DOMAIN ?? defaultHintCookieDomain(env.HUB_ISSUER_URL!)
  };
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export function parseEnv<TShape extends z.ZodRawShape = {}>(
  source: NodeJS.ProcessEnv,
  options: EnvOptions<TShape>
): ToolEnv<TShape> {
  const result = buildEnvSchema(options).safeParse(source);
  if (result.success) return result.data as unknown as ToolEnv<TShape>;

  const rows: Array<[string, string]> = [];
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || '(root)';
    rows.push([key, issue.message]);
  }
  const width = Math.max(...rows.map(([k]) => k.length), 'VARIABLE'.length);
  const lines = [
    '',
    'Invalid environment configuration:',
    '',
    `  ${'VARIABLE'.padEnd(width)}  PROBLEM`,
    `  ${'-'.repeat(width)}  ${'-'.repeat(40)}`,
    ...rows.map(([k, msg]) => `  ${k.padEnd(width)}  ${msg}`),
    '',
    'See docs/reference/env-reference.md (or .env.example) for every variable.',
    ''
  ];
  console.error(lines.join('\n'));
  process.exit(1);
}
