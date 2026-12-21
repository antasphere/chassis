import { describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import type { Db } from '@antasphere/chassis-db';
import { HubLogoutService } from '@antasphere/chassis-server/identity';
import type { Logger } from '../../src/logger.js';

/**
 * PRDCT-6831: the sign-out hint (`identity/hub-logout.ts`). The hub does not act on an end-session request whose
 * `id_token_hint` expired too long ago, so an expired stored identity token is never presented: a renewed one is,
 * or there is no hub leg at all. The service only decodes the tokens, so they are signed with a throwaway secret.
 */

const NOW = Date.parse('2026-12-21T12:00:00Z');
const NOW_S = Math.floor(NOW / 1000);
/** An exp 25 hours ago: past the hub's 24-hour grace, so the stored token is never presented. */
const PAST_GRACE = NOW_S - 25 * 3600;
/** An exp 1 hour ago: expired, within the grace. */
const IN_GRACE = NOW_S - 3600;
const ISSUER = 'https://hub.example.test';
const END_SESSION = `${ISSUER}/api/v1/auth/oauth2/end-session`;
const SECRET = new TextEncoder().encode('unit-test-signing-secret-not-verified');

async function token(claims: { exp?: number; sid?: string }): Promise<string> {
  const jwt = new SignJWT({ ...(claims.sid ? { sid: claims.sid } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('hub-user')
    .setIssuedAt(NOW_S - 7200);
  if (claims.exp !== undefined) jwt.setExpirationTime(claims.exp);
  return jwt.sign(SECRET);
}

/** The one query `readHubAccountRow` makes, answering one row that holds `idToken`. */
function dbWith(idToken: string | null): Db {
  const rows = [
    {
      id: 'acc-1',
      accessToken: 'at',
      refreshToken: 'rt',
      accessTokenExpiresAt: new Date(NOW + 60_000),
      idToken,
      updatedAt: new Date(NOW - 1000)
    }
  ];
  return { select: () => ({ from: () => ({ where: async () => rows }) }) } as unknown as Db;
}

const discovery: typeof fetch = async () =>
  new Response(JSON.stringify({ end_session_endpoint: END_SESSION }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function service(
  stored: string | null,
  renewIdentityToken?: (userId: string) => Promise<string | null>,
  extra: { renewTimeoutMs?: number } = {}
) {
  const log = logger();
  const svc = new HubLogoutService({
    ...extra,
    db: dbWith(stored),
    issuerUrl: ISSUER,
    publicBaseUrl: 'https://tool.example.test',
    key: async () => 'unused',
    logger: log as unknown as Logger,
    fetchImpl: discovery,
    now: () => NOW,
    ...(renewIdentityToken ? { renewIdentityToken } : {})
  });
  return { svc, log };
}

const hintOf = (url: string | null): string | null =>
  url === null ? null : new URL(url).searchParams.get('id_token_hint');

describe('HubLogoutService.endSessionUrl: the hint is never an expired stored token', () => {
  it('presents a stored token that has not expired, without asking for a renewal', async () => {
    const stored = await token({ exp: NOW_S + 600, sid: 'sid-1' });
    const renew = vi.fn(async () => 'never');
    const { svc } = service(stored, renew);
    const url = await svc.endSessionUrl('user-1');
    expect(hintOf(url)).toBe(stored);
    expect(new URL(url!).searchParams.get('post_logout_redirect_uri')).toBe(
      'https://tool.example.test/login?signed_out=1'
    );
    expect(renew).not.toHaveBeenCalled();
  });

  it('presents the renewed token when the stored one expired and the renewal gives an unexpired one with a sid', async () => {
    const stored = await token({ exp: NOW_S - 1, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600, sid: 'sid-1' });
    const renew = vi.fn(async () => renewed);
    const { svc } = service(stored, renew);
    const url = await svc.endSessionUrl('user-1');
    expect(hintOf(url)).toBe(renewed);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledWith('user-1');
  });

  it('treats a stored token whose exp is exactly now as expired (a renewal is asked for)', async () => {
    const stored = await token({ exp: NOW_S, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600, sid: 'sid-1' });
    const renew = vi.fn(async () => renewed);
    const { svc } = service(stored, renew);
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(renewed);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('answers null when the renewal gives null, and logs the local-only signout with the user id alone', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const { svc, log } = service(stored, async () => null);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      { userId: 'user-1' },
      'stored id_token expired and no renewed one: local signout only'
    );
  });

  it('answers null when the renewal throws', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const { svc } = service(stored, async () => {
      throw new Error('hub down');
    });
    expect(await svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the renewal gives an expired token', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S - 1, sid: 'sid-1' });
    const { svc } = service(stored, async () => renewed);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the renewal gives a token without exp, or one that is not a JWT', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const noExp = await token({ sid: 'sid-1' });
    expect(await service(stored, async () => noExp).svc.endSessionUrl('user-1')).toBeNull();
    expect(await service(stored, async () => 'not-a-jwt').svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the renewal gives a token without sid', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600 });
    const { svc } = service(stored, async () => renewed);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the stored token expired and no renewal is wired', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const { svc, log } = service(stored);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      { userId: 'user-1' },
      'stored id_token expired and no renewed one: local signout only'
    );
  });

  it('presents a stored token without an exp claim, as before', async () => {
    const stored = await token({ sid: 'sid-1' });
    const renew = vi.fn(async () => 'never');
    const { svc } = service(stored, renew);
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(stored);
    expect(renew).not.toHaveBeenCalled();
  });

  it('still answers null for no stored token and for a stored token without sid', async () => {
    expect(await service(null).svc.endSessionUrl('user-1')).toBeNull();
    const sidless = await token({ exp: NOW_S + 600 });
    expect(await service(sidless).svc.endSessionUrl('user-1')).toBeNull();
  });
});

describe('HubLogoutService.endSessionUrl: the grace the hub itself gives an expired hint', () => {
  it('presents the stored token when it expired 1 hour ago and the renewal gives nothing, logging nothing', async () => {
    const stored = await token({ exp: IN_GRACE, sid: 'sid-1' });
    const renew = vi.fn(async () => null);
    const { svc, log } = service(stored, renew);
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(stored);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('answers null when the stored token expired 25 hours ago and the renewal gives nothing, logging it', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const { svc, log } = service(stored, async () => null);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      { userId: 'user-1' },
      'stored id_token expired and no renewed one: local signout only'
    );
  });

  it('presents the stored token within the grace when the renewal gives a token without sid', async () => {
    const stored = await token({ exp: IN_GRACE, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600 });
    const { svc, log } = service(stored, async () => renewed);
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(stored);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('follows the hub at the boundary: at exactly 24 hours past the expiry the stored token is still presented, one second later it is not', async () => {
    const atBoundary = await token({ exp: NOW_S - 24 * 3600, sid: 'sid-1' });
    expect(hintOf(await service(atBoundary, async () => null).svc.endSessionUrl('user-1'))).toBe(atBoundary);
    const justPast = await token({ exp: NOW_S - 24 * 3600 - 1, sid: 'sid-1' });
    expect(await service(justPast, async () => null).svc.endSessionUrl('user-1')).toBeNull();
  });

  it('still prefers the renewed token within the grace', async () => {
    const stored = await token({ exp: IN_GRACE, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600, sid: 'sid-1' });
    const { svc, log } = service(stored, async () => renewed);
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(renewed);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('presents the stored token within the grace when no renewal is wired', async () => {
    const stored = await token({ exp: IN_GRACE, sid: 'sid-1' });
    expect(hintOf(await service(stored).svc.endSessionUrl('user-1'))).toBe(stored);
  });
});

describe('HubLogoutService.endSessionUrl: the wait on a renewal is bounded', () => {
  const never = () => new Promise<string | null>(() => {});

  it('a renewal that never answers gives the stored token within the grace, without hanging', async () => {
    const stored = await token({ exp: IN_GRACE, sid: 'sid-1' });
    const { svc } = service(stored, never, { renewTimeoutMs: 50 });
    const t0 = Date.now();
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(stored);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a renewal that never answers gives null past the grace, without hanging', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const { svc } = service(stored, never, { renewTimeoutMs: 50 });
    const t0 = Date.now();
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a renewal that rejects after the timer won is never an unhandled rejection', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const late = () =>
      new Promise<string | null>((_, reject) => setTimeout(() => reject(new Error('late')), 80));
    const { svc } = service(stored, late, { renewTimeoutMs: 20 });
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    await new Promise((r) => setTimeout(r, 120)); // vitest fails the run on an unhandled rejection
  });

  it('a renewal that answers in time is used', async () => {
    const stored = await token({ exp: PAST_GRACE, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600, sid: 'sid-1' });
    const slowButInTime = () => new Promise<string | null>((r) => setTimeout(() => r(renewed), 20));
    const { svc } = service(stored, slowButInTime, { renewTimeoutMs: 500 });
    expect(hintOf(await svc.endSessionUrl('user-1'))).toBe(renewed);
  });
});
