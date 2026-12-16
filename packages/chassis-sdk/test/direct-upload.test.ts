import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ChassisClient, PlatformApiError } from '../src/index.js';

/**
 * `uploadFileDirect` (PRDCT-6525): the SHA-256 computed here, the start, the
 * PUT to the bucket with EXACTLY the headers the start answered (never the
 * client's credential or workspace: the bucket is not the instance), the
 * completion; and it answers what the completion answers.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
  body: unknown;
}

const BUCKET_URL = 'https://bucket.example/uploads/ws/1?X-Amz-Signature=abc';
const SIGNED = { 'content-length': '5', 'content-type': 'text/plain', 'x-amz-checksum-sha256': 'c2lnbmVk' };
const UPLOADED = {
  file: {
    id: 'f1',
    sha256: 'x',
    sizeBytes: 5,
    contentType: 'text/plain',
    originalName: 'a.txt',
    createdBy: 'u1',
    createdAt: '2026-12-16T00:00:00.000Z'
  },
  deduplicated: false
};

function client(putStatus = 200) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      credentials: init?.credentials,
      body: init?.body
    });
    const json = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/api/v1/files/direct-uploads')) {
      return json(
        {
          url: BUCKET_URL,
          method: 'PUT',
          headers: SIGNED,
          expiresAt: '2026-12-16T00:15:00.000Z',
          token: 'tok'
        },
        201
      );
    }
    if (url === BUCKET_URL) return new Response(null, { status: putStatus });
    if (url.endsWith('/api/v1/files/direct-uploads/complete')) return json(UPLOADED, 201);
    return json({ error: { code: 'not_found', message: 'no' } }, 404);
  }) as typeof globalThis.fetch;
  return {
    client: new ChassisClient<'things:read'>({
      fetch,
      baseUrl: 'http://instance',
      apiKey: 'th_key_secret',
      workspaceId: 'ws-1'
    }),
    calls
  };
}

describe('uploadFileDirect', () => {
  const BYTES = new TextEncoder().encode('hello');
  const SHA = createHash('sha256').update(BYTES).digest('hex');

  it('starts with the computed SHA-256, PUTs the bytes with only the signed headers, completes with the token', async () => {
    const { client: c, calls } = client();
    const result = await c.uploadFileDirect('a.txt', BYTES, 'text/plain');
    expect(result).toEqual(UPLOADED);
    expect(calls.map((x) => [x.method, x.url])).toEqual([
      ['POST', 'http://instance/api/v1/files/direct-uploads'],
      ['PUT', BUCKET_URL],
      ['POST', 'http://instance/api/v1/files/direct-uploads/complete']
    ]);
    expect(JSON.parse(calls[0]!.body as string)).toEqual({
      originalName: 'a.txt',
      contentType: 'text/plain',
      sizeBytes: 5,
      sha256: SHA
    });
    expect(calls[1]!.headers).toEqual(SIGNED);
    expect(calls[1]!.credentials).toBe('omit');
    expect(Buffer.from(calls[1]!.body as Uint8Array).toString()).toBe('hello');
    expect(JSON.parse(calls[2]!.body as string)).toEqual({ token: 'tok' });
    // The instance calls carry the credential and the workspace; the bucket's never does.
    expect(calls[0]!.headers['authorization']).toBe('Bearer th_key_secret');
    expect(calls[0]!.headers['x-workspace-id']).toBe('ws-1');
  });

  it('takes a Blob too', async () => {
    const { client: c, calls } = client();
    await c.uploadFileDirect('a.txt', new Blob([BYTES]), 'text/plain');
    expect(JSON.parse(calls[0]!.body as string).sha256).toBe(SHA);
    expect(Buffer.from(calls[1]!.body as Uint8Array).toString()).toBe('hello');
  });

  it('throws when the bucket refuses the PUT, and never completes', async () => {
    const { client: c, calls } = client(403);
    const failure = await c.uploadFileDirect('a.txt', BYTES, 'text/plain').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PlatformApiError);
    expect((failure as PlatformApiError).status).toBe(403);
    expect((failure as PlatformApiError).code).toBe('direct_upload_put_failed');
    expect(calls).toHaveLength(2);
  });
});
