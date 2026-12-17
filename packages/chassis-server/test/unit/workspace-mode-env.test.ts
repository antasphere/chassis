import { describe, expect, it } from 'vitest';
import { buildEnvSchema } from '../../src/env.js';

/**
 * WORKSPACE_MODE (PRDCT-6525): `multi` by default, blank meaning unset;
 * `single` is for the self-hosted edition and refused on EDITION=cloud, by
 * name, where the hub decides who belongs to which workspace.
 */

const schema = buildEnvSchema({ version: '0.0.0-test' });
const BASE = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };
const CLOUD = {
  ...BASE,
  EDITION: 'cloud',
  HUB_ISSUER_URL: 'https://account.example.com',
  HUB_CLIENT_ID: 'tool-client',
  HUB_CLIENT_SECRET: 'a-hub-client-secret-of-length'
};

const issuesOf = (source: Record<string, string>) => {
  const result = schema.safeParse(source);
  return result.success
    ? []
    : result.error.issues.map((i) => ({ key: i.path.join('.'), message: i.message }));
};

describe('WORKSPACE_MODE', () => {
  it('is multi when unset or blank, and takes single or multi', () => {
    expect(schema.parse(BASE).WORKSPACE_MODE).toBe('multi');
    expect(schema.parse({ ...BASE, WORKSPACE_MODE: ' ' }).WORKSPACE_MODE).toBe('multi');
    expect(schema.parse({ ...BASE, WORKSPACE_MODE: 'single' }).WORKSPACE_MODE).toBe('single');
    expect(issuesOf({ ...BASE, WORKSPACE_MODE: 'one' }).map((i) => i.key)).toEqual(['WORKSPACE_MODE']);
  });

  it('single is refused on EDITION=cloud, naming the key and the reason', () => {
    expect(issuesOf({ ...CLOUD, WORKSPACE_MODE: 'single' })).toEqual([
      {
        key: 'WORKSPACE_MODE',
        message: expect.stringMatching(/self-hosted edition \(EDITION=oss\).*the hub decides who belongs/)
      }
    ]);
  });

  it('a cloud env in multi parses (the refusal is the mode, not the edition)', () => {
    expect(issuesOf(CLOUD)).toEqual([]);
    expect(issuesOf({ ...CLOUD, WORKSPACE_MODE: 'multi' })).toEqual([]);
  });
});
