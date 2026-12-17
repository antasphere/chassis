import { OpenAPIHono } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import {
  auditedSizeBytes,
  declaredContentLength,
  declareRouteEntitlements,
  type Principal,
  type ToolEntitlements,
  type UsageEvent
} from '@antasphere/chassis-contract';
import { registerDirectUploadGates } from '../../src/api/direct-upload-gates.js';
import type {
  CreditCheckRequest,
  EntitlementCloud,
  EntitlementProfiles
} from '../../src/entitlements/index.js';
import type { Logger } from '../../src/logger.js';

/**
 * PRDCT-6525: the direct uploads judged and metered from the tool's
 * declaration on the STREAMED upload. The start is judged on the announced
 * `sizeBytes` (the plan limit, the credit check's quantity, the oss cap) and
 * emits nothing; the completion emits the one usage event, with the size the
 * handler audited.
 */
const logger = { error() {}, warn() {}, info() {}, debug() {} } as unknown as Logger;

const TOOL: ToolEntitlements = {
  actions: [{ key: 'files.upload', creditsPerUnit: 5, unit: 'bytes', label: 'Upload' }],
  limits: { 'files.maxBytes': { oss: 100, free: 50, pro: 500 } },
  features: {}
};
const DECLARED = declareRouteEntitlements([
  {
    route: { method: 'post', path: '/files' },
    meter: { key: 'files.upload', unit: 'bytes', quantity: auditedSizeBytes },
    limit: { key: 'files.maxBytes', value: declaredContentLength }
  }
]);

function fixture(cloud: boolean, declared = DECLARED) {
  const app = new OpenAPIHono();
  const emitted: UsageEvent[] = [];
  const credits: CreditCheckRequest[] = [];
  const ossChecks: Array<{ key: string; quantity: number }> = [];
  const principal: Principal = {
    userId: 'user-1',
    email: 'u@example.test',
    name: 'U',
    workspaceId: 'ws-1',
    role: 'member',
    origin: cloud ? 'hub' : 'local',
    via: 'session',
    scopes: null,
    ...(cloud ? { accountRef: 'acct-1' } : {})
  } as Principal;
  app.use('*', async (c, next) => {
    c.set('principal', principal);
    await next();
  });
  const cloudDeps: EntitlementCloud | undefined = cloud
    ? {
        profiles: {
          get: async () => ({
            plan: 'free',
            limits: { 'files.maxBytes': 50 },
            features: new Set<string>(),
            source: 'hub',
            upgradeUrl: null
          })
        } as unknown as EntitlementProfiles,
        upgradeUrl: 'https://hub.test',
        credits: {
          check: async (req) => {
            credits.push(req);
            return { allowed: true, source: 'hub', check: null };
          }
        },
        hubSubject: async () => 'hub-sub-1'
      }
    : undefined;
  registerDirectUploadGates(app, {
    declarations: declared,
    tool: TOOL,
    entitlements: {
      check: async (_p, action) => {
        ossChecks.push({ key: action.key, quantity: action.quantity });
        return action.quantity > 100 ? { allowed: false, reason: 'over the cap' } : { allowed: true };
      },
      getRequestQuota: async () => ({ perMinute: 0, burstPerSecond: 0 })
    },
    usage: { emit: async (e) => void emitted.push(e) },
    cloud: cloudDeps,
    source: async () => ({ instanceId: 'inst', edition: cloud ? 'cloud' : 'oss', version: 'test' }),
    logger
  });
  app.post('/files/direct-uploads', (c) => c.json({ started: true }, 201));
  app.post('/files/direct-uploads/complete', (c) => {
    c.set('audit', {
      action: 'file.upload',
      resourceType: 'file',
      resourceId: 'file-9',
      metadata: { sizeBytes: 42, direct: true }
    });
    return c.json({ ok: true }, 201);
  });
  const post = (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    return app.request(path, {
      method: 'POST',
      // What a real client's request carries (an in-process Request has no length of its own).
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) },
      body: text
    });
  };
  return { post, emitted, credits, ossChecks };
}

const startBody = (sizeBytes: number) => ({
  originalName: 'a.bin',
  contentType: 'application/octet-stream',
  sizeBytes,
  sha256: 'a'.repeat(64)
});

describe('direct-upload gates, cloud (a metered account)', () => {
  it('the start is judged on the announced size: over the plan limit is 403 plan_required', async () => {
    const f = fixture(true);
    const res = await f.post('/files/direct-uploads', startBody(51));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('plan_required');
    expect(f.credits).toEqual([]);
  });

  it('the start within the plan asks the credit check for the announced size, and emits nothing', async () => {
    const f = fixture(true);
    const res = await f.post('/files/direct-uploads', startBody(50));
    expect(res.status).toBe(201);
    expect(f.credits).toEqual([
      { accountRef: 'acct-1', actionKey: 'files.upload', quantity: 50, unit: 'bytes' }
    ]);
    expect(f.emitted).toEqual([]);
  });

  it('the completion emits the one usage event, with the audited size and the recorded file', async () => {
    const f = fixture(true);
    const res = await f.post('/files/direct-uploads/complete', { token: 't' });
    expect(res.status).toBe(201);
    expect(f.credits).toEqual([]);
    expect(f.emitted).toHaveLength(1);
    expect(f.emitted[0]).toMatchObject({
      actionKey: 'files.upload',
      quantity: 42,
      unit: 'bytes',
      accountRef: 'acct-1',
      userId: 'hub-sub-1',
      resourceType: 'file',
      resourceId: 'file-9'
    });
  });
});

describe('direct-upload gates, a meter that reads the request length', () => {
  it('the completion is metered on the recorded size, never on its own small JSON body', async () => {
    // A tool may price the streamed upload by its Content-Length (the bytes
    // ride in that body); the completion's body is a token, so the length
    // the hook reads there is the size the handler recorded.
    const f = fixture(
      true,
      declareRouteEntitlements([
        {
          route: { method: 'post', path: '/files' },
          meter: { key: 'files.upload', unit: 'bytes', quantity: declaredContentLength }
        }
      ])
    );
    const res = await f.post('/files/direct-uploads/complete', { token: 't' });
    expect(res.status).toBe(201);
    expect(f.emitted).toHaveLength(1);
    expect(f.emitted[0]).toMatchObject({ actionKey: 'files.upload', quantity: 42 });
  });
});

describe('direct-upload gates, oss', () => {
  it('the start meets the oss entitlements check with the announced size (413 entitlement_denied over the cap)', async () => {
    const f = fixture(false);
    const over = await f.post('/files/direct-uploads', startBody(101));
    expect(over.status).toBe(413);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe('entitlement_denied');
    expect((await f.post('/files/direct-uploads', startBody(100))).status).toBe(201);
    expect(f.ossChecks).toEqual([
      { key: 'files.upload', quantity: 101 },
      { key: 'files.upload', quantity: 100 }
    ]);
    expect(f.emitted).toEqual([]);
  });

  it('the completion emits nothing on oss (unmetered by construction)', async () => {
    const f = fixture(false);
    expect((await f.post('/files/direct-uploads/complete', { token: 't' })).status).toBe(201);
    expect(f.emitted).toEqual([]);
  });
});
