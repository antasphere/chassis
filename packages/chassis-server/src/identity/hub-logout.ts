import { decodeJwt, type JWTPayload } from 'jose';
import { symmetricDecrypt } from 'better-auth/crypto';
import type { Db } from '@antasphere/chassis-db';
import type { Logger } from '../logger.js';
import { readHubAccountRow } from './hub-account-row.js';
import { isLikelyEncrypted } from './hub-grant.js';

/**
 * RP-initiated logout against the hub (SL-2, internal/federation.md): "one
 * concept of being logged in" needs logout-anywhere to end the HUB session,
 * not just the local one. The hub's oauth-provider plugin exposes
 * `GET /oauth2/end-session` (RP-initiated logout); this module builds the
 * URL the browser must VISIT to end the anchor session — the local revoke
 * itself happens in api/sso-logout.ts regardless of whether a URL could be
 * built.
 *
 * Everything here FAILS SOFT to `null` ("no hub leg — local signout only"):
 * a logout must never be blocked by a missing id_token, a hub outage, or a
 * malformed discovery document. Pinned 1.6.15 plugin facts this leans on
 * (re-verify on ANY Better Auth / oauth-provider bump):
 *
 *  - the id_token is stored PLAINTEXT on the `account` row —
 *    `encryptOAuthTokens` wraps only access/refresh tokens (setTokenUtil,
 *    dist/oauth2/utils.mjs; idToken is written raw in
 *    generic-oauth/routes.mjs + oauth2/link-account.mjs). The read below is
 *    still encrypted-TOLERANT (the hub-grant isLikelyEncrypted mirror) so a
 *    future bump that starts encrypting it cannot break logout;
 *  - the end-session endpoint HARD-FAILS on an id_token_hint without a
 *    `sid` claim ("id token missing session") — pre-flip id_tokens (minted
 *    before the hub client's enableEndSession flip) carry none, so a
 *    sid-less token degrades HERE to null instead of bouncing the user
 *    through a hub error;
 *  - an OLD hint is not acted on (PRDCT-6831): the hub accepts an
 *    id_token_hint only for a bounded time after the token's own expiry;
 *    past it, it does not end its session and keeps the person on its own
 *    confirmation page, which has no way back to the tool. An id_token
 *    lives hours while a tool session lives 30 days, and the stored one is
 *    the token of the last BROWSER sign-in (a grant refresh never rewrites
 *    it), so most sign-outs would meet this. The rule, for an expired
 *    stored id_token: a RENEWED one first (one forced renewal of the
 *    person's own grant answers a fresh one with the same `sid`,
 *    `HubGrantService.renewIdentityToken`, its wait bounded by
 *    `renewTimeoutMs` so a slow hub never hangs a sign-out); else the
 *    stored one while it expired less than `hintGraceMs` ago (the hub's
 *    own bound, 24 hours); else no hub leg: the person lands on the tool's
 *    own signed-out page with the hub session untouched. Past the grace,
 *    an expired stored id_token is never presented;
 *  - `post_logout_redirect_uri` must EXACT-match the client's registered
 *    postLogoutRedirectUris — the cross-repo contract pins
 *    `<PUBLIC_BASE_URL>/login?signed_out=1`, seeded in the hub registry.
 */

/** The pinned post-logout landing (cross-repo contract — match EXACTLY). */
export function postLogoutRedirectUri(publicBaseUrl: string): string {
  return publicBaseUrl.replace(/\/+$/, '') + '/login?signed_out=1';
}

