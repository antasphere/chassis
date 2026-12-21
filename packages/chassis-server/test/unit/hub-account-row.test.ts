import { describe, expect, it } from 'vitest';
import { hubSignedInAt, pickHubAccountRow } from '@antasphere/chassis-server/identity';

/**
 * PRDCT-6831: which `account` row of the hub's provider carries a person's hub sign-in when they hold more than one
 * (`identity/hub-account-row.ts`). The rule, pinned branch by branch: the latest browser sign-in first (the issue
 * date of the stored identity token), then the last write, then the id; and never the order the rows came in.
 */

/** An unsigned token whose payload is `claims`: the pick decodes, never verifies. */
const idTokenWith = (claims: Record<string, unknown>): string =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

const AT = (iso: string): Date => new Date(iso);
const row = (id: string, iat: number | null, updatedAt: string) => ({
  id,
  idToken: iat === null ? null : idTokenWith({ sub: 'hub-user', iat }),
  updatedAt: AT(updatedAt)
});

/** Every order the rows can come in. */
function orders<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])
  );
}

describe('hubSignedInAt', () => {
  it('reads the issue date of the identity token, in milliseconds', () => {
    expect(hubSignedInAt(idTokenWith({ iat: 1_766_000_000 }))).toBe(1_766_000_000_000);
  });

  it('answers null for no token, a token that is not a JWT, and a token without a usable date', () => {
    expect(hubSignedInAt(null)).toBeNull();
    expect(hubSignedInAt('')).toBeNull();
    expect(hubSignedInAt('not-a-jwt')).toBeNull();
    expect(hubSignedInAt('$ba$encrypted-at-rest')).toBeNull();
    expect(hubSignedInAt(idTokenWith({ sub: 'hub-user' }))).toBeNull();
    expect(hubSignedInAt(idTokenWith({ iat: 'yesterday' }))).toBeNull();
  });
});

describe('pickHubAccountRow', () => {
  it('answers null for no row and the row itself for one', () => {
    expect(pickHubAccountRow([])).toBeNull();
    const only = row('a', null, '2026-01-01T00:00:00Z');
    expect(pickHubAccountRow([only])).toBe(only);
  });

  it('takes the row of the latest browser sign-in, even when the other row was written after it', () => {
    // What a database that already holds two rows looks like: the older sign-in's row kept being renewed (written)
    // after the person signed in again on the other one.
    const older = row('a', 1_765_000_000, '2026-12-21T09:00:00Z');
    const latest = row('b', 1_766_000_000, '2026-12-20T10:00:00Z');
    for (const rows of orders([older, latest])) expect(pickHubAccountRow(rows)).toBe(latest);
  });

  it('takes a row with a sign-in date over a row with none, whatever their writes', () => {
    const none = row('a', null, '2026-12-21T09:00:00Z');
    const signedIn = row('b', 1_765_000_000, '2026-12-01T00:00:00Z');
    for (const rows of orders([none, signedIn])) expect(pickHubAccountRow(rows)).toBe(signedIn);
  });

  it('on the same sign-in date, takes the row written last (the rotated row after a rotation)', () => {
    const stale = row('a', 1_766_000_000, '2026-12-20T10:00:00Z');
    const rotated = row('b', 1_766_000_000, '2026-12-20T10:15:00Z');
    for (const rows of orders([stale, rotated])) expect(pickHubAccountRow(rows)).toBe(rotated);
  });

  it('with no sign-in date on any row, takes the row written last', () => {
    const first = row('a', null, '2026-12-20T10:00:00Z');
    const last = row('b', null, '2026-12-20T10:00:01Z');
    for (const rows of orders([first, last])) expect(pickHubAccountRow(rows)).toBe(last);
  });

  it('on a full tie, takes the lowest id: the answer never depends on the order of the rows', () => {
    const a = row('a', 1_766_000_000, '2026-12-20T10:00:00Z');
    const b = row('b', 1_766_000_000, '2026-12-20T10:00:00Z');
    const c = row('c', 1_766_000_000, '2026-12-20T10:00:00Z');
    for (const rows of orders([a, b, c])) expect(pickHubAccountRow(rows)).toBe(a);
  });

  it('ranks three rows by the whole rule', () => {
    const noDate = row('a', null, '2026-12-22T00:00:00Z');
    const older = row('b', 1_765_000_000, '2026-12-21T00:00:00Z');
    const latest = row('c', 1_766_000_000, '2026-12-20T00:00:00Z');
    for (const rows of orders([noDate, older, latest])) expect(pickHubAccountRow(rows)).toBe(latest);
  });
});
