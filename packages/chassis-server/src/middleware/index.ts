export {
  type AdmitResult,
  type PrincipalGate,
  admitPrincipal,
  authContext,
  requireAuth,
  requireNonGuest,
  requireRole,
  resolveSessionPrincipal
} from './auth-context.js';
export {
  RATE_LIMIT_SCHEMA,
  RATE_LIMIT_TABLE,
  type BucketDeclaration,
  type ClientIpFn,
  type QuotaDecision,
  type RateLimiters,
  type RequestQuotaService,
  createRateLimiters,
  createRequestQuota,
  emailKeyOf,
  ensureRateLimitTable,
  makeClientIp,
  principalBucketKey,
  quotaHeaderEntries,
  rateLimit,
  rateLimitStoreOf
} from './rate-limit.js';
export { requestId } from './request-id.js';
export { type ScopeAllowlistOptions, type ScopeRule, createScopeAllowlist, looksLikeJwt } from './scopes.js';
export { authBodyGuard } from './auth-body.js';
export { crossSiteGuard } from './cross-site.js';
export { idempotency, open, seal } from './idempotency.js';
export { MAX_JSON_DEPTH, exceedsJsonDepth, jsonDepthLimit } from './json-depth.js';
export { noStoreAuthenticated } from './no-store.js';
export { isPublicOauthPath, oauthPublicEndpoints } from './oauth-public.js';
export { buildCsp, hstsValue, inlineScriptHashes, securityHeaders } from './security-headers.js';
export {
  IMMUTABLE_ASSET_PREFIX,
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
  type SpaFallback,
  type StaticAssetsOptions,
  acceptedEncodings,
  loadSpaFallback,
  staticAssets,
  staticCacheControl
} from './static-assets.js';
