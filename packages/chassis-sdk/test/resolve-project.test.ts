import { describe, expect, it } from 'vitest';
import { ChassisClient } from '../src/index.js';

/**
 * `resolveProject(ref)` asks the server for exactly the reference it was
 * given, a slug or an id: the server tells them apart, the client changes
 * nothing. A tool's own command line rests on it.
 */
function recordingClient() {
  const asked: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push(`${(init?.method ?? 'GET').toUpperCase()} ${new URL(input.toString()).pathname}`);
    return new Response(JSON.stringify({ id: 'p', slug: 'wat' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof globalThis.fetch;
  return { client: new ChassisClient<'things:read'>({ baseUrl: 'http://x', fetch }), asked };
}

describe('resolveProject', () => {
  it('reads the project by the reference as given, a slug or an id', async () => {
    const { client, asked } = recordingClient();
    const id = '0b0f6a8e-5a52-4f0e-9c58-0d6a4f2d1c11';
    expect(await client.resolveProject('wat')).toMatchObject({ slug: 'wat' });
    await client.resolveProject(id);
    await client.resolveProject('q3-launch-2026');
    expect(asked).toEqual([
      'GET /api/v1/projects/wat',
      `GET /api/v1/projects/${id}`,
      'GET /api/v1/projects/q3-launch-2026'
    ]);
  });
});
