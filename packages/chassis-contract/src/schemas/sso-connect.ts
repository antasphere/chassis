import { z } from 'zod';

/**
 * CLI cross-tool connect (cloud edition only — internal/federation.md P5):
 *
 *   POST /sso/cli-connect — exchange a hub-minted 120 s JWT for an API key
 *
 * The counterpart of the hub's H3 `POST /sso/tool-token`: `antasphere login`
 * mints a hub API key once; the hub exchanges it for a short-lived RS256 JWT
 * (`aud` = THIS instance's resource URL, `purpose: 'sso-connect'`, unique
 * `jti`) PLUS a one-time raw offline-grant refresh token (`hubRefreshToken`,
 * scopes `offline_access account:read` — the HUB mints it, so it carries no
 * `orgs:create`: a CLI connect REPLACES the stored grant, and the person's
 * next workspace creation answers `hub_reauth_required` until they sign in
 * with the browser again), and this endpoint turns the pair
 * into an ordinary USER-scoped local API key — no tool-specific login, and
 * the stored grant drives the same live as-the-user hub org reads as a
 * browser SSO login's. PUBLIC path (the hub JWT IS the credential),
 * rate-limited, jti one-time-use. Registered ONLY on EDITION=cloud; an oss
 * instance answers 404 (the route does not exist there).
 *
 * The response reuses the CLI-auth completion shape (`CliAuthCompleted`) —
 * the tool's read + write scopes, never its export scope, full key
 * shown exactly once; `workspaceId` is null (user-scoped, unpinned).
 */

export const ssoCliConnectSchema = z.object({
  /** The hub-minted exchange JWT (compact JWS — three base64url segments). */
  token: z.string().min(20).max(4096),
  /**
   * The raw one-time offline-grant refresh token from the SAME H3 response
   * (`hubRefreshToken`). Stored encrypted on the account row — it is what
   * keeps a headless CLI user's org reads LIVE between browser logins.
   * Optional on the wire for older clients, but a connect that carries none
   * is refused unless a prior grant already exists (a key must never be
   * minted born-dead).
   */
  hubRefreshToken: z.string().min(20).max(512).optional(),
  /**
   * The key expires on its own this many seconds after the mint, from a
   * minute to a day. Two uses ask it: a key for one act of a sibling tool
   * (PRDCT-4393), which ends whatever becomes of its revocation (a process
   * stopped mid-call, a revocation that failed); and a machine's one-day key
   * (a command line signed in as a service account asks 86400, PRDCT-6096).
   * Absent, as a person's CLI sends it, the key never expires. An instance
   * from before this field strips it and mints a key that never expires (the
   * caller revokes it all the same); an instance whose chassis is older than
   * the one-day ceiling refuses a lifetime above an hour with 400
   * `validation_error`.
   */
  expiresInSeconds: z.number().int().min(60).max(86400).optional()
});
export type SsoCliConnect = z.infer<typeof ssoCliConnectSchema>;
