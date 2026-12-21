import { describe, expect, it } from 'vitest';
import { hubSignedInAt, pickHubAccountRow } from '@antasphere/chassis-server/identity';

/**
 * PRDCT-6831: which `account` row of the hub's provider carries a person's hub sign-in when they hold more than one
 * (`identity/hub-account-row.ts`). The rule, pinned branch by branch and in every order the rows can come in: a row
 * that can be renewed before one that cannot; then the sign-in established last (a browser sign-in's date, or the
 * command-line connect that rewrote every row); then the last write; then the id.
 */

/** An unsigned token whose payload is `claims`: the pick decodes, never verifies. */
const idTokenWith = (claims: Record<string, unknown>): string =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

const AT = (iso: string): Date => new Date(iso);
/** A row as a browser sign-in or a rotation leaves it: both tokens held. */
const row = (id: string, iat: number | null, updatedAt: string) => ({
  id,
  idToken: iat === null ? null : idTokenWith({ sub: 'hub-user', iat }),
  updatedAt: AT(updatedAt),
  holdsRefreshToken: true,
  holdsAccessToken: true
});
/** A row as the command-line connect leaves it: its refresh token, no access token, the identity token untouched. */
const connectRow = (id: string, iat: number | null, updatedAt: string) => ({
  ...row(id, iat, updatedAt),
  holdsAccessToken: false
});
/** A row the dead mark emptied. */
const deadRow = (id: string, iat: number | null, updatedAt: string) => ({
  ...row(id, iat, updatedAt),
  holdsRefreshToken: false,
  holdsAccessToken: false
});
/** Seconds since the epoch of an ISO date: what an identity token's `iat` holds. */
const iatOf = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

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

describe('pickHubAccountRow: a row that cannot be renewed', () => {
  it('never hides a row that can, even with the latest sign-in date and the last write', () => {
    const dead = deadRow('a', 1_766_000_000, '2026-12-21T09:00:00Z');
    const working = row('b', 1_765_000_000, '2026-12-01T00:00:00Z');
    for (const rows of orders([dead, working])) expect(pickHubAccountRow(rows)).toBe(working);
  });

  it('is still the answer when no row can be renewed: the latest sign-in’s', () => {
    const older = deadRow('a', 1_765_000_000, '2026-12-21T09:00:00Z');
    const latest = deadRow('b', 1_766_000_000, '2026-12-20T10:00:00Z');
    for (const rows of orders([older, latest])) expect(pickHubAccountRow(rows)).toBe(latest);
  });
});

describe('pickHubAccountRow: after a command-line connect, which rewrites every row', () => {
  const CONNECT = '2026-12-20T11:00:00.000Z';

  it('the row that renewed the connect’s token wins over the row that still holds the spent one, though that one carries the later browser sign-in', () => {
    // The state the old read left: the connect wrote one token on both rows, then one row alone was renewed. The
    // other still holds the token that renewal spent; presenting it would end the sign-in at the hub.
    const spent = connectRow('a', iatOf('2026-12-20T10:00:00Z'), CONNECT);
    const renewed = row('b', iatOf('2026-12-10T10:00:00Z'), '2026-12-20T11:20:00Z');
    for (const rows of orders([spent, renewed])) expect(pickHubAccountRow(rows)).toBe(renewed);
  });

  it('the same when the renewed row is the one with the later browser sign-in', () => {
    const spent = connectRow('a', iatOf('2026-12-10T10:00:00Z'), CONNECT);
    const renewed = row('b', iatOf('2026-12-20T10:00:00Z'), '2026-12-20T11:20:00Z');
    for (const rows of orders([spent, renewed])) expect(pickHubAccountRow(rows)).toBe(renewed);
  });

  it('with no row touched since, either row holds the same token: the id decides', () => {
    const a = connectRow('a', iatOf('2026-12-10T10:00:00Z'), CONNECT);
    const b = connectRow('b', iatOf('2026-12-20T10:00:00Z'), CONNECT);
    for (const rows of orders([a, b])) expect(pickHubAccountRow(rows)).toBe(a);
  });

  it('a browser sign-in after the connect wins over the connect', () => {
    const connect = connectRow('a', iatOf('2026-12-20T10:00:00Z'), CONNECT);
    const signedInAfter = row('b', iatOf('2026-12-20T12:00:00Z'), '2026-12-20T12:00:01Z');
    for (const rows of orders([connect, signedInAfter])) expect(pickHubAccountRow(rows)).toBe(signedInAfter);
  });

  it('a browser sign-in in the same second as the connect, written after it, wins too', () => {
    // An identity token's date is in whole seconds: it can read as earlier than a connect it followed.
    const connect = connectRow('a', iatOf('2026-12-20T10:00:00Z'), '2026-12-20T11:00:00.200Z');
    const signedInAfter = row('b', iatOf('2026-12-20T11:00:00Z'), '2026-12-20T11:00:00.800Z');
    for (const rows of orders([connect, signedInAfter])) expect(pickHubAccountRow(rows)).toBe(signedInAfter);
  });

  it('a row the connect wrote is not hidden by a dead row written after it', () => {
    const connect = connectRow('a', iatOf('2026-12-10T10:00:00Z'), CONNECT);
    const dead = deadRow('b', iatOf('2026-12-20T10:00:00Z'), '2026-12-20T11:30:00Z');
    for (const rows of orders([connect, dead])) expect(pickHubAccountRow(rows)).toBe(connect);
  });

  it('three rows: the renewed one wins over two that hold the spent token', () => {
    const spentA = connectRow('a', iatOf('2026-12-20T10:00:00Z'), CONNECT);
    const spentB = connectRow('b', null, CONNECT);
    const renewed = row('c', iatOf('2026-12-01T10:00:00Z'), '2026-12-20T11:20:00Z');
    for (const rows of orders([spentA, spentB, renewed])) expect(pickHubAccountRow(rows)).toBe(renewed);
  });
});
