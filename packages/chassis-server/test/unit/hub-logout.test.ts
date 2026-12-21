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

function service(stored: string | null, renewIdentityToken?: (userId: string) => Promise<string | null>) {
  const log = logger();
  const svc = new HubLogoutService({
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

  it('treats a stored token whose exp is exactly now as expired', async () => {
    const stored = await token({ exp: NOW_S, sid: 'sid-1' });
    const renew = vi.fn(async () => null);
    const { svc } = service(stored, renew);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('answers null when the renewal gives null, and logs the local-only signout with the user id alone', async () => {
    const stored = await token({ exp: NOW_S - 60, sid: 'sid-1' });
    const { svc, log } = service(stored, async () => null);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
    expect(log.info).toHaveBeenCalledWith(
      { userId: 'user-1' },
      'stored id_token expired and no renewed one: local signout only'
    );
  });

  it('answers null when the renewal throws', async () => {
    const stored = await token({ exp: NOW_S - 60, sid: 'sid-1' });
    const { svc } = service(stored, async () => {
      throw new Error('hub down');
    });
    expect(await svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the renewal gives an expired token', async () => {
    const stored = await token({ exp: NOW_S - 60, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S - 1, sid: 'sid-1' });
    const { svc } = service(stored, async () => renewed);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the renewal gives a token without exp, or one that is not a JWT', async () => {
    const stored = await token({ exp: NOW_S - 60, sid: 'sid-1' });
    const noExp = await token({ sid: 'sid-1' });
    expect(await service(stored, async () => noExp).svc.endSessionUrl('user-1')).toBeNull();
    expect(await service(stored, async () => 'not-a-jwt').svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the renewal gives a token without sid', async () => {
    const stored = await token({ exp: NOW_S - 60, sid: 'sid-1' });
    const renewed = await token({ exp: NOW_S + 3600 });
    const { svc } = service(stored, async () => renewed);
    expect(await svc.endSessionUrl('user-1')).toBeNull();
  });

  it('answers null when the stored token expired and no renewal is wired', async () => {
    const stored = await token({ exp: NOW_S - 60, sid: 'sid-1' });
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
