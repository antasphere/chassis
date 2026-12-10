import { describe, expect, it, vi } from 'vitest';
import {
  buildHubScopes,
  DEFAULT_HUB_REQUEST_TIMEOUT_MS,
  HubRequests,
  MAX_HUB_REQUEST_TIMEOUT_MS,
  type HubRequest
} from '../../src/identity/hub-request.js';
import { HUB_SSO_CONNECT_SCOPE, HUB_SSO_SCOPES } from '../../src/identity/hub-sso.js';
import type { GrantAccess } from '../../src/identity/hub-grant.js';
import type { Logger } from '../../src/logger.js';

/**
 * The hub call on its own (PRDCT-6096), the hub played by an injected fetch
 * and the grant by a stub: what is sent (the URL under `/api/v1`, the
 * person's bearer, the JSON body, the organization header, no redirect
 * followed), that every status the hub answers comes back AS AN ANSWER and
 * is sent exactly once, that only a 401 earns the one forced refresh and the
 * one retry, that every other outcome is a refusal returned as a value, that
 * a request which left and got no answer says it may have landed and is never
 * sent again, that a wrong call is thrown before any token is read, and that
 * no token, body or query string reaches a log line.
 */

const USER = 'user-1';
const ISSUER = 'https://hub.test/';

function stubGrant(over: Partial<Record<'accessToken' | 'refresh', GrantAccess>> = {}) {
  return {
    accessToken: vi.fn(
      async (_userId: string): Promise<GrantAccess> => over.accessToken ?? { kind: 'ok', accessToken: 'at-1' }
    ),
    refresh: vi.fn(
      async (_userId: string): Promise<GrantAccess> => over.refresh ?? { kind: 'ok', accessToken: 'at-2' }
    ),
    invalidateAccess: vi.fn((_userId: string) => {})
  };
}

function recordingLogger() {
  const calls: Array<{ level: 'info' | 'warn' | 'error' | 'debug'; args: unknown[] }> = [];
  const at =
    (level: 'info' | 'warn' | 'error' | 'debug') =>
    (...args: unknown[]) => {
      calls.push({ level, args });
    };
  const logger = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') };
  return { calls, logger: logger as unknown as Logger };
}

type Reply = (() => Response) | 'network' | 'hang';

/** A fetch that answers each call with the next reply of the script, and records each call. */
function scriptedFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init: init ?? {} });
    const reply = replies[calls.length - 1];
    if (reply === undefined) throw new Error('scriptedFetch: no reply left for this call');
    if (reply === 'network') throw new TypeError('fetch failed');
    if (reply === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return reply();
  });
  return { calls, fetchImpl };
}

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const empty = (status: number) => () => new Response(null, { status });

function harness(replies: Reply[], over: Parameters<typeof stubGrant>[0] = {}) {
  const grant = stubGrant(over);
  const { calls, fetchImpl } = scriptedFetch(...replies);
  const log = recordingLogger();
  const hub = new HubRequests({
    scopes: ['probes:manage'],
    hub: { grant, issuerUrl: ISSUER },
    logger: log.logger,
    timeoutMs: 1_000,
    fetchImpl: fetchImpl as unknown as typeof fetch
  });
  return { hub, grant, calls, fetchImpl, log };
}

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

describe('buildHubScopes', () => {
  it('undefined declares nothing', () => {
    const scopes = buildHubScopes(undefined);
    expect(scopes).toEqual([]);
    expect(Object.isFrozen(scopes)).toBe(true);
  });

  it('a valid list comes back in order, frozen', () => {
    const scopes = buildHubScopes(['probes:manage', 'probes:read', 'z']);
    expect(scopes).toEqual(['probes:manage', 'probes:read', 'z']);
    expect(Object.isFrozen(scopes)).toBe(true);
  });

  it('a declaration that is not a list stops the boot, naming the slot', () => {
    expect(() => buildHubScopes('probes:manage')).toThrow(/`hubScopes`/);
    expect(() => buildHubScopes({ 0: 'probes:manage' })).toThrow(/`hubScopes`/);
    expect(() => buildHubScopes(null)).toThrow(/`hubScopes`/);
  });

  it('a scope that is not a scope token stops the boot, naming its index', () => {
    expect(() => buildHubScopes(['probes:manage', 42])).toThrow(/`hubScopes\[1\]`/);
    expect(() => buildHubScopes([''])).toThrow(/`hubScopes\[0\]`/);
    expect(() => buildHubScopes(['ok', 'two words'])).toThrow(/`hubScopes\[1\]`/);
    expect(() => buildHubScopes(['a', 'b', 'say"what'])).toThrow(/`hubScopes\[2\]`/);
    expect(() => buildHubScopes(['back\\slash'])).toThrow(/`hubScopes\[0\]`/);
  });

  it('a scope every sign-in asks already stops the boot, naming its index and the scope', () => {
    for (const scope of [...HUB_SSO_SCOPES, HUB_SSO_CONNECT_SCOPE]) {
      expect(() => buildHubScopes(['probes:manage', scope])).toThrow(/`hubScopes\[1\]`/);
      expect(() => buildHubScopes(['probes:manage', scope])).toThrow(scope);
    }
    expect(buildHubScopes(['probes:manage'])).toEqual(['probes:manage']);
  });

  it('a scope declared twice stops the boot, naming it', () => {
    expect(() => buildHubScopes(['probes:manage', 'probes:read', 'probes:manage'])).toThrow(
      /`hubScopes` declares "probes:manage" twice/
    );
  });
});