export interface HubLogoutOptions {
  db: Db;
  /** Hub OIDC issuer (HUB_ISSUER_URL) — discovery derives from it. */
  issuerUrl: string;
  /** This instance's public origin — the post-logout landing derives from it. */
  publicBaseUrl: string;
  /**
   * Better Auth's token-encryption key material (`(await
   * auth.$context).secretConfig`) — only ever consulted when a stored
   * id_token LOOKS encrypted (future-bump insurance; today's are plaintext).
   */
  key: () => Promise<Parameters<typeof symmetricDecrypt>[0]['key']>;
  logger: Logger;
  /** Discovery fetch timeout — a slow hub must never hang a logout. */
  discoveryTimeoutMs?: number;
  /** Test seam. */
  fetchImpl?: typeof fetch;
  /**
   * A fresh identity token for the person, used when the stored one has expired
   * (`HubGrantService.renewIdentityToken`, PRDCT-6831). Absent: an expired stored token means no hub leg.
   */
  renewIdentityToken?: (userId: string) => Promise<string | null>;
  /**
   * The time past its expiry for which the hub still acts on a hint (default 24 hours): an expired stored
   * id_token with no renewed one is presented while within it. A hub with a shorter one shows its own
   * confirmation page for such a token, which is what every sign-out did before PRDCT-6831.
   */
  hintGraceMs?: number;
  /**
   * How long a sign-out waits on `renewIdentityToken` (default 4 000 ms): past it, there is no renewed token
   * and the renewal finishes on its own. A slow hub never hangs a sign-out.
   */
  renewTimeoutMs?: number;
  /** Test seam (default `Date.now`). */
  now?: () => number;
}

export class HubLogoutService {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly hintGraceMs: number;
  private readonly renewTimeoutMs: number;
  /** Discovery-cached end-session endpoint; failures are retried per call. */
  private endpointCache: string | null = null;

  constructor(private readonly opts: HubLogoutOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.discoveryTimeoutMs ?? 3_000;
    this.now = opts.now ?? Date.now;
    this.hintGraceMs = opts.hintGraceMs ?? 24 * 60 * 60 * 1000;
    this.renewTimeoutMs = opts.renewTimeoutMs ?? 4_000;
  }

