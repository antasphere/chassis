import { createHmac, hkdfSync } from 'node:crypto';
import { constantTimeEquals } from '../constant-time.js';

/**
 * The completion token of a direct upload (PRDCT-6525): STATELESS, so a
 * function host needs no row between the two calls. It carries what the
 * start decided (who, where, which staging object, which bytes) and an
 * HMAC-SHA256 over it, under a sub-key derived from the instance's auth
 * secret by HKDF-SHA256 with its own purpose label (the `secret-box.ts`
 * derivation): a token minted for this purpose verifies under no other key,
 * and nothing else the instance signs verifies here.
 *
 * Wire form: `<payload>.<mac>`, both base64url, the payload the JSON below.
 * Rotating the auth secret invalidates every token in flight (15 minutes at
 * most), which is the intended cutover.
 */
export const DIRECT_UPLOAD_TOKEN_INFO = 'files:direct-upload-token';

export interface DirectUploadClaims {
  workspaceId: string;
  userId: string;
  stagingKey: string;
  /** Lowercase hex. */
  sha256: string;
  sizeBytes: number;
  contentType: string;
  originalName: string;
  /** Expiry, epoch milliseconds. */
  exp: number;
}

export type DirectUploadTokenVerdict =
  { ok: true; claims: DirectUploadClaims } | { ok: false; reason: 'malformed' | 'signature' | 'expired' };

export interface DirectUploadTokens {
  sign(claims: DirectUploadClaims): string;
  verify(token: string): DirectUploadTokenVerdict;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function createDirectUploadTokens(
  authSecret: string,
  now: () => number = Date.now
): DirectUploadTokens {
  if (typeof authSecret !== 'string' || authSecret.length === 0) {
    throw new Error('direct upload tokens need the auth secret');
  }
  const key = Buffer.from(hkdfSync('sha256', authSecret, Buffer.alloc(0), DIRECT_UPLOAD_TOKEN_INFO, 32));
  const mac = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url');

  return {
    sign(claims) {
      const payload = Buffer.from(
        JSON.stringify({
          workspaceId: claims.workspaceId,
          userId: claims.userId,
          stagingKey: claims.stagingKey,
          sha256: claims.sha256,
          sizeBytes: claims.sizeBytes,
          contentType: claims.contentType,
          originalName: claims.originalName,
          exp: claims.exp
        }),
        'utf8'
      ).toString('base64url');
      return `${payload}.${mac(payload)}`;
    },

    verify(token) {
      const parts = typeof token === 'string' ? token.split('.') : [];
      if (parts.length !== 2) return { ok: false, reason: 'malformed' };
      const [payload, given] = parts as [string, string];
      if (!BASE64URL.test(payload) || !BASE64URL.test(given)) return { ok: false, reason: 'malformed' };
      if (!constantTimeEquals(mac(payload), given)) return { ok: false, reason: 'signature' };
      let claims: DirectUploadClaims;
      try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DirectUploadClaims;
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      if (
        typeof claims !== 'object' ||
        claims === null ||
        typeof claims.workspaceId !== 'string' ||
        typeof claims.userId !== 'string' ||
        typeof claims.stagingKey !== 'string' ||
        typeof claims.sha256 !== 'string' ||
        typeof claims.sizeBytes !== 'number' ||
        typeof claims.contentType !== 'string' ||
        typeof claims.originalName !== 'string' ||
        typeof claims.exp !== 'number'
      ) {
        return { ok: false, reason: 'malformed' };
      }
      if (now() >= claims.exp) return { ok: false, reason: 'expired' };
      return { ok: true, claims };
    }
  };
}
