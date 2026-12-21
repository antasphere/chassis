import { and, eq } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import { account, type Db } from '@antasphere/chassis-db';
import { HUB_SSO_PROVIDER_ID } from './hub-sso.js';

/**
 * Which `account` row of the hub's provider carries a person's hub sign-in (PRDCT-6831).
 *
 * A person is meant to hold ONE such row, and nothing in the schema says so: the table has no unique index on
 * (user, provider), and two first links that race each other (two callbacks, a callback and a command-line connect)
 * each insert one. From then on the writers disagree on purpose or by accident: a browser sign-in rewrites the one
 * row better-auth finds, the command-line connect rewrites every row, a rotation rewrites the row it read. A read
 * that takes « one row, no order » then follows Postgres's physical order, which moves at every write: after a
 * completed browser sign-in the service could keep presenting the OTHER row's older sign-in, with the rights that
 * one was granted, for as long as that row came first.
 *
 * So every reader of the person's hub sign-in goes through `pickHubAccountRow`, and the pick is a rule, never an
 * accident of the table:
 *
 *  1. the row of the LATEST BROWSER SIGN-IN (the issue date of the identity token the sign-in stored on it; only a
 *     browser sign-in writes that column), so a completed sign-in is the one in use from its callback on, and a
 *     database that already holds two rows heals at the upgrade with no act from the person;
 *  2. then the row WRITTEN LAST (`updatedAt`), which is the rotated row after a rotation, and what is left to rank
 *     on when no row carries a readable identity token;
 *  3. then the id, so the answer never depends on the table.
 *
 * The command-line connect writes every row with the same sign-in, so whichever row the rule names holds it; the
 * rotation and the dead mark that follow write the row the rule named and are keyed by its id.
 */

/** The columns the pick ranks on. */
export interface HubAccountRowRank {
  id: string;
  idToken: string | null;
  updatedAt: Date;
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

/** The row that carries the person's hub sign-in among their rows of the hub's provider; null when there is none. */
export function pickHubAccountRow<T extends HubAccountRowRank>(rows: readonly T[]): T | null {
  let best: T | null = null;
  let bestSignedInAt: number | null = null;
  for (const row of rows) {
    const signedInAt = hubSignedInAt(row.idToken);
    if (best === null || ranksBefore(row, signedInAt, best, bestSignedInAt)) {
      best = row;
      bestSignedInAt = signedInAt;
    }
  }
  return best;
}

function ranksBefore(
  a: HubAccountRowRank,
  aSignedInAt: number | null,
  b: HubAccountRowRank,
  bSignedInAt: number | null
): boolean {
  if (aSignedInAt !== bSignedInAt) {
    if (aSignedInAt === null) return false;
    if (bSignedInAt === null) return true;
    return aSignedInAt > bSignedInAt;
  }
  const aWritten = a.updatedAt.getTime();
  const bWritten = b.updatedAt.getTime();
  if (aWritten !== bWritten) return aWritten > bWritten;
  return a.id < b.id;
}

/** What a reader of the person's hub sign-in gets of the row that carries it. */
export interface HubAccountRow extends HubAccountRowRank {
  accessToken: string | null;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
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
  return pickHubAccountRow(rows);
}