describe('HubRequests.request: what is sent', () => {
  it('a GET: the hub’s /api/v1 under the issuer, the query kept, the person’s bearer, no body, no redirect followed', async () => {
    const { hub, grant, calls, fetchImpl } = harness([json(200, { probes: [1, 2] })]);
    const outcome = await hub.request(USER, { method: 'GET', path: '/probes?limit=5&cursor=abc' });
    expect(outcome).toEqual({ kind: 'answer', status: 200, body: { probes: [1, 2] } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
    expect(grant.accessToken).toHaveBeenCalledWith(USER);
    const [{ url, init }] = calls as [{ url: string; init: RequestInit }];
    expect(url).toBe('https://hub.test/api/v1/probes?limit=5&cursor=abc');
    expect(init.method).toBe('GET');
    // Exactly these two: no content-type on a GET, no x-workspace-id without hubOrgId.
    expect(headersOf(init)).toEqual({ authorization: 'Bearer at-1', accept: 'application/json' });
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a query string is sent as written, never read as path segments', async () => {
    const { hub, grant, calls, fetchImpl } = harness([json(200, { probes: [] })]);
    const outcome = await hub.request(USER, { method: 'GET', path: '/probes?a=/../x&b=./y' });
    expect(outcome).toEqual({ kind: 'answer', status: 200, body: { probes: [] } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
    expect(calls[0]!.url).toBe('https://hub.test/api/v1/probes?a=/../x&b=./y');
  });

  it('a POST sends its body as JSON, and hubOrgId as X-Workspace-Id, exactly', async () => {
    const { hub, grant, calls, fetchImpl } = harness([json(201, { probe: { id: 'p1' } })]);
    const outcome = await hub.request(USER, {
      method: 'POST',
      path: '/probes',
      body: { name: 'one', tags: ['a'] },
      hubOrgId: 'org_7d0c-9a52'
    });
    expect(outcome).toEqual({ kind: 'answer', status: 201, body: { probe: { id: 'p1' } } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
    const [{ url, init }] = calls as [{ url: string; init: RequestInit }];
    expect(url).toBe('https://hub.test/api/v1/probes');
    expect(init.method).toBe('POST');
    expect(headersOf(init)).toEqual({
      authorization: 'Bearer at-1',
      accept: 'application/json',
      'content-type': 'application/json',
      'x-workspace-id': 'org_7d0c-9a52'
    });
    expect(JSON.parse(init.body as string)).toEqual({ name: 'one', tags: ['a'] });
  });
});

describe('HubRequests.request: every status is an answer, sent once', () => {
  const cases: Array<[number, Reply, unknown]> = [
    [201, json(201, { created: true }), { created: true }],
    [204, empty(204), null],
    [302, empty(302), null],
    [400, json(400, { error: { code: 'validation_error' } }), { error: { code: 'validation_error' } }],
    [403, json(403, { error: { code: 'insufficient_scope' } }), { error: { code: 'insufficient_scope' } }],
    [404, json(404, { error: { code: 'not_found' } }), { error: { code: 'not_found' } }],
    [409, json(409, { error: { code: 'conflict' } }), { error: { code: 'conflict' } }],
    [422, json(422, { error: { code: 'unprocessable' } }), { error: { code: 'unprocessable' } }],
    [500, json(500, { error: { code: 'internal' } }), { error: { code: 'internal' } }],
    [
      502,
      () =>
        new Response('<html><body>Bad Gateway</body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' }
        }),
      null
    ],
    [503, json(503, { error: { code: 'unavailable' } }), { error: { code: 'unavailable' } }]
  ];

  it.each(cases)('%i comes back as an answer, one send, no refresh', async (status, reply, body) => {
    const { hub, grant, fetchImpl } = harness([reply]);
    const outcome = await hub.request(USER, { method: 'POST', path: '/probes', body: { name: 'x' } });
    expect(outcome).toEqual({ kind: 'answer', status, body });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
    expect(grant.invalidateAccess).toHaveBeenCalledTimes(0);
  });
});

describe('HubRequests.request: the one forced refresh', () => {
  it('a 401 earns one refresh and one retry with the new token', async () => {
    const { hub, grant, calls, fetchImpl } = harness([
      json(401, { error: { code: 'invalid_token' } }),
      json(200, { ok: true })
    ]);
    const outcome = await hub.request(USER, { method: 'GET', path: '/probes' });
    expect(outcome).toEqual({ kind: 'answer', status: 200, body: { ok: true } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(grant.refresh).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledWith(USER);
    expect(grant.invalidateAccess).toHaveBeenCalledTimes(1);
    expect(grant.invalidateAccess).toHaveBeenCalledWith(USER);
    expect(headersOf(calls[0]!.init).authorization).toBe('Bearer at-1');
    expect(headersOf(calls[1]!.init).authorization).toBe('Bearer at-2');
  });

  it('a 401 after the refresh is the answer: never a third send, and it is logged as an error', async () => {
    const { hub, grant, fetchImpl, log } = harness([
      json(401, { error: { code: 'invalid_token' } }),
      json(401, { error: { code: 'invalid_token', message: 'again' } })
    ]);
    const outcome = await hub.request(USER, { method: 'GET', path: '/probes' });
    expect(outcome).toEqual({
      kind: 'answer',
      status: 401,
      body: { error: { code: 'invalid_token', message: 'again' } }
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(grant.refresh).toHaveBeenCalledTimes(1);
    expect(log.calls.filter((c) => c.level === 'error')).toHaveLength(1);
  });
});

describe('HubRequests.request: refusals, as values', () => {
  it.each([
    ['no_link', { kind: 'no_grant' }],
    ['grant_dead', { kind: 'dead' }],
    ['inconclusive', { kind: 'transient', mayHaveLanded: false }]
  ] as const)('the grant answering %s before any send: %j, nothing sent', async (kind, expected) => {
    const { hub, grant, fetchImpl } = harness([], { accessToken: { kind } });
    const outcome = await hub.request(USER, { method: 'POST', path: '/probes', body: { name: 'x' } });
    expect(outcome).toEqual(expected);
    expect(fetchImpl).toHaveBeenCalledTimes(0);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
  });

  it.each([
    ['grant_dead', { kind: 'dead' }],
    ['inconclusive', { kind: 'transient', mayHaveLanded: false }],
    ['no_link', { kind: 'no_grant' }]
  ] as const)('the refresh after a 401 answering %s: %j, one send', async (kind, expected) => {
    const { hub, grant, fetchImpl } = harness([json(401, { error: { code: 'invalid_token' } })], {
      refresh: { kind }
    });
    const outcome = await hub.request(USER, { method: 'POST', path: '/probes', body: { name: 'x' } });
    expect(outcome).toEqual(expected);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(1);
  });

  it('a network failure: transient, it may have landed, never sent again', async () => {
    const { hub, grant, fetchImpl } = harness(['network']);
    const outcome = await hub.request(USER, { method: 'POST', path: '/probes', body: { name: 'x' } });
    expect(outcome).toEqual({ kind: 'transient', mayHaveLanded: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
  });

  it('the timeout: the request resolves (never hangs) as transient, it may have landed', async () => {
    const { hub, grant, fetchImpl } = harness(['hang']);
    const started = Date.now();
    const outcome = await hub.request(USER, {
      method: 'POST',
      path: '/probes',
      body: { name: 'x' },
      timeoutMs: 20
    });
    expect(outcome).toEqual({ kind: 'transient', mayHaveLanded: true });
    expect(Date.now() - started).toBeLessThan(900);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
  });

  it('an answer cut mid-body: transient, it may have landed', async () => {
    const cut = () => {
      let pulled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!pulled) {
            pulled = true;
            controller.enqueue(new TextEncoder().encode('{"probe":{"id":'));
            return;
          }
          controller.error(new Error('cut'));
        }
      });
      return new Response(stream, { status: 201, headers: { 'content-type': 'application/json' } });
    };
    const { hub, grant, fetchImpl } = harness([cut]);
    const outcome = await hub.request(USER, { method: 'POST', path: '/probes', body: { name: 'x' } });
    expect(outcome).toEqual({ kind: 'transient', mayHaveLanded: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(grant.refresh).toHaveBeenCalledTimes(0);
  });

  it('a lost answer to the retry: transient, it may have landed, two sends and no third', async () => {
    const { hub, grant, fetchImpl } = harness([json(401, { error: { code: 'invalid_token' } }), 'network']);
    const outcome = await hub.request(USER, { method: 'POST', path: '/probes', body: { name: 'x' } });
    expect(outcome).toEqual({ kind: 'transient', mayHaveLanded: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(grant.refresh).toHaveBeenCalledTimes(1);
  });

  it('an instance not on a hub answers not_on_hub and asks nobody', async () => {
    const fetchImpl = vi.fn();
    const hub = new HubRequests({
      scopes: [],
      hub: null,
      logger: recordingLogger().logger,
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    expect(await hub.request(USER, { method: 'GET', path: '/probes' })).toEqual({ kind: 'not_on_hub' });
    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });
});

describe('HubRequests.request: a wrong call is thrown, before any token is read', () => {
  const wrong: Array<[string, string, HubRequest]> = [
    ['an empty user id', '', { method: 'GET', path: '/probes' }],
    ['a method outside the five', USER, { method: 'HEAD' as never, path: '/probes' }],
    ['a lowercase method', USER, { method: 'get' as never, path: '/probes' }],
    ['a path not starting with /', USER, { method: 'GET', path: 'probes' }],
    ['a protocol-relative path', USER, { method: 'GET', path: '//host/x' }],
    ['an absolute URL', USER, { method: 'GET', path: 'https://elsewhere/x' }],
    ['a .. segment', USER, { method: 'GET', path: '/probes/../orgs' }],
    ['an encoded .. segment', USER, { method: 'GET', path: '/probes/%2e%2e/orgs' }],
    ['a backslash', USER, { method: 'GET', path: '/probes\\x' }],
    ['a backslash in the query string', USER, { method: 'GET', path: '/probes?x=a\\b' }],
    ['a . segment', USER, { method: 'GET', path: '/probes/./orgs' }],
    ['an encoded slash', USER, { method: 'GET', path: '/probes%2Forgs' }],
    ['an undecodable segment', USER, { method: 'GET', path: '/probes/%zz' }],
    ['a #', USER, { method: 'GET', path: '/probes#x' }],
    ['a space', USER, { method: 'GET', path: '/probes x' }],
    ['a newline', USER, { method: 'GET', path: '/probes\nx' }],
    ['a body on a GET', USER, { method: 'GET', path: '/probes', body: { name: 'x' } }],
    ['a hubOrgId with a newline', USER, { method: 'GET', path: '/probes', hubOrgId: 'org\nx' }],
    ['a hubOrgId with a space', USER, { method: 'GET', path: '/probes', hubOrgId: 'org x' }],
    ['an empty hubOrgId', USER, { method: 'GET', path: '/probes', hubOrgId: '' }],
    ['a timeout of 0', USER, { method: 'GET', path: '/probes', timeoutMs: 0 }],
    ['a negative timeout', USER, { method: 'GET', path: '/probes', timeoutMs: -1 }],
    ['a NaN timeout', USER, { method: 'GET', path: '/probes', timeoutMs: Number.NaN }],
    ['a body that is no JSON value', USER, { method: 'POST', path: '/probes', body: () => {} }]
  ];

  it.each(wrong)('%s', async (_name, userId, request) => {
    const { hub, grant, fetchImpl } = harness([json(200, {})]);
    await expect(hub.request(userId, request)).rejects.toThrow(TypeError);
    expect(grant.accessToken).toHaveBeenCalledTimes(0);
    expect(fetchImpl).toHaveBeenCalledTimes(0);
    // The same on an instance that is not on a hub: never answered as not_on_hub.
    const local = new HubRequests({ scopes: [], hub: null, logger: recordingLogger().logger });
    await expect(local.request(userId, request)).rejects.toThrow(TypeError);
  });

  it('a timeout above the ceiling is accepted (capped), not thrown', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { hub, grant, fetchImpl } = harness([json(200, { ok: true })]);
      const outcome = await hub.request(USER, {
        method: 'GET',
        path: '/probes',
        timeoutMs: MAX_HUB_REQUEST_TIMEOUT_MS * 10
      });
      expect(outcome).toEqual({ kind: 'answer', status: 200, body: { ok: true } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(grant.refresh).toHaveBeenCalledTimes(0);
      expect(spy).toHaveBeenCalledWith(MAX_HUB_REQUEST_TIMEOUT_MS);
      expect(spy).not.toHaveBeenCalledWith(MAX_HUB_REQUEST_TIMEOUT_MS * 10);
    } finally {
      spy.mockRestore();
    }
  });

  it('a request’s own timeout is the budget of its send', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { hub } = harness([json(200, { ok: true })]);
      await hub.request(USER, { method: 'GET', path: '/probes', timeoutMs: 1234 });
      expect(spy).toHaveBeenCalledWith(1234);
    } finally {
      spy.mockRestore();
    }
  });

  it('without one, the send rides the instance’s default, and DEFAULT_HUB_REQUEST_TIMEOUT_MS when boot names none', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { hub } = harness([json(200, { ok: true })]);
      await hub.request(USER, { method: 'GET', path: '/probes' });
      expect(spy).toHaveBeenCalledWith(1000);
      spy.mockClear();
      const { fetchImpl } = scriptedFetch(json(200, { ok: true }));
      const bare = new HubRequests({
        scopes: [],
        hub: { grant: stubGrant(), issuerUrl: ISSUER },
        logger: recordingLogger().logger,
        fetchImpl: fetchImpl as unknown as typeof fetch
      });
      await bare.request(USER, { method: 'GET', path: '/probes' });
      expect(spy).toHaveBeenCalledWith(DEFAULT_HUB_REQUEST_TIMEOUT_MS);
    } finally {
      spy.mockRestore();
    }
  });

  it('timeoutMs is one send’s budget, not the whole call’s', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { hub, grant, calls, fetchImpl } = harness([
        json(401, { error: { code: 'invalid_token' } }),
        json(200, { ok: true })
      ]);
      let budgetsOpenedBeforeTheRefresh = -1;
      grant.refresh.mockImplementation(async () => {
        budgetsOpenedBeforeTheRefresh = spy.mock.calls.length;
        return { kind: 'ok', accessToken: 'at-2' };
      });
      const outcome = await hub.request(USER, { method: 'GET', path: '/probes', timeoutMs: 50 });
      expect(outcome).toEqual({ kind: 'answer', status: 200, body: { ok: true } });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(grant.refresh).toHaveBeenCalledTimes(1);
      // One budget per send: the first opened before the refresh, the second
      // after it, each of the full 50 ms, on a signal of its own.
      expect(budgetsOpenedBeforeTheRefresh).toBe(1);
      expect(spy.mock.calls).toEqual([[50], [50]]);
      expect(calls[1]!.init.signal === calls[0]!.init.signal).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('HubRequests: nothing secret in the logs', () => {
  const BODY_MARKER = 'body-marker-5f1e9c';
  const QUERY_MARKER = 'query-marker-82ad07';
  const serialized = (log: ReturnType<typeof recordingLogger>) =>
    log.calls.map((c) => JSON.stringify(c.args, (_k, v: unknown) => (v instanceof Error ? String(v) : v)));

  it('an answer, a refusal and a lost answer log no token, no body and no query string', async () => {
    const request: HubRequest = {
      method: 'POST',
      path: `/probes?q=${QUERY_MARKER}`,
      body: { name: BODY_MARKER }
    };
    const answered = harness([json(401, {}), json(201, { echoed: BODY_MARKER })]);
    expect((await answered.hub.request(USER, request)).kind).toBe('answer');
    const refused = harness([json(401, {})], { refresh: { kind: 'grant_dead' } });
    expect(await refused.hub.request(USER, request)).toEqual({ kind: 'dead' });
    const lost = harness(['network']);
    expect(await lost.hub.request(USER, request)).toEqual({ kind: 'transient', mayHaveLanded: true });

    const lines = [answered, refused, lost].flatMap((h) => serialized(h.log));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain('at-1');
      expect(line).not.toContain('at-2');
      expect(line).not.toContain(BODY_MARKER);
      expect(line).not.toContain(QUERY_MARKER);
    }
    // The answer's line names the path, without its query string.
    const info = answered.log.calls.find((c) => c.level === 'info');
    expect(info?.args[0]).toMatchObject({ method: 'POST', path: '/probes', outcome: 'answer', status: 201 });
  });
});

describe('HubRequests.scopes', () => {
  it('is what was given, frozen, and a copy', () => {
    const given = ['probes:manage', 'probes:read'];
    const hub = new HubRequests({ scopes: given, hub: null, logger: recordingLogger().logger });
    expect(hub.scopes).toEqual(['probes:manage', 'probes:read']);
    expect(Object.isFrozen(hub.scopes)).toBe(true);
    given.push('later');
    expect(hub.scopes).toEqual(['probes:manage', 'probes:read']);
  });
});
