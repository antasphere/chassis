import { describe, expect, it } from 'vitest';
import { resolveProject, type CliIo } from '@antasphere/chassis-cli';
import { cli, run } from '@chassis-cli-test/host';

// The literals that spell the tool come from the host (its identity).
const { bin } = cli.identity;

/**
 * The project commands: the method + path each one hits (recording fake
 * fetch), `--json` byte-exactness, the human rendering, the `@`-vs-user-id
 * detection of `members add`, and one refusal per server error code — each
 * one reading as a sentence rather than as the wire message.
 */

interface Canned {
  status?: number;
  body?: unknown;
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function harness(responses: Canned[] = [{ status: 200, body: {} }]) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...responses];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    calls.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname + url.search,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    });
    const r = queue.shift() ?? { status: 200, body: {} };
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof globalThis.fetch;
  const io: CliIo = {
    env: {},
    out: { write: (s) => out.push(s) },
    err: { write: (s) => err.push(s) },
    fetch
  };
  return { io, calls, out: () => out.join(''), err: () => err.join('') };
}

/** Every invocation carries the same instance + key; only the verb differs. */
const WIRED = ['--url', 'http://x', '--api-key', 'k'];

const PROJECT = {
  id: 'p-1',
  name: 'Atlas',
  description: 'The launch work',
  metadata: { tier: 'gold' },
  archivedAt: null,
  createdBy: 'u1',
  createdAt: '2026-01-02T03:04:05.000Z',
  updatedAt: '2026-01-02T03:04:05.000Z',
  myRole: 'manager',
  memberCount: 3
};
const ARCHIVED = { ...PROJECT, id: 'p-2', name: 'Borealis', archivedAt: '2026-02-01T00:00:00.000Z' };
const MEMBER = {
  userId: 'u2',
  email: 'ada@x.co',
  name: 'Ada',
  role: 'editor',
  addedBy: 'u1',
  createdAt: '2026-01-02T03:04:05.000Z'
};

/**
 * A name the terminal must never see raw: a C1 CSI introducer and a DEL, the
 * two kinds of byte `JSON.stringify` leaves as they are (it escapes C0 only,
 * so an ESC in a fixture proves nothing about the sink). Every `--json` pin
 * carries it: `--json` is byte-exact (PRDCT-1353), and a sink routed through
 * the sanitizer by mistake goes red here instead of staying invisible.
 */
const RAW_NAME = 'Atlas\u009b2K\u007fHIDDEN';
const RAW_PROJECT = { ...PROJECT, name: RAW_NAME };
const RAW_MEMBER = { ...MEMBER, name: RAW_NAME };

/** An error body in the server's shape. */
const refusal = (status: number, code: string, message = 'terse wire message'): Canned => ({
  status,
  body: { error: { code, message } }
});

