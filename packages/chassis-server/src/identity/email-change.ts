import { jwtVerify } from 'jose';

/**
 * The landing of an email change (GET /verify-email on a `change-email-
 * verification` token): what this product promises about it, kept across the
 * sign-in library's 1.7 (PRDCT-3824).
 *
 * 1.6.22 did three things at once: the new address became the person's, it
 * became VERIFIED (they opened the link sent to it), and a browser with no
 * session was signed in, which is what makes an owner's change-email link
 * « sign-in-equivalent » (the members page says so before it hands one out).
 * 1.7.30 does the first only, and calls `afterEmailVerification` only for a
 * person who was already verified, so the audit row of the change went too.
 * The after-hook in better-auth.ts completes the landing from here.
 */
export interface EmailChange {
  userId: string;
  /** The address the token moves the person to. */
  newEmail: string;
}

/** The change a token carries, or null for any other token (a bad signature and an expired one included). */
export async function verifiedEmailChange(token: unknown, secret: string): Promise<EmailChange | null> {
  if (typeof token !== 'string') return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] });
    const { requestType, userId, updateTo } = payload as Record<string, unknown>;
    if (requestType !== 'change-email-verification') return null;
    if (typeof userId !== 'string' || typeof updateTo !== 'string') return null;
    return { userId, newEmail: updateTo };
  } catch {
    return null;
  }
}
