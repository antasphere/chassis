import { describe, expect, it } from 'vitest';
import { ssoCliConnectSchema } from '../src/schemas/sso-connect.js';

/**
 * The connect's own lifetime (`POST /sso/cli-connect`): from a minute to a
 * day, in whole seconds (PRDCT-4393 for a sibling's one act, PRDCT-6096 for a
 * machine's one-day key), and absent as a person's CLI sends it, in which
 * case the key never expires.
 */
describe('ssoCliConnectSchema.expiresInSeconds', () => {
  const connect = { token: 'x'.repeat(40), hubRefreshToken: 'r'.repeat(40) };

  it('accepts a day, and refuses a second more', () => {
    expect(ssoCliConnectSchema.safeParse({ ...connect, expiresInSeconds: 86400 }).success).toBe(true);
    expect(ssoCliConnectSchema.safeParse({ ...connect, expiresInSeconds: 86401 }).success).toBe(false);
  });

  it('accepts a minute, and refuses a second less', () => {
    expect(ssoCliConnectSchema.safeParse({ ...connect, expiresInSeconds: 60 }).success).toBe(true);
    expect(ssoCliConnectSchema.safeParse({ ...connect, expiresInSeconds: 59 }).success).toBe(false);
  });

  it('refuses a fraction of a second', () => {
    expect(ssoCliConnectSchema.safeParse({ ...connect, expiresInSeconds: 90.5 }).success).toBe(false);
    expect(ssoCliConnectSchema.safeParse({ ...connect, expiresInSeconds: 1.5 }).success).toBe(false);
  });

  it('absent, it parses and stays absent: the key never expires', () => {
    const parsed = ssoCliConnectSchema.parse(connect);
    expect(parsed.expiresInSeconds).toBeUndefined();
  });
});
