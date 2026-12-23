import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { oauthClient, type Db } from '@antasphere/chassis-db';
import { constantTimeEquals } from '../constant-time.js';
import { readRequestBodyOnce } from '../middleware/body-once.js';

/**
 * How a connected app presents its secret (PRDCT-3824).
 *
 * Better Auth 1.6.22 accepted a client's secret in the Basic header or in the
 * form, whichever the client had registered, and read the header's two halves
 * RAW. 1.7.30 enforces the registered `token_endpoint_auth_method` and form-
 * decodes the header (RFC 6749 §2.3.1), so an app that worked since the day it
 * registered would answer 401 `invalid_client`. This step keeps such an app
 * working: when the presented secret matches the client's stored hash, the
 * request is handed on carrying the SAME credentials in the client's
 * registered method, correctly encoded.
 *
 * Two more habits 1.6.22 allowed and 1.7.30 refuses are kept: the header and
 * the form both carrying the credentials (the header won: once it verifies, the
 * form's copy is dropped, unless the form names another client), and an
 * `Authorization` of another scheme (`Bearer …`, which it did not read here).
 *
 * It never admits anything: a secret that matches nothing, a public client, a
 * repeated key and an assertion are all handed on as they came, for the
 * library to judge, and a Basic header that does not verify stays on the
 * request, whatever the form says.
 */

const BASIC = /^Basic +(.*)$/i;
const BASIC_SCHEME = /^\s*Basic(\s|$)/i;
const FORM = /^application\/x-www-form-urlencoded\b/i;

interface Reading {
  clientId: string;
  clientSecret: string;
}

/** The library's default (`hashed`) storage of a client secret: unpadded base64url SHA-256. */
export function oauthSecretMatches(presented: string, stored: string): boolean {
  return constantTimeEquals(createHash('sha256').update(presented).digest('base64url'), stored);
}

const formEncode = (value: string) => new URLSearchParams([['', value]]).toString().slice(1);

function formDecode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/** The two ways to read a Basic header: as 1.7 does (form-decoded) first, then as 1.6.22 did (raw). */
function basicReadings(encoded: string): { decoded: Reading | null; raw: Reading } | null {
  const text = Buffer.from(encoded, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  if (colon <= 0 || colon === text.length - 1) return null;
  const raw = { clientId: text.slice(0, colon), clientSecret: text.slice(colon + 1) };
  const clientId = formDecode(raw.clientId);
  const clientSecret = formDecode(raw.clientSecret);
  return { decoded: clientId && clientSecret ? { clientId, clientSecret } : null, raw };
}

/**
 * The request the library should read: the same one, or one carrying the same
 * credentials the way the client registered. `body` is the form as text.
 */
export async function withRegisteredClientAuth(db: Db, received: Request, body: string): Promise<Request> {
  let request = received;
  const foreign = received.headers.get('authorization');
  if (foreign !== null && !BASIC_SCHEME.test(foreign)) {
    const headers = new Headers(received.headers);
    headers.delete('authorization');
    request = new Request(received.url, { method: received.method, headers, body });
  }

  const form = new URLSearchParams(body);
  const present = (key: string) => form.getAll(key).filter((v) => v.length > 0);
  if (present('client_assertion').length > 0 || present('client_assertion_type').length > 0) return request;

  const authorization = request.headers.get('authorization');
  const formIds = present('client_id');
  const formSecrets = present('client_secret');
  if (formIds.length > 1 || formSecrets.length > 1) return request;

  let candidates: Reading[];
  let wellFormedBasic: Reading | null = null;
  if (authorization) {
    const encoded = BASIC.exec(authorization)?.[1];
    if (encoded === undefined) return request;
    const readings = basicReadings(encoded);
    if (!readings) return request;
    wellFormedBasic = readings.decoded;
    candidates = readings.decoded ? [readings.decoded, readings.raw] : [readings.raw];
  } else {
    if (!formIds[0] || !formSecrets[0]) return request;
    candidates = [{ clientId: formIds[0], clientSecret: formSecrets[0] }];
  }

  for (const candidate of candidates) {
    const [client] = await db
      .select({ secret: oauthClient.clientSecret, method: oauthClient.tokenEndpointAuthMethod })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, candidate.clientId))
      .limit(1);
    if (!client?.secret || !oauthSecretMatches(candidate.clientSecret, client.secret)) continue;

    // A secret in the form beside a header that verifies: the header wins, as it did. A form that
    // names another client is no second copy of these credentials.
    const copyInForm = authorization !== null && formSecrets.length > 0;
    if (copyInForm && formIds[0] !== undefined && formIds[0] !== candidate.clientId) return request;

    const registered = client.method ?? 'client_secret_basic';
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    if (registered === 'client_secret_basic') {
      if (candidate === wellFormedBasic && !copyInForm) return request;
      form.delete('client_id');
      form.delete('client_secret');
      const pair = `${formEncode(candidate.clientId)}:${formEncode(candidate.clientSecret)}`;
      headers.set('authorization', `Basic ${Buffer.from(pair).toString('base64')}`);
    } else if (registered === 'client_secret_post') {
      if (!authorization) return request;
      headers.delete('authorization');
      form.set('client_id', candidate.clientId);
      form.set('client_secret', candidate.clientSecret);
    } else {
      return request;
    }
    return new Request(request.url, { method: request.method, headers, body: form.toString() });
  }
  return request;
}

/** Mounted in front of the sign-in library on the three endpoints a client authenticates at. */
export function registeredClientAuth(db: Db): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST' || !FORM.test(c.req.header('content-type') ?? '')) return next();
    const body = await readRequestBodyOnce(c);
    if (body) c.req.raw = await withRegisteredClientAuth(db, c.req.raw, body);
    return next();
  };
}