  /**
   * The hub end-session URL for this user's CURRENT hub session, or null
   * when no usable hub leg exists (no `antasphere` account row, no stored
   * id_token, a stored id_token expired past the grace with no renewed one, a sid-less
   * pre-flip id_token, or an unreachable/endpoint-less discovery
   * document). The caller revokes the local session and clears the hint
   * EITHER WAY — null only means the browser skips the hub bounce.
   */
  async endSessionUrl(userId: string): Promise<string | null> {
    try {
      const stored = await this.readIdToken(userId);
      if (!stored) return null;
      // decode (NOT verify) — we only need the exp and sid claims; the hub
      // verifies the hint's signature itself on presentation.
      let claims: JWTPayload;
      try {
        claims = decodeJwt(stored);
      } catch {
        return null; // not a JWT — nothing presentable
      }
      let idToken = stored;
      if (this.isExpired(claims)) {
        // The header comment's rule: renewed first; else the stored one within the grace; else no hub leg.
        const renewed = await this.renewedIdToken(userId);
        if (renewed) {
          idToken = renewed.token;
          claims = renewed.claims;
        } else if ((claims.exp as number) * 1000 + this.hintGraceMs < this.now()) {
          this.opts.logger.info({ userId }, 'stored id_token expired and no renewed one: local signout only');
          return null;
        }
      }
      const sid = claims.sid;
      if (typeof sid !== 'string' || !sid) {
        // Pre-flip id_token (rollout caveat): the hub would hard-fail the
        // hint, so degrade to a local-only signout until the next login
        // stores a sid-carrying token.
        this.opts.logger.info({ userId }, 'hub logout: stored id_token carries no sid — local signout only');
        return null;
      }
      const endpoint = await this.endSessionEndpoint();
      if (!endpoint) return null;
      const url = new URL(endpoint);
      url.searchParams.set('id_token_hint', idToken);
      url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri(this.opts.publicBaseUrl));
      return url.toString();
    } catch (err) {
      this.opts.logger.warn({ err, userId }, 'hub logout: end-session URL build failed — local signout only');
      return null;
    }
  }

  /** A token whose `exp` claim is a number at or before now; a token with no `exp` is not expired. */
  private isExpired(claims: JWTPayload): boolean {
    return typeof claims.exp === 'number' && claims.exp * 1000 <= this.now();
  }

  /**
   * A renewed identity token that is a JWT with its own `exp` in the future and a `sid`, else null (a throw included, and a
   * renewal that has not answered within `renewTimeoutMs`, which is left to finish on its own).
   */
  private async renewedIdToken(userId: string): Promise<{ token: string; claims: JWTPayload } | null> {
    if (!this.opts.renewIdentityToken) return null;
    let token: string | null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const renewal = this.opts.renewIdentityToken(userId);
      renewal.catch(() => {}); // a late rejection, after the timer won, is never unhandled
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.renewTimeoutMs);
        timer.unref();
      });
      token = await Promise.race([renewal, timeout]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!token) return null;
    let claims: JWTPayload;
    try {
      claims = decodeJwt(token);
    } catch {
      return null;
    }
    if (typeof claims.exp !== 'number' || this.isExpired(claims)) return null;
    // Without a `sid` the hub cannot act on it: not a usable renewal, so the stored token keeps its turn.
    if (typeof claims.sid !== 'string' || !claims.sid) return null;
    return { token, claims };
  }

  /**
   * The user's stored hub id_token, plaintext/encrypted-tolerant: the one of the row that carries their hub
   * sign-in (`hub-account-row.ts`), so with two rows the hint names the latest browser sign-in's session.
   */
  private async readIdToken(userId: string): Promise<string | null> {
    const row = await readHubAccountRow(this.opts.db, userId);
    const stored = row?.idToken;
    if (!stored) return null;
    // A JWT (dots, base64url) never matches isLikelyEncrypted, so today's
    // plaintext tokens pass straight through; a future encrypted value gets
    // one decrypt attempt and fails soft.
    if (!isLikelyEncrypted(stored)) return stored;
    try {
      return await symmetricDecrypt({ key: await this.opts.key(), data: stored });
    } catch (err) {
      this.opts.logger.warn({ err, userId }, 'hub logout: stored id_token failed to decrypt');
      return null;
    }
  }

  /** Discovery read, cached on success; a failed fetch retries next call. */
  private async endSessionEndpoint(): Promise<string | null> {
    if (this.endpointCache) return this.endpointCache;
    const discoveryUrl = this.opts.issuerUrl.replace(/\/+$/, '') + '/.well-known/openid-configuration';
    try {
      const res = await this.fetchImpl(discoveryUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      if (!res.ok) {
        this.opts.logger.warn({ status: res.status }, 'hub logout: discovery answered non-2xx');
        return null;
      }
      const doc = (await res.json()) as { end_session_endpoint?: unknown };
      const endpoint = doc.end_session_endpoint;
      if (typeof endpoint !== 'string' || !endpoint) {
        // A hub predating the end-session flip advertises none — degrade.
        this.opts.logger.info('hub logout: discovery carries no end_session_endpoint — local signout only');
        return null;
      }
      this.endpointCache = endpoint;
      return endpoint;
    } catch (err) {
      this.opts.logger.warn({ err }, 'hub logout: discovery unreachable — local signout only');
      return null;
    }
  }
}

/**
 * The Set-Cookie header value that CLEARS the shared SSO hint cookie —
 * mirroring the hub-set attributes exactly (cross-repo contract: Domain on
 * the shared parent, Path=/, SameSite=Lax, Secure on https, NOT HttpOnly)
 * so the browser matches and expires the hub's cookie rather than minting a
 * host-only shadow. Max-Age=0 is the deletion.
 */
export function hintCookieClearHeader(opts: { name: string; domain: string; secure: boolean }): string {
  return `${opts.name}=; Max-Age=0; Domain=${opts.domain}; Path=/; SameSite=Lax${opts.secure ? '; Secure' : ''}`;
}