describe(`${bin} projects`, () => {
  // ── list ───────────────────────────────────────────────────────────────────

  it('list → GET /api/v1/projects', async () => {
    const h = harness([{ body: { projects: [PROJECT], nextCursor: null } }]);
    const code = await run(['projects', 'list', ...WIRED], h.io);
    expect(code).toBe(0);
    expect(h.calls).toEqual([{ method: 'GET', path: '/api/v1/projects', body: undefined }]);
    expect(h.out()).toContain('Atlas');
    expect(h.out()).toContain('p-1');
    expect(h.out()).toContain('3 members');
  });

  it('list says so when there is nothing', async () => {
    const h = harness([{ body: { projects: [], nextCursor: null } }]);
    expect(await run(['projects', 'list', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe('No projects.\n');
  });

  it('list threads --cursor, --limit and --archived onto the query string', async () => {
    const h = harness([{ body: { projects: [], nextCursor: null } }]);
    const code = await run(
      ['projects', 'list', '--cursor', 'abc', '--limit', '2', '--archived', 'all', ...WIRED],
      h.io
    );
    expect(code).toBe(0);
    expect(h.calls[0]!.path).toBe('/api/v1/projects?cursor=abc&limit=2&archived=all');
  });

  it('list --archived true asks for the archived ones only', async () => {
    const h = harness([{ body: { projects: [ARCHIVED], nextCursor: null } }]);
    expect(await run(['projects', 'list', '--archived', 'true', ...WIRED], h.io)).toBe(0);
    expect(h.calls[0]!.path).toBe('/api/v1/projects?archived=true');
    expect(h.out()).toContain('[archived]');
  });

  it('list refuses an --archived value that is not false|true|all, before any request', async () => {
    const h = harness();
    expect(await run(['projects', 'list', '--archived', 'yes', ...WIRED], h.io)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err()).toContain('one of false, true, all');
  });

  it('list --all follows nextCursor and prints every page', async () => {
    const h = harness([
      { body: { projects: [PROJECT], nextCursor: 'p-1' } },
      { body: { projects: [{ ...PROJECT, id: 'p-9', name: 'Zephyr' }], nextCursor: null } }
    ]);
    expect(await run(['projects', 'list', '--all', ...WIRED], h.io)).toBe(0);
    expect(h.calls.map((c) => c.path)).toEqual(['/api/v1/projects', '/api/v1/projects?cursor=p-1']);
    expect(h.out()).toContain('Atlas');
    expect(h.out()).toContain('Zephyr');
  });

  it('list --json prints the wire shape { projects, nextCursor } byte-exactly', async () => {
    const h = harness([{ body: { projects: [RAW_PROJECT], nextCursor: 'p-1' } }]);
    expect(await run(['projects', 'list', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify({ projects: [RAW_PROJECT], nextCursor: 'p-1' }, null, 2)}\n`);
  });

  // ── get ────────────────────────────────────────────────────────────────────

  it('get → GET /api/v1/projects/:id', async () => {
    const h = harness([{ body: PROJECT }]);
    expect(await run(['projects', 'get', 'p-1', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'GET', path: '/api/v1/projects/p-1', body: undefined }]);
    expect(h.out()).toContain('your role:   manager');
    expect(h.out()).toContain('The launch work');
  });

  it('get --json prints the project payload byte-exactly', async () => {
    const h = harness([{ body: RAW_PROJECT }]);
    expect(await run(['projects', 'get', 'p-1', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(RAW_PROJECT, null, 2)}\n`);
  });

  it('get escapes an id into the path', async () => {
    const h = harness([{ body: PROJECT }]);
    expect(await run(['projects', 'get', 'a/b c', ...WIRED], h.io)).toBe(0);
    expect(h.calls[0]!.path).toBe('/api/v1/projects/a%2Fb%20c');
  });

  // ── create ─────────────────────────────────────────────────────────────────

  it('create --json prints the project payload byte-exactly', async () => {
    const h = harness([{ status: 201, body: RAW_PROJECT }]);
    expect(await run(['projects', 'create', 'Atlas', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(RAW_PROJECT, null, 2)}\n`);
  });

  it('create → POST /api/v1/projects with the name', async () => {
    const h = harness([{ status: 201, body: PROJECT }]);
    expect(await run(['projects', 'create', 'Atlas', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/v1/projects', body: { name: 'Atlas' } }]);
    expect(h.out()).toContain('Created project "Atlas".');
  });

  it('create carries --description and --metadata', async () => {
    const h = harness([{ status: 201, body: PROJECT }]);
    const code = await run(
      [
        'projects',
        'create',
        'Atlas',
        '--description',
        'The launch work',
        '--metadata',
        '{"tier":"gold"}',
        ...WIRED
      ],
      h.io
    );
    expect(code).toBe(0);
    expect(h.calls[0]!.body).toEqual({
      name: 'Atlas',
      description: 'The launch work',
      metadata: { tier: 'gold' }
    });
  });

  it('create refuses --metadata that is not a JSON object, before any request', async () => {
    const h = harness();
    expect(await run(['projects', 'create', 'Atlas', '--metadata', '[1,2]', ...WIRED], h.io)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err()).toContain('takes a JSON object');

    const h2 = harness();
    expect(await run(['projects', 'create', 'Atlas', '--metadata', 'nope{', ...WIRED], h2.io)).toBe(1);
    expect(h2.calls).toEqual([]);
    expect(h2.err()).toContain('did not parse as JSON');
  });

  // ── update ─────────────────────────────────────────────────────────────────

  it('update → PATCH /api/v1/projects/:id with only the fields passed', async () => {
    const h = harness([{ body: PROJECT }]);
    expect(await run(['projects', 'update', 'p-1', '--name', 'Atlas II', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'PATCH', path: '/api/v1/projects/p-1', body: { name: 'Atlas II' } }]);
    expect(h.out()).toContain('Updated project');
  });

  it('update --clear-description sends description: null', async () => {
    const h = harness([{ body: { ...PROJECT, description: null } }]);
    expect(await run(['projects', 'update', 'p-1', '--clear-description', ...WIRED], h.io)).toBe(0);
    expect(h.calls[0]!.body).toEqual({ description: null });
  });

  it('update refuses --description together with --clear-description', async () => {
    const h = harness();
    const code = await run(
      ['projects', 'update', 'p-1', '--description', 'x', '--clear-description', ...WIRED],
      h.io
    );
    expect(code).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err()).toContain('not both');
  });

  it('update with nothing to change never reaches the wire', async () => {
    const h = harness();
    expect(await run(['projects', 'update', 'p-1', ...WIRED], h.io)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err()).toContain('Nothing to change');
  });

  it('update --json prints the project payload byte-exactly', async () => {
    const h = harness([{ body: RAW_PROJECT }]);
    expect(await run(['projects', 'update', 'p-1', '--name', 'Atlas', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(RAW_PROJECT, null, 2)}\n`);
  });

  // ── archive / unarchive ────────────────────────────────────────────────────

  it('archive → POST /api/v1/projects/:id/archive', async () => {
    const h = harness([{ body: ARCHIVED }]);
    expect(await run(['projects', 'archive', 'p-2', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/v1/projects/p-2/archive', body: undefined }]);
    expect(h.out()).toContain('Archived "Borealis"');
  });

  it('unarchive --json prints the project payload byte-exactly', async () => {
    const h = harness([{ body: RAW_PROJECT }]);
    expect(await run(['projects', 'unarchive', 'p-1', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(RAW_PROJECT, null, 2)}\n`);
  });

  it('unarchive → POST /api/v1/projects/:id/unarchive', async () => {
    const h = harness([{ body: PROJECT }]);
    expect(await run(['projects', 'unarchive', 'p-1', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/v1/projects/p-1/unarchive', body: undefined }]);
    expect(h.out()).toContain('writable again');
  });

  it('archive --json prints the project payload byte-exactly', async () => {
    const archived = { ...ARCHIVED, name: RAW_NAME };
    const h = harness([{ body: archived }]);
    expect(await run(['projects', 'archive', 'p-2', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(archived, null, 2)}\n`);
  });

  // ── members ────────────────────────────────────────────────────────────────

  it('members list → GET /api/v1/projects/:id/members', async () => {
    const h = harness([{ body: { members: [MEMBER], nextCursor: null } }]);
    expect(await run(['projects', 'members', 'list', 'p-1', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'GET', path: '/api/v1/projects/p-1/members', body: undefined }]);
    expect(h.out()).toContain('ada@x.co');
    expect(h.out()).toContain('editor');
  });

  it('members list says so when there is nobody', async () => {
    const h = harness([{ body: { members: [], nextCursor: null } }]);
    expect(await run(['projects', 'members', 'list', 'p-1', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe('No members.\n');
  });

  it('members list threads --cursor / --limit and follows --all', async () => {
    const h = harness([
      { body: { members: [MEMBER], nextCursor: 'u2' } },
      { body: { members: [{ ...MEMBER, userId: 'u3', email: 'bo@x.co' }], nextCursor: null } }
    ]);
    expect(await run(['projects', 'members', 'list', 'p-1', '--limit', '1', '--all', ...WIRED], h.io)).toBe(
      0
    );
    expect(h.calls.map((c) => c.path)).toEqual([
      '/api/v1/projects/p-1/members?limit=1',
      '/api/v1/projects/p-1/members?cursor=u2&limit=1'
    ]);
    expect(h.out()).toContain('bo@x.co');
  });

  it('members list --json prints { members, nextCursor } byte-exactly', async () => {
    const h = harness([{ body: { members: [RAW_MEMBER], nextCursor: null } }]);
    expect(await run(['projects', 'members', 'list', 'p-1', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify({ members: [RAW_MEMBER], nextCursor: null }, null, 2)}\n`);
  });

  it('members add sends { email } when the argument carries an @', async () => {
    const h = harness([{ status: 201, body: MEMBER }]);
    const code = await run(
      ['projects', 'members', 'add', 'p-1', 'ada@x.co', '--role', 'editor', ...WIRED],
      h.io
    );
    expect(code).toBe(0);
    expect(h.calls).toEqual([
      {
        method: 'POST',
        path: '/api/v1/projects/p-1/members',
        body: { email: 'ada@x.co', role: 'editor' }
      }
    ]);
    expect(h.out()).toContain('Added Ada <ada@x.co> is an editor');
  });

  it('members add sends { userId } when the argument carries no @', async () => {
    const h = harness([{ status: 201, body: MEMBER }]);
    const code = await run(['projects', 'members', 'add', 'p-1', 'u2', '--role', 'viewer', ...WIRED], h.io);
    expect(code).toBe(0);
    expect(h.calls[0]!.body).toEqual({ userId: 'u2', role: 'viewer' });
  });

  it('members add refuses an unknown role before any request', async () => {
    const h = harness();
    expect(await run(['projects', 'members', 'add', 'p-1', 'u2', '--role', 'admin', ...WIRED], h.io)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err()).toContain('Unknown role "admin"');
  });

  it('members add --json prints the member payload byte-exactly', async () => {
    const h = harness([{ status: 201, body: RAW_MEMBER }]);
    const code = await run(
      ['projects', 'members', 'add', 'p-1', 'u2', '--role', 'editor', '--json', ...WIRED],
      h.io
    );
    expect(code).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(RAW_MEMBER, null, 2)}\n`);
  });

  it('members role --json prints the member payload byte-exactly', async () => {
    const h = harness([{ body: { ...RAW_MEMBER, role: 'manager' } }]);
    expect(await run(['projects', 'members', 'role', 'p-1', 'u2', 'manager', '--json', ...WIRED], h.io)).toBe(
      0
    );
    expect(h.out()).toBe(`${JSON.stringify({ ...RAW_MEMBER, role: 'manager' }, null, 2)}\n`);
  });

  it('members role → PATCH /api/v1/projects/:id/members/:userId', async () => {
    const h = harness([{ body: { ...MEMBER, role: 'manager' } }]);
    expect(await run(['projects', 'members', 'role', 'p-1', 'u2', 'manager', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([
      {
        method: 'PATCH',
        path: '/api/v1/projects/p-1/members/u2',
        body: { role: 'manager' }
      }
    ]);
    expect(h.out()).toContain('Now Ada <ada@x.co> is a manager');
  });

  it('members role refuses an unknown role before any request', async () => {
    const h = harness();
    expect(await run(['projects', 'members', 'role', 'p-1', 'u2', 'boss', ...WIRED], h.io)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.err()).toContain('Unknown role "boss"');
  });

  it('members remove → DELETE /api/v1/projects/:id/members/:userId', async () => {
    const h = harness([{ body: MEMBER }]);
    expect(await run(['projects', 'members', 'remove', 'p-1', 'u2', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'DELETE', path: '/api/v1/projects/p-1/members/u2', body: undefined }]);
    expect(h.out()).toContain('Removed Ada <ada@x.co>');
  });

  it('members remove --json prints the member payload byte-exactly', async () => {
    const h = harness([{ body: RAW_MEMBER }]);
    expect(await run(['projects', 'members', 'remove', 'p-1', 'u2', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(RAW_MEMBER, null, 2)}\n`);
  });

  // ── the refusals, one per server code, each one a sentence ─────────────────

  const REFUSALS: Array<{ code: string; status: number; argv: string[]; says: string }> = [
    {
      code: 'not_found',
      status: 404,
      argv: ['projects', 'get', 'p-1'],
      says: 'No such project, or it is not yours to read.'
    },
    {
      code: 'insufficient_project_role',
      status: 403,
      argv: ['projects', 'update', 'p-1', '--name', 'x'],
      says: 'You need the manager role on this project to do that.'
    },
    {
      code: 'guest_forbidden',
      status: 403,
      argv: ['projects', 'list'],
      says: 'guests do not take part in projects'
    },
    {
      code: 'project_archived',
      status: 409,
      argv: ['projects', 'update', 'p-1', '--name', 'x'],
      says: 'This project is archived and read-only. Unarchive it first to change it.'
    },
    {
      code: 'project_not_archived',
      status: 409,
      argv: ['projects', 'unarchive', 'p-1'],
      says: 'This project is not archived, so there is nothing to unarchive.'
    },
    {
      code: 'already_member',
      status: 409,
      argv: ['projects', 'members', 'add', 'p-1', 'u2', '--role', 'viewer'],
      says: 'already a member of this project'
    },
    {
      code: 'member_not_found',
      status: 404,
      argv: ['projects', 'members', 'add', 'p-1', 'u9', '--role', 'viewer'],
      says: 'No active member of this workspace matches'
    },
    {
      code: 'guest_target',
      status: 403,
      argv: ['projects', 'members', 'add', 'p-1', 'g@x.co', '--role', 'viewer'],
      says: 'a guest cannot be a project member'
    },
    {
      code: 'slug_taken',
      status: 409,
      argv: ['projects', 'create', 'Atlas', '--slug', 'atlas'],
      says: 'Another project of this workspace already has that slug.'
    },
    {
      code: 'slug_restricted',
      status: 403,
      argv: ['projects', 'update', 'p-1', '--slug', 'atlas'],
      says: 'only an owner or an admin gives a project its slug'
    },
    {
      code: 'managed_by_hub',
      status: 403,
      argv: ['projects', 'update', 'atlas', '--slug', 'other'],
      says: 'its slug follows that team'
    }
  ];

  for (const { code, status, argv, says } of REFUSALS) {
    it(`${code} (${status}) reads as a sentence, and exits 1`, async () => {
      const h = harness([refusal(status, code)]);
      expect(await run([...argv, ...WIRED], h.io)).toBe(1);
      expect(h.err()).toContain(says);
      // The terse wire message never reaches the human.
      expect(h.err()).not.toContain('terse wire message');
    });
  }

  it('insufficient_project_role names the role the wire names: a tool route may gate on editor', async () => {
    const h = harness([
      refusal(403, 'insufficient_project_role', 'This needs the editor role on the project')
    ]);
    expect(await run(['projects', 'update', 'p-1', '--name', 'x', ...WIRED], h.io)).toBe(1);
    expect(h.err()).toContain('You need the editor role on this project to do that.');
  });

  it('member_not_found on a member route names the PROJECT, not the workspace', async () => {
    const h = harness([refusal(404, 'member_not_found')]);
    expect(await run(['projects', 'members', 'remove', 'p-1', 'u9', ...WIRED], h.io)).toBe(1);
    expect(h.err()).toContain('That person is not a member of this project.');
  });

  it('an unmapped refusal keeps the server message', async () => {
    const h = harness([refusal(400, 'validation_error', 'name must be at most 200 characters')]);
    expect(await run(['projects', 'create', 'Atlas', ...WIRED], h.io)).toBe(1);
    expect(h.err()).toContain('name must be at most 200 characters');
  });

  it('every project command needs an API key', async () => {
    // With no key, the runner probes discovery once; a non-cloud answer keeps
    // the classic error and nothing else is requested.
    const h = harness([
      {
        body: {
          name: 'Acme',
          version: '1.0.0',
          edition: 'oss',
          setupRequired: false,
          auth: { methods: ['api-key'], passwordReset: false }
        }
      }
    ]);
    expect(await run(['projects', 'list', '--url', 'http://x'], h.io)).toBe(1);
    expect(h.calls.map((c) => c.path)).toEqual(['/api/v1/instance']);
    expect(h.err()).toContain('API key is required');
  });

  it('a 404 under --workspace still says which workspace was asked, like every other command', async () => {
    const h = harness([refusal(404, 'not_found')]);
    const ws = 'aaaaaaaa-0000-4000-8000-000000000000';
    expect(await run(['projects', 'get', 'p-1', '--workspace', ws, ...WIRED], h.io)).toBe(1);
    expect(h.err()).toContain('No such project, or it is not yours to read.');
    expect(h.err()).toContain(`looked in the workspace "${ws}"`);
  });

  // ── the human sinks are sanitized, `--json` is not ─────────────────────────

  it('a project name carrying terminal control bytes is sanitized in the human output', async () => {
    const nasty = { ...PROJECT, name: 'Atlas\u001b[2KHIDDEN' };
    const h = harness([{ body: { projects: [nasty], nextCursor: null } }]);
    expect(await run(['projects', 'list', ...WIRED], h.io)).toBe(0);
    expect(h.out()).not.toContain('\u001b');
    expect(h.out()).toContain('AtlasHIDDEN');
  });

  it('--json keeps the same bytes the server sent, escapes included', async () => {
    const nasty = { ...PROJECT, name: 'Atlas\u001b[2KHIDDEN' };
    const h = harness([{ body: { projects: [nasty], nextCursor: null } }]);
    expect(await run(['projects', 'list', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify({ projects: [nasty], nextCursor: null }, null, 2)}\n`);
    expect(h.out()).toContain('\\u001b');
  });

  // ── a project by its slug (2.3.0) ──────────────────────────────────────────

  const SLUGGED = { ...PROJECT, slug: 'atlas', hubTeamId: null };
  const BOUND = { ...PROJECT, slug: 'atlas', hubTeamId: '7b0c3d1e-2f4a-4b6c-8d9e-0f1a2b3c4d5e' };
  const TEAM_ENTRY = {
    kind: 'team',
    teamId: 't-1',
    slug: 'project-atlas',
    name: 'Atlas',
    hubTeamId: BOUND.hubTeamId,
    membersCount: 2,
    role: 'editor',
    managed: true,
    addedBy: null,
    createdAt: '2026-01-02T03:04:05.000Z'
  };

  // ── release ────────────────────────────────────────────────────────────────

  const RELEASED = {
    project: { ...BOUND, slug: null, hubTeamId: null },
    released: {
      hubTeamId: BOUND.hubTeamId,
      slug: 'atlas',
      team: { id: 't-1', slug: 'project-atlas', name: 'Atlas team' },
      role: 'editor'
    }
  };

  it('release without --yes changes nothing: it reads the project and names the team that loses its way in', async () => {
    const h = harness([
      { body: BOUND },
      { body: { members: [MEMBER], nextCursor: 'next' } },
      { body: { members: [{ ...TEAM_ENTRY, name: 'Atlas team' }], nextCursor: null } }
    ]);
    expect(await run(['projects', 'release', 'atlas', ...WIRED], h.io)).not.toBe(0);
    expect(h.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v1/projects/atlas',
      'GET /api/v1/projects/p-1/members?limit=100',
      'GET /api/v1/projects/p-1/members?cursor=next&limit=100'
    ]);
    expect(h.err()).toContain(
      'Releasing "Atlas" takes its team "Atlas team" (2 members, editor) off the project'
    );
    expect(h.err()).toContain('clears its slug "atlas"');
    expect(h.err()).toContain(
      'the slug may be taken by a new project the next time a person of that team asks for it'
    );
    expect(h.err()).toContain('Rerun with --yes');
    expect(h.out()).toBe('');
  });

  it('release without --yes on a project bound to no team says there is nothing to release, and asks nothing more', async () => {
    const h = harness([{ body: SLUGGED }]);
    expect(await run(['projects', 'release', 'atlas', ...WIRED], h.io)).not.toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.err()).toContain('bound to no team');
  });

  it('release --yes → POST /api/v1/projects/:id/release, and says what the team held and how to bind again', async () => {
    const h = harness([{ body: RELEASED }]);
    expect(await run(['projects', 'release', 'atlas', '--yes', ...WIRED], h.io)).toBe(0);
    expect(h.calls).toEqual([{ method: 'POST', path: '/api/v1/projects/atlas/release', body: undefined }]);
    expect(h.out()).toContain('Released "Atlas" from its team "Atlas team", which held editor.');
    expect(h.out()).toContain('It has no slug and is bound to no team.');
    expect(h.out()).toContain('projects update p-1 --slug atlas');
  });

  it('release --yes --json prints { project, released } byte-exactly', async () => {
    const body = { ...RELEASED, project: { ...RELEASED.project, name: RAW_NAME } };
    const h = harness([{ body }]);
    expect(await run(['projects', 'release', 'atlas', '--yes', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(body, null, 2)}\n`);
  });

  it('release --yes explains the two refusals: a project bound to no team, and a person who is neither owner nor admin', async () => {
    const none = harness([refusal(409, 'project_not_bound')]);
    expect(await run(['projects', 'release', 'atlas', '--yes', ...WIRED], none.io)).not.toBe(0);
    expect(none.err()).toContain('bound to no team, so there is nothing to release');
    const no = harness([
      refusal(403, 'forbidden', 'Only an owner or an admin of the workspace releases a project from its team')
    ]);
    expect(await run(['projects', 'release', 'atlas', '--yes', ...WIRED], no.io)).not.toBe(0);
    expect(no.err()).toContain('Only an owner or an admin of the workspace releases a project from its team');
  });

  it('every verb sends the slug where the id went: the server reads either', async () => {
    const verbs: Array<[string[], string, string]> = [
      [['get', 'atlas'], 'GET', '/api/v1/projects/atlas'],
      [['update', 'atlas', '--name', 'A'], 'PATCH', '/api/v1/projects/atlas'],
      [['archive', 'atlas'], 'POST', '/api/v1/projects/atlas/archive'],
      [['unarchive', 'atlas'], 'POST', '/api/v1/projects/atlas/unarchive'],
      [['members', 'list', 'atlas'], 'GET', '/api/v1/projects/atlas/members'],
      [['members', 'add', 'atlas', 'u2', '--role', 'viewer'], 'POST', '/api/v1/projects/atlas/members'],
      [['members', 'role', 'atlas', 'u2', 'editor'], 'PATCH', '/api/v1/projects/atlas/members/u2'],
      [['members', 'remove', 'atlas', 'u2'], 'DELETE', '/api/v1/projects/atlas/members/u2']
    ];
    for (const [argv, method, path] of verbs) {
      const h = harness([
        {
          body:
            argv[0] === 'members' && argv[1] === 'list'
              ? { members: [], nextCursor: null }
              : argv[0] === 'members'
                ? MEMBER
                : SLUGGED
        }
      ]);
      expect(await run(['projects', ...argv, ...WIRED], h.io), argv.join(' ')).toBe(0);
      expect(h.calls.map((c) => [c.method, c.path])).toEqual([[method, path]]);
    }
  });

  it('get and list show the slug, and a project bound to its team says so', async () => {
    const one = harness([{ body: BOUND }]);
    expect(await run(['projects', 'get', 'atlas', ...WIRED], one.io)).toBe(0);
    expect(one.out()).toContain('slug:        atlas');
    expect(one.out()).toContain('team:        its own team on the Antasphere account site');

    const plain = harness([{ body: PROJECT }]);
    expect(await run(['projects', 'get', 'p-1', ...WIRED], plain.io)).toBe(0);
    expect(plain.out()).not.toContain('slug:');
    expect(plain.out()).not.toContain('team:');

    const list = harness([
      { body: { projects: [SLUGGED, { ...PROJECT, id: 'p-9', slug: null }], nextCursor: null } }
    ]);
    expect(await run(['projects', 'list', ...WIRED], list.io)).toBe(0);
    const [first, second] = list.out().trimEnd().split('\n');
    expect(first).toMatch(/^p-1\s+atlas\s+manager\s/);
    expect(second).toMatch(/^p-9\s+-\s+manager\s/);
  });

  it('create --slug carries the slug; update --slug sets it and --clear-slug sends null', async () => {
    const created = harness([{ status: 201, body: SLUGGED }]);
    expect(await run(['projects', 'create', 'Atlas', '--slug', 'atlas', ...WIRED], created.io)).toBe(0);
    expect(created.calls[0]!.body).toEqual({ name: 'Atlas', slug: 'atlas' });

    const set = harness([{ body: SLUGGED }]);
    expect(await run(['projects', 'update', 'p-1', '--slug', 'atlas', ...WIRED], set.io)).toBe(0);
    expect(set.calls[0]).toEqual({ method: 'PATCH', path: '/api/v1/projects/p-1', body: { slug: 'atlas' } });

    const cleared = harness([{ body: PROJECT }]);
    expect(await run(['projects', 'update', 'atlas', '--clear-slug', ...WIRED], cleared.io)).toBe(0);
    expect(cleared.calls[0]!.body).toEqual({ slug: null });
  });

  it('a slug that is not one is refused before any request, with the rule', async () => {
    for (const argv of [
      ['create', 'Atlas', '--slug', 'Not A Slug'],
      ['update', 'p-1', '--slug', 'a--b'],
      ['update', 'p-1', '--slug', '11111111-1111-4111-8111-111111111111'],
      ['ensure', 'UPPER']
    ]) {
      const h = harness();
      expect(await run(['projects', ...argv, ...WIRED], h.io), argv.join(' ')).toBe(1);
      expect(h.calls).toEqual([]);
      expect(h.err()).toContain('is not a slug');
    }
    const both = harness();
    expect(await run(['projects', 'update', 'p-1', '--slug', 'a', '--clear-slug', ...WIRED], both.io)).toBe(
      1
    );
    expect(both.calls).toEqual([]);
  });

  it('ensure → POST /api/v1/projects/ensure, and says whether the project was created', async () => {
    const made = harness([{ status: 201, body: { project: BOUND, created: true } }]);
    expect(await run(['projects', 'ensure', 'atlas', ...WIRED], made.io)).toBe(0);
    expect(made.calls).toEqual([
      { method: 'POST', path: '/api/v1/projects/ensure', body: { slug: 'atlas' } }
    ]);
    expect(made.out()).toContain('Created project "Atlas" from its team.');

    const found = harness([{ body: { project: BOUND, created: false } }]);
    expect(await run(['projects', 'ensure', 'atlas', ...WIRED], found.io)).toBe(0);
    expect(found.out()).toContain('Project "Atlas" is there.');
    expect(found.out()).toContain('slug:        atlas');
  });

  it('resolveProject, the resolver a tool’s own commands call, asks for the reference as given', async () => {
    const asked: string[] = [];
    const client = {
      resolveProject: async (ref: string) => {
        asked.push(ref);
        return BOUND;
      }
    } as unknown as Parameters<typeof resolveProject>[0];
    expect(await resolveProject(client, 'atlas')).toBe(BOUND);
    await resolveProject(client, '0b0f6a8e-5a52-4f0e-9c58-0d6a4f2d1c11');
    expect(asked).toEqual(['atlas', '0b0f6a8e-5a52-4f0e-9c58-0d6a4f2d1c11']);
  });

  it('ensure --json prints { project, created } byte-exactly', async () => {
    const body = { project: { ...BOUND, name: RAW_NAME }, created: true };
    const h = harness([{ status: 201, body }]);
    expect(await run(['projects', 'ensure', 'atlas', '--json', ...WIRED], h.io)).toBe(0);
    expect(h.out()).toBe(`${JSON.stringify(body, null, 2)}\n`);
  });

  it('ensure on a 404 names the three things it cannot tell apart', async () => {
    const h = harness([refusal(404, 'not_found')]);
    expect(await run(['projects', 'ensure', 'atlas', ...WIRED], h.io)).toBe(1);
    expect(h.err()).toContain('No project "atlas" for you here.');
    expect(h.err()).toContain('you are not in it');
    expect(h.err()).not.toContain('terse wire message');
  });

  it('the project’s own team is marked in the members list, and its entry is refused with where it is managed', async () => {
    const list = harness([{ body: { members: [TEAM_ENTRY], nextCursor: null } }]);
    expect(await run(['projects', 'members', 'list', 'atlas', ...WIRED], list.io)).toBe(0);
    expect(list.out()).toContain('project-atlas');

    const team = { id: 't-1', slug: 'project-atlas', name: 'Atlas', hubTeamId: BOUND.hubTeamId };
    const refused = harness([
      { body: { teams: [team], nextCursor: null } },
      {
        status: 403,
        body: {
          error: {
            code: 'managed_by_hub',
            message: 'terse wire message',
            details: { manageUrl: 'https://account.example' }
          }
        }
      }
    ]);
    expect(
      await run(['projects', 'members', 'remove', 'atlas', 'project-atlas', '--team', ...WIRED], refused.io)
    ).toBe(1);
    expect(refused.err()).toContain("That team is the project's own team");
    expect(refused.err()).toContain('https://account.example');
    expect(refused.err()).not.toContain('terse wire message');
  });

  it('a slug that is taken names the project that holds it, when the server says which', async () => {
    const named = harness([
      {
        status: 409,
        body: {
          error: {
            code: 'slug_taken',
            message: 'terse wire message',
            details: { heldBy: { id: 'p-2', name: 'Atlas again' } }
          }
        }
      }
    ]);
    expect(await run(['projects', 'update', 'p-1', '--slug', 'atlas', ...WIRED], named.io)).toBe(1);
    expect(named.err()).toContain(
      'Another project of this workspace already has that slug: "Atlas again" (p-2).'
    );
    expect(named.err()).not.toContain('terse wire message');
  });

  // ── the command tree ───────────────────────────────────────────────────────

  it('completion enumerates the new group from the live tree', async () => {
    const h = harness();
    expect(await run(['completion', 'zsh'], h.io)).toBe(0);
    expect(h.out()).toContain('projects');
    expect(h.out()).toContain('list get create ensure update archive unarchive release members');
  });
});
