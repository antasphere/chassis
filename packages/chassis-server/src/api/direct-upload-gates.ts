import type { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import {
  fileDirectUploadCompleteRoute,
  fileDirectUploadRoute,
  fileUploadRoute
} from '@antasphere/chassis-contract/routes';
import {
  routeEntitlementKey,
  type EntitlementRequest,
  type RouteEntitlementEntry
} from '@antasphere/chassis-contract';
import { entitlementGate, honoPath, usageEmitter, type EntitlementGateDeps } from '../entitlements/gate.js';

/**
 * The billing rail on the direct uploads (PRDCT-6525), derived from what the
 * tool declared on the STREAMED upload (`POST /files`): a tool prices the
 * upload once, and both ways of uploading are judged and metered alike.
 *
 * Why the gate cannot be put on the start route as it is: the streamed
 * route's declaration judges the request's own `Content-Length` (the bytes
 * ride in its body), and the meter's emit runs after the route's 2xx; a start
 * carries a small JSON body and no bytes, and its 2xx stores nothing. So:
 *
 *  - START (`POST /files/direct-uploads`): the streamed route's gate, its
 *    feature, limit and meter hooks called with a request whose
 *    `Content-Length` reads the announced `sizeBytes`, so the plan limit,
 *    the instance cap of the oss entitlements, the credit check and the 411
 *    are the streamed route's, on the size the bucket will be held to. Its
 *    usage sink is silenced: nothing is stored yet.
 *  - COMPLETE (`POST /files/direct-uploads/complete`): the gate's emit half
 *    alone (`usageEmitter`), after the 2xx that records the file, with the
 *    size the handler audited (`metadata.sizeBytes`, the streamed route's own
 *    convention), so an upload never completed is never billed.
 *
 * Registered only when the switch is on and the tool declares the streamed
 * route; a tool that declares a direct route itself keeps its own.
 */
export function registerDirectUploadGates(api: OpenAPIHono, deps: EntitlementGateDeps): void {
  const upload = deps.declarations.get(routeEntitlementKey(fileUploadRoute));
  if (!upload) return;

  // The announced size, read from the start's JSON body once (Hono caches the
  // parse for the route's validator), keyed by the request's headers object:
  // the one handle the gate's request view shares with this middleware.
  const announced = new WeakMap<object, number>();
  const withSize = (ctx: EntitlementRequest, size: number | undefined): EntitlementRequest => ({
    ...ctx,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-length' ? String(size ?? 0) : ctx.headers.get(name)
    }
  });
  const startCtx = (ctx: EntitlementRequest) => withSize(ctx, announced.get(ctx.headers));

  if (!deps.declarations.has(routeEntitlementKey(fileDirectUploadRoute))) {
    const feature = upload.feature;
    const start: RouteEntitlementEntry = {
      route: fileDirectUploadRoute,
      ...(upload.meter
        ? {
            meter: {
              ...upload.meter,
              ...(upload.meter.quantity ? { quantity: (ctx) => upload.meter!.quantity!(startCtx(ctx)) } : {}),
              ...(upload.meter.actor ? { actor: (ctx) => upload.meter!.actor!(startCtx(ctx)) } : {})
            }
          }
        : {}),
      ...(upload.limit
        ? { limit: { key: upload.limit.key, value: (ctx) => upload.limit!.value(startCtx(ctx)) } }
        : {}),
      ...(feature
        ? {
            feature:
              typeof feature === 'string' || !feature.when
                ? feature
                : { key: feature.key, when: (ctx) => feature.when!(startCtx(ctx)) }
          }
        : {}),
      ...(upload.actor ? { actor: (ctx) => upload.actor!(startCtx(ctx)) } : {})
    };
    const readSize: MiddlewareHandler = async (c, next) => {
      const body = (await c.req.json().catch(() => undefined)) as { sizeBytes?: unknown } | undefined;
      const size = body?.sizeBytes;
      if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0)
        announced.set(c.req.raw.headers, size);
      return next();
    };
    const path = honoPath(fileDirectUploadRoute.path);
    api.on('POST', path, readSize);
    api.on('POST', path, entitlementGate(start, { ...deps, usage: { emit: async () => {} } }));
  }

  if (upload.meter && !deps.declarations.has(routeEntitlementKey(fileDirectUploadCompleteRoute))) {
    const meter = upload.meter;
    // After the handler: the audited size (the bytes recorded) stands for the
    // body's length, so a hook on either reads the stored size.
    const completeCtx = (ctx: EntitlementRequest) => {
      const stored = ctx.audit?.metadata?.sizeBytes;
      return typeof stored === 'number' ? withSize(ctx, stored) : ctx;
    };
    const complete: RouteEntitlementEntry = {
      route: fileDirectUploadCompleteRoute,
      meter: {
        ...meter,
        ...(meter.quantity ? { quantity: (ctx) => meter.quantity!(completeCtx(ctx)) } : {}),
        ...(meter.actor ? { actor: (ctx) => meter.actor!(completeCtx(ctx)) } : {})
      }
    };
    api.on('POST', honoPath(fileDirectUploadCompleteRoute.path), usageEmitter(complete, deps));
  }
}
