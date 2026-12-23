/**
 * The columns a released database keeps although Better Auth 1.7 no longer
 * asks for them, or asks for them NOT NULL (chassis 3.0.0, PRDCT-3824).
 *
 * `auth-schema.ts` is generated, and a tool's drift guard regenerates it to
 * compare: this is the schema-only plugin the generator's config lists LAST
 * (the template's `apps/server/scripts/auth-schema-config.ts`), so the
 * generated file, the snapshot and an ADDITIVE migration chain agree, and the
 * previous image still runs on the migrated database. No endpoint, no runtime
 * counterpart: the server does not register it.
 *
 *  - `oauth_client.public` and `type` left the library's schema in 1.7. 1.6.22
 *    refuses a public client whose `public` is null, so the server keeps
 *    writing it (identity/better-auth.ts).
 *  - the token of an access token and the dates of a token and a consent are
 *    NOT NULL in 1.7's shape. Both versions always write them; tightening a
 *    released column is not an additive change.
 */
export const authSchemaKeptColumns = {
  id: 'kept-columns',
  schema: {
    oauthClient: {
      fields: {
        public: { type: 'boolean', required: false, input: false },
        type: { type: 'string', required: false, input: false }
      }
    },
    oauthRefreshToken: {
      fields: {
        expiresAt: { type: 'date', required: false },
        createdAt: { type: 'date', required: false }
      }
    },
    oauthAccessToken: {
      fields: {
        token: { type: 'string', unique: true, required: false },
        expiresAt: { type: 'date', required: false },
        createdAt: { type: 'date', required: false }
      }
    },
    oauthConsent: {
      fields: {
        createdAt: { type: 'date', required: false },
        updatedAt: { type: 'date', required: false }
      }
    }
  }
} as const;
