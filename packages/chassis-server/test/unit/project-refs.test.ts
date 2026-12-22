import { describe, expect, it, vi } from 'vitest';
import {
  isProjectSlug,
  isUuidShaped,
  projectCreateSchema,
  projectEnsureSchema,
  projectRefSchema,
  projectSlugSchema,
  projectUpdateSchema
} from '@antasphere/chassis-contract';
import { createScopeAllowlist } from '../../src/middleware/scopes.js';
import { parseTeams } from '../../src/identity/hub-user-client.js';
import { resolveProjectTeams } from '../../src/projects/declaration.js';
import type { Logger } from '../../src/logger.js';

/**
 * A project is named by its id OR by its slug (chassis 2.3.0). The two are
 * told apart by shape alone, so the rule that keeps them apart is pinned
 * here: a slug is never shaped like an id. With it, the three places that
 * read the hub's project teams and the tool's say on them without a database:
 * the machine allowlist, the one parser of the hub's team kind, and the
 * `projectTeams` slot's check at boot.
 */
const UUID = '11111111-2222-4333-8444-555555555555';

describe('a project slug', () => {
  it('is lowercase letters, digits and single hyphens, 1 to 60 characters', () => {
    for (const ok of ['a', 'wat', 'acme-2', 'a-b-c', '2026', 'x'.repeat(60)]) {
      expect(projectSlugSchema.safeParse(ok).success, ok).toBe(true);
      expect(isProjectSlug(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      'Wat',
      'wat_1',
      '-wat',
      'wat-',
      'a--b',
      'a b',
      'é',
      'x'.repeat(61),
      'a/b',
      'a.b'
    ]) {
      expect(projectSlugSchema.safeParse(bad).success, bad).toBe(false);
      expect(isProjectSlug(bad), bad).toBe(false);
    }
    for (const notAString of [null, undefined, 3, {}, ['wat']]) {
      expect(isProjectSlug(notAString)).toBe(false);
    }
  });

  it('is never shaped like an id, in any case, so a reference is one or the other', () => {
    expect(isUuidShaped(UUID)).toBe(true);
    expect(isUuidShaped(UUID.toUpperCase())).toBe(true);
    expect(projectSlugSchema.safeParse(UUID).success).toBe(false);
    expect(isProjectSlug(UUID)).toBe(false);
    // Thirty-six characters in five groups, but not hexadecimal: an ordinary slug.
    const lookalike = 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz';
    expect(isUuidShaped(lookalike)).toBe(false);
    expect(projectSlugSchema.safeParse(lookalike).success).toBe(true);
  });

  it('a reference takes an id or a slug and nothing else', () => {
    expect(projectRefSchema.safeParse(UUID).success).toBe(true);
    expect(projectRefSchema.safeParse('wat').success).toBe(true);
    for (const bad of ['Wat', 'a--b', '', 'x'.repeat(61), `${UUID}x`.replace(/-/g, '_')]) {
      expect(projectRefSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('create takes one or none; update sets one, removes it with null, or leaves it; ensure needs one', () => {
    expect(projectCreateSchema.safeParse({ name: 'N' }).success).toBe(true);
    expect(projectCreateSchema.safeParse({ name: 'N', slug: 'n' }).success).toBe(true);
    expect(projectCreateSchema.safeParse({ name: 'N', slug: null }).success).toBe(false);
    expect(projectCreateSchema.safeParse({ name: 'N', slug: 'Bad' }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ slug: 'n' }).success).toBe(true);
    expect(projectUpdateSchema.safeParse({ slug: null }).success).toBe(true);
    expect(projectUpdateSchema.safeParse({ slug: UUID }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({}).success).toBe(false);
    expect(projectEnsureSchema.safeParse({ slug: 'n' }).success).toBe(true);
    expect(projectEnsureSchema.safeParse({}).success).toBe(false);
    expect(projectEnsureSchema.safeParse({ slug: UUID }).success).toBe(false);
  });
});

describe('requiredScopeFor: a project by id or by slug', () => {
  const requiredScopeFor = createScopeAllowlist({ read: 'r', write: 'w', dataExport: 'x', rules: [] });
  const TEAM = '99999999-2222-4333-8444-555555555555';

  it.each([UUID, 'wat', 'acme-2', 'x'.repeat(60)])('every project shape opens for %s', (ref) => {
    const p = `/api/v1/projects/${ref}`;
    expect(requiredScopeFor(p, 'GET')).toBe('r');
    expect(requiredScopeFor(p, 'PATCH')).toBe('w');
    expect(requiredScopeFor(p, 'DELETE')).toBeNull();
    expect(requiredScopeFor(`${p}/archive`, 'POST')).toBe('w');
    expect(requiredScopeFor(`${p}/unarchive`, 'POST')).toBe('w');
    expect(requiredScopeFor(`${p}/release`, 'POST')).toBe('w');
    expect(requiredScopeFor(`${p}/release`, 'GET')).toBeNull();
    expect(requiredScopeFor(`${p}/members`, 'GET')).toBe('r');
    expect(requiredScopeFor(`${p}/members`, 'POST')).toBe('w');
    expect(requiredScopeFor(`${p}/members/some-user`, 'PATCH')).toBe('w');
    expect(requiredScopeFor(`${p}/members/some-user`, 'DELETE')).toBe('w');
    expect(requiredScopeFor(`${p}/teams/${TEAM}`, 'PATCH')).toBe('w');
    expect(requiredScopeFor(`${p}/teams/${TEAM}`, 'DELETE')).toBe('w');
  });

  it('a reference longer than a slug, or holding what no slug holds, is not a listed shape', () => {
    expect(requiredScopeFor(`/api/v1/projects/${'x'.repeat(61)}`, 'GET')).toBeNull();
    expect(requiredScopeFor('/api/v1/projects/a_b', 'GET')).toBeNull();
    expect(requiredScopeFor('/api/v1/projects/a.b', 'GET')).toBeNull();
    expect(requiredScopeFor('/api/v1/projects/a%2Fb', 'GET')).toBeNull();
    expect(requiredScopeFor('/api/v1/projects/wat/else', 'GET')).toBeNull();
    // The team of a project's entry is still named by its id alone.
    expect(requiredScopeFor('/api/v1/projects/wat/teams/design', 'PATCH')).toBeNull();
  });

  it('ensure is a write, by POST alone; a project whose slug is that word is read like any other', () => {
    expect(requiredScopeFor('/api/v1/projects/ensure', 'POST')).toBe('w');
    expect(requiredScopeFor('/api/v1/projects/ensure', 'GET')).toBe('r');
    expect(requiredScopeFor('/api/v1/projects/ensure', 'PATCH')).toBe('w');
    expect(requiredScopeFor('/api/v1/projects/ensure', 'PUT')).toBeNull();
    expect(requiredScopeFor('/api/v1/projects/ensure', 'DELETE')).toBeNull();
  });
});

describe('parseTeams: the one reader of the hub’s team kind', () => {
  const warn = vi.fn();
  const logger = { info() {}, warn, error() {}, debug() {} } as unknown as Logger;
  const base = { id: UUID, slug: 'project-wat', name: 'WAT' };

  it('a hub that sends no kind: the team carries none, so the stored kind is left alone', () => {
    const [team] = parseTeams([base], logger);
    expect(team).toEqual(base);
    expect('kind' in team!).toBe(false);
    expect('projectKey' in team!).toBe(false);
  });

  it('a project team with a well-formed key is one', () => {
    expect(parseTeams([{ ...base, kind: 'project', projectKey: 'wat' }], logger)).toEqual([
      { ...base, kind: 'project', projectKey: 'wat' }
    ]);
  });

  it('an ordinary team is one, whatever key came beside it', () => {
    expect(parseTeams([{ ...base, kind: 'team', projectKey: 'wat' }], logger)).toEqual([
      { ...base, kind: 'team', projectKey: null }
    ]);
    expect(parseTeams([{ ...base, kind: 'team' }], logger)).toEqual([
      { ...base, kind: 'team', projectKey: null }
    ]);
  });

  it.each([undefined, null, '', 'Wat', 'a--b', 'x'.repeat(61), UUID, 7])(
    'a project team whose key is %s is read as an ordinary team, and said',
    (projectKey) => {
      warn.mockClear();
      expect(parseTeams([{ ...base, kind: 'project', projectKey }], logger)).toEqual([
        { ...base, kind: 'team', projectKey: null }
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  );

  it('a kind this chassis does not know is an ordinary team', () => {
    expect(parseTeams([{ ...base, kind: 'department', projectKey: 'wat' }], logger)).toEqual([
      { ...base, kind: 'team', projectKey: null }
    ]);
    expect(parseTeams([{ ...base, kind: null }], logger)).toEqual([
      { ...base, kind: 'team', projectKey: null }
    ]);
  });
});

describe('the projectTeams slot, resolved at boot', () => {
  const getTool = () => null;

  it('absent: the tool binds at editor and creates nothing on demand', () => {
    expect(resolveProjectTeams(undefined, getTool)).toEqual({ role: 'editor', createOnDemand: false });
    expect(resolveProjectTeams({}, getTool)).toEqual({ role: 'editor', createOnDemand: false });
  });

  it('false: the tool binds nothing', () => {
    expect(resolveProjectTeams(false, getTool)).toBeNull();
  });

  it('an object is taken as written', () => {
    expect(resolveProjectTeams({ role: 'viewer', createOnDemand: true }, getTool)).toEqual({
      role: 'viewer',
      createOnDemand: true
    });
  });

  it('the guard is handed the candidate, the connection and the tool’s services', async () => {
    const tool = { name: 'services' };
    const guard = vi.fn((_candidate: unknown, _ctx: { getTool: () => unknown }) => false);
    const resolved = resolveProjectTeams({ guard }, () => tool);
    const candidate = { workspaceId: 'w', projectId: 'p', slug: 's', hubTeamId: 'h', teamId: 't' };
    const conn = {} as never;
    expect(await resolved!.guard!(candidate, conn)).toBe(false);
    expect(guard).toHaveBeenCalledWith(candidate, { db: conn, getTool: expect.any(Function) });
    expect(guard.mock.calls[0]![1].getTool()).toBe(tool);
  });

  it.each([
    [true, 'projectTeams is `false` or an object'],
    ['editor', 'projectTeams is `false` or an object'],
    [{ role: 'owner' }, 'projectTeams.role'],
    [{ createOnDemand: 'yes' }, 'projectTeams.createOnDemand'],
    [{ guard: 'nope' }, 'projectTeams.guard']
  ])('%j stops the boot, naming the field', (declaration, message) => {
    expect(() => resolveProjectTeams(declaration as never, getTool)).toThrow(message);
  });
});
