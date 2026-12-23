import { and, eq } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import { account, type Db } from '@antasphere/chassis-db';
import { HUB_SSO_PROVIDER_ID } from './hub-sso.js';

/**
 * Which `account` row of the hub's provider carries a person's hub sign-in (PRDCT-6831).
 *
 * A person is meant to hold ONE such row, and nothing in the schema says so: the table has no unique index on
 * (user, provider), and two first links that race each other (two callbacks, a callback and a command-line connect)
 * each insert one. From then on the writers do not write the same rows:
 *
 *  - a BROWSER SIGN-IN rewrites the one row better-auth finds: both tokens, and the identity token it alone writes;
 *  - the COMMAND-LINE CONNECT (`HubGrantService.acquireFromConnect`) rewrites EVERY row at once: its refresh token
 *    on each, the access token emptied, the identity token left as it was;
 *  - a ROTATION and the DEAD MARK rewrite the row that was read, by its id.
 *
 * A read that takes « one row, no order » follows Postgres's physical order, which moves at every write: after a
 * completed browser sign-in the service could keep presenting the OTHER row's older sign-in, with the rights that
 * one was granted, for as long as that row came first.
 *
 * So every reader of the person's hub sign-in goes through `pickHubAccountRow`, and the pick is a rule, never an
 * accident of the table. It names the row whose sign-in was ESTABLISHED last, and among those the row that carried
 * it furthest:
 *
 *  1. A row that can still be renewed (it holds a refresh token) before a row that cannot: a dead row never hides
 *     a sign-in that works. The next browser sign-in writes a row that holds one, with the latest date.
 *  2. Then the sign-in established last: for each row, the later of its browser sign-in (the issue date of its
 *     identity token) and the last connect still visible. A connect is visible through the rows it wrote and
 *     nothing touched since (a refresh token, no access token), and it rewrote EVERY row: a row that holds an
 *     access token again after it was either renewed from the connect's token or signed in anew.
 *  3. Then the row WRITTEN LAST (`updatedAt`): after a rotation it is the rotated row, the only one whose refresh
 *     token the hub has not seen spent. This is what keeps a connect's sign-in on the row that renewed it, when
 *     the other rows still hold the token the renewal spent.
 *  4. Then the id, so the answer never depends on the table.
 *
 * A database that already holds two rows therefore heals at the upgrade with no act from the person, in both
 * states the old read left behind: a browser sign-in whose row was never read (rule 2 names it, though the older
 * row was renewed after it), and a connect one row renewed alone (rule 3 names that row, though the other carries
 * the later browser sign-in). Presenting a spent refresh token would end the person's sign-in at the hub: while the
 * row that renewed a token can still be renewed, the rule never names a sibling that holds the token it spent.
 *
 * One state is left as it is, on purpose: the row that renewed a connect's token then got the dead mark, and its
 * sibling still holds the connect's spent token. Rule 1 leaves that sibling alone in the pool, so its token is
 * presented once, the hub refuses it, and the person signs in again: where the dead mark had already brought them.
 * The date of rule 2 also sets the hub's clock (the identity token) beside this service's (a connect's write): a
 * hub ahead by more than the time between a browser sign-in and a connect could rank the two the wrong way round.
 */

/** The columns the pick ranks on. Never a token's value, save the identity token it takes the issue date of. */
export interface HubAccountRowRank {
  id: string;
  idToken: string | null;
  updatedAt: Date;
  /** Whether the row holds a refresh token: without one it cannot be renewed (the dead mark). */
  holdsRefreshToken: boolean;
  /** Whether the row holds an access token: a row with a refresh token and none is the connect's, untouched. */
  holdsAccessToken: boolean;
}

/**
 * When the browser sign-in that last wrote the row happened, in milliseconds: the `iat` of the stored identity
 * token, decoded and never verified (the row holds only what this service wrote, and the date only ranks a person's
 * own rows). Null when there is none or when it is not a readable JWT (a value encrypted at rest reads as none: the
 * rank then falls to the last write).
 */
export function hubSignedInAt(idToken: string | null): number | null {
  if (!idToken) return null;
  try {
    const { iat } = decodeJwt(idToken);
    return typeof iat === 'number' && Number.isFinite(iat) ? iat * 1000 : null;
  } catch {
    return null;
  }
}

/** A row the command-line connect wrote and nothing touched since: a refresh token, no access token. */
const untouchedSinceConnect = (row: HubAccountRowRank): boolean =>
  row.holdsRefreshToken && !row.holdsAccessToken;

const NEVER = Number.NEGATIVE_INFINITY;

