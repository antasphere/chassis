/**
 * What an app may say about itself when it registers on this instance's own
 * authorization server (RFC 7591), and what the server publishes about itself.
 *
 * Better Auth 1.7 reads more of a registration than 1.6.22 did and offers more
 * on the token endpoint: `private_key_jwt` with a key address to fetch, DPoP-
 * bound tokens, a back-channel logout address the server would POST to when a
 * person signs out. This server's own endpoints (`/mcp`, `/api/v1`) read plain
 * bearer tokens and nothing here asks for an outgoing call to an address an
 * anonymous registrant chose, so those stay out (PRDCT-3824): the fields are
 * dropped, as 1.6.22 dropped every field it did not know, and the discovery
 * documents do not offer them.
 */

/** The fields of a registration 1.6.22 read. Anything else is dropped before the library sees it. */
const REGISTRATION_FIELDS: ReadonlySet<string> = new Set([
  'redirect_uris',
  'scope',
  'client_name',
  'client_uri',
  'logo_uri',
  'contacts',
  'tos_uri',
  'policy_uri',
  'software_id',
  'software_version',
  'software_statement',
  'post_logout_redirect_uris',
  'token_endpoint_auth_method',
  'grant_types',
  'response_types',
  'subject_type',
  'skip_consent'
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** How a client may authenticate here: what 1.6.22 accepted, and all the previous image can still read. */
export const CLIENT_AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'] as const;

export function isClientAuthMethod(value: unknown): boolean {
  return value === undefined || (CLIENT_AUTH_METHODS as readonly unknown[]).includes(value);
}

/**
 * The application type 1.7 wants to know (1.6.22 did not ask, and an app that
 * says nothing would be `web`, which refuses every loopback and custom-scheme
 * address): an app whose addresses are all https is `web`, any other is
 * `native`, whose rules admit loopback http and private schemes.
 */
export function applicationTypeOf(redirectUris: unknown): 'web' | 'native' {
  const uris = Array.isArray(redirectUris) ? redirectUris : [];
  return uris.every((uri) => typeof uri === 'string' && /^https:\/\//i.test(uri)) ? 'web' : 'native';
}

/**
 * Bring a registration back to what 1.6.22 read, IN PLACE (the library's
 * endpoint parses this same object). An anonymous registrant gets a public
 * client whatever method it named, as before: no secret is handed to a caller
 * nobody vouched for.
 */
export function normalizeRegistration(body: Record<string, unknown>, opts: { anonymous: boolean }): void {
  for (const key of Object.keys(body)) if (!REGISTRATION_FIELDS.has(key)) delete body[key];
  body.application_type = applicationTypeOf(body.redirect_uris);
  if (opts.anonymous) body.token_endpoint_auth_method = 'none';
}

/**
 * The scopes a registration asked for, or null when it asked for none (the
 * library's default list is then what it gets). 1.7 validates what was asked
 * and stores every allowed scope instead: what an app registers with is its
 * limit, so the after-hook writes this back.
 */
export function registeredScopes(body: unknown): string[] | null {
  const scope = (body as { scope?: unknown } | null | undefined)?.scope;
  const scopes = typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [];
  return scopes.length > 0 ? scopes : null;
}

/** Members 1.7 publishes for capabilities this server does not offer (see the header comment). */
const UNOFFERED_METADATA = [
  'dpop_signing_alg_values_supported',
  'backchannel_logout_supported',
  'backchannel_logout_session_supported',
  'token_endpoint_auth_signing_alg_values_supported',
  'introspection_endpoint_auth_signing_alg_values_supported',
  'revocation_endpoint_auth_signing_alg_values_supported'
];
const AUTH_METHOD_LISTS = [
  'token_endpoint_auth_methods_supported',
  'introspection_endpoint_auth_methods_supported',
  'revocation_endpoint_auth_methods_supported'
];

/** A discovery document reduced to what this server really offers. */
export function offeredMetadata(document: Record<string, unknown>): Record<string, unknown> {
  const out = { ...document };
  for (const key of UNOFFERED_METADATA) delete out[key];
  for (const key of AUTH_METHOD_LISTS) {
    if (Array.isArray(out[key])) out[key] = out[key].filter((method) => isClientAuthMethod(method));
  }
  return out;
}

/**
 * The person's claims in the ID token, for the scopes granted: what 1.6.22 put
 * there itself. 1.7 moved them to `/oauth2/userinfo`; an app that reads the ID
 * token it always read keeps finding them.
 */
export function idTokenPersonClaims(
  user: {
    name?: string | null | undefined;
    image?: string | null | undefined;
    email?: string | null | undefined;
    emailVerified?: boolean | null | undefined;
  },
  scopes: readonly string[]
): Record<string, unknown> {
  const words = (user.name ?? '').split(' ').filter((word) => word !== '');
  return {
    ...(scopes.includes('profile')
      ? {
          name: user.name ?? undefined,
          picture: user.image ?? undefined,
          given_name: words.length > 1 ? words.slice(0, -1).join(' ') : undefined,
          family_name: words.length > 1 ? words.at(-1) : undefined
        }
      : {}),
    ...(scopes.includes('email')
      ? { email: user.email ?? undefined, email_verified: user.emailVerified ?? false }
      : {})
  };
}
