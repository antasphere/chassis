import { and, eq, isNull } from 'drizzle-orm';
import { oauthClient, oauthConsent, type Db } from '@antasphere/chassis-db';

/**
 * Say in 1.7's words what Better Auth 1.6 left in the connected apps' rows
 * (PRDCT-3824). Every boot, not once: a rollback writes 1.6 rows again. A row
 * 1.7 wrote is never touched.
 *
 *  - A CONSENT. 1.7 records the resources a person consented to and asks again
 *    when a request names one the row does not hold; a 1.6 row holds none, so
 *    an app signing in again would ask its person for what they already
 *    granted. The one resource such an app could ever name is this instance's
 *    own, so that is what the row meant. 1.7 always writes the UserInfo claims
 *    consented to, an empty list included: a row with neither is 1.6's.
 *  - A PUBLIC CLIENT. 1.6 read `public`; 1.7 reads the authentication method
 *    alone, and takes a missing one for `client_secret_basic`, which would
 *    refuse a client that holds no secret.
 */
export async function carryOauthRowsOver(db: Db, resource: string): Promise<void> {
  await db
    .update(oauthConsent)
    .set({ resources: [resource] })
    .where(and(isNull(oauthConsent.resources), isNull(oauthConsent.requestedUserInfoClaims)));
  await db
    .update(oauthClient)
    .set({ tokenEndpointAuthMethod: 'none' })
    .where(and(eq(oauthClient.public, true), isNull(oauthClient.tokenEndpointAuthMethod)));
}