/** The row that carries the person's hub sign-in among their rows of the hub's provider; null when there is none. */
export function pickHubAccountRow<T extends HubAccountRowRank>(rows: readonly T[]): T | null {
  // Rule 1: the rows that can be renewed, when there is one.
  const renewable = rows.filter((row) => row.holdsRefreshToken);
  const pool = renewable.length > 0 ? renewable : rows;
  // The last connect still visible: the latest write among the rows it wrote and nothing touched since.
  const connectAt = pool
    .filter(untouchedSinceConnect)
    .reduce((latest, row) => Math.max(latest, row.updatedAt.getTime()), NEVER);
  // Rule 2: when the sign-in each row carries was established, the later of its browser sign-in and that connect.
  const establishedAt = (row: T): number => Math.max(hubSignedInAt(row.idToken) ?? NEVER, connectAt);

  let best: T | null = null;
  let bestEstablishedAt = NEVER;
  for (const row of pool) {
    const at = establishedAt(row);
    if (best === null || ranksBefore(row, at, best, bestEstablishedAt)) {
      best = row;
      bestEstablishedAt = at;
    }
  }
  return best;
}

function ranksBefore(
  a: HubAccountRowRank,
  aEstablishedAt: number,
  b: HubAccountRowRank,
  bEstablishedAt: number
): boolean {
  if (aEstablishedAt !== bEstablishedAt) return aEstablishedAt > bEstablishedAt;
  // Rule 3, then rule 4.
  const aWritten = a.updatedAt.getTime();
  const bWritten = b.updatedAt.getTime();
  if (aWritten !== bWritten) return aWritten > bWritten;
  return a.id < b.id;
}

/** What a reader of the person's hub sign-in gets of the row that carries it. */
export interface HubAccountRow {
  id: string;
  accessToken: string | null;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
  idToken: string | null;
  updatedAt: Date;
}

/**
 * The row that carries the person's hub sign-in, read from the database: every row of the person with the hub's
 * provider (one, save the residue above), then the pick. The ONE query behind the grant and the sign-out's hint.
 */
export async function readHubAccountRow(db: Db, userId: string): Promise<HubAccountRow | null> {
  const rows = await db
    .select({
      id: account.id,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      accessTokenExpiresAt: account.accessTokenExpiresAt,
      idToken: account.idToken,
      updatedAt: account.updatedAt
    })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, HUB_SSO_PROVIDER_ID)));
  return pickFull(rows);
}

/** The pick over whole rows. */
function pickFull<T extends HubAccountRow>(rows: readonly T[]): T | null {
  const picked = pickHubAccountRow(
    rows.map((row) => ({
      id: row.id,
      idToken: row.idToken,
      updatedAt: row.updatedAt,
      holdsRefreshToken: row.refreshToken !== null,
      holdsAccessToken: row.accessToken !== null
    }))
  );
  return picked === null ? null : (rows.find((row) => row.id === picked.id) ?? null);
}

/** The requests (their auth context) that met one identity on rows of two people. */
const SHARED = new WeakSet<object>();

/** Whether this request met one identity on the rows of two different people: nobody is signed in, an operator decides. */
export const sharedBetweenPeople = (context: object): boolean => SHARED.has(context);

/** The two lookups of the sign-in library's internal adapter that resolve a provider's subject to an account row. */
interface AccountLookups {
  findUserById: (id: string) => Promise<unknown>;
  findAccountOwnerByKey: (key: { providerId: string; accountId: string }) => Promise<unknown>;
  findAccountByKey: (key: { providerId: string; accountId: string }) => Promise<unknown>;
}

/**
 * The library's lookups, for a person who holds two rows of ONE identity (PRDCT-3824).
 *
 * Better Auth 1.6.22 took the first row it met. 1.7 throws « Multiple accounts match », which the callback answers
 * `internal_server_error`: every person the header comment describes would be locked out of the tool by the upgrade,
 * with no act of theirs to get back in. When all the rows of the key belong to one person there is nothing to
 * decide about WHO signs in, so the row is this file's own pick. Rows of two different people stay the library's to
 * refuse, and `sharedBetweenPeople` then says why. Nothing is deleted.
 */
export function withTwinAccountRows<T extends AccountLookups>(db: Db, context: { internalAdapter: T }): T {
  const adapter = context.internalAdapter;
  const pickTwin = async (key: { providerId: string; accountId: string }) => {
    const rows = await db
      .select()
      .from(account)
      .where(and(eq(account.providerId, key.providerId), eq(account.accountId, key.accountId)));
    if (rows.length < 2) return null;
    if (new Set(rows.map((row) => row.userId)).size > 1) {
      SHARED.add(context);
      return null;
    }
    return pickFull(rows);
  };
  return {
    ...adapter,
    findAccountOwnerByKey: async (key: { providerId: string; accountId: string }) => {
      const row = await pickTwin(key);
      const user = row ? await adapter.findUserById(row.userId) : null;
      return row && user ? { kind: 'owned', user, account: row } : adapter.findAccountOwnerByKey(key);
    },
    findAccountByKey: async (key: { providerId: string; accountId: string }) =>
      (await pickTwin(key)) ?? adapter.findAccountByKey(key)
  };
}
