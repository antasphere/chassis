import { describe, expect, it } from 'vitest';
import { buildEnvSchema, FUNCTIONS_PROFILE_RULES } from '../../src/env.js';

/**
 * `DEPLOYMENT_PROFILE=functions` (PRDCT-6525): the profile refuses the boot
 * naming every setting a host with no always-on process and no lasting disk
 * needs, one issue per rule of `FUNCTIONS_PROFILE_RULES`, and accepts the
 * complete set. Without the variable no rule applies.
 */

const schema = buildEnvSchema({ version: '0.0.0-test' });

/** The complete set the profile accepts. */
const COMPLETE: Record<string, string> = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  DEPLOYMENT_PROFILE: 'functions',
  SERVICE_ROLE: 'api',
  AUTO_MIGRATE: 'false',
  AUTH_SECRET: 'functions-profile-secret-0123456789abcdef0123456789abcdef',
  SETUP_TOKEN: 'functions-profile-setup-token',
  STORAGE_DRIVER: 's3',
  S3_BUCKET: 'bucket',
  ERASURE_LOG_STORE: 'storage',
  RATE_LIMIT_STORE: 'postgres'
};

function without(env: Record<string, string>, key: string): Record<string, string> {
  const copy = { ...env };
  delete copy[key];
  return copy;
}

/** One way to break each rule: the rule's key, and the env that breaks it. */
const BREAKS: Array<{ key: string; env: Record<string, string> }> = [
  { key: 'SERVICE_ROLE', env: { ...COMPLETE, SERVICE_ROLE: 'all' } },
  { key: 'AUTO_MIGRATE', env: { ...COMPLETE, AUTO_MIGRATE: 'true' } },
  { key: 'AUTH_SECRET', env: without(COMPLETE, 'AUTH_SECRET') },
  { key: 'SETUP_TOKEN', env: without(COMPLETE, 'SETUP_TOKEN') },
  { key: 'STORAGE_DRIVER', env: { ...COMPLETE, STORAGE_DRIVER: 'local' } },
  { key: 'ERASURE_LOG_STORE', env: without(COMPLETE, 'ERASURE_LOG_STORE') },
  { key: 'RATE_LIMIT_STORE', env: without(COMPLETE, 'RATE_LIMIT_STORE') }
];

function issues(env: Record<string, string>): Array<{ key: string; message: string }> {
  const result = schema.safeParse(env);
  if (result.success) return [];
  return result.error.issues.map((i) => ({ key: i.path.join('.'), message: i.message }));
}

describe('DEPLOYMENT_PROFILE=functions', () => {
  it('accepts the complete set', () => {
    expect(issues(COMPLETE)).toEqual([]);
  });

  it('accepts Redis as the shared rate-limit store, explicitly or by REDIS_URL alone', () => {
    expect(issues({ ...COMPLETE, RATE_LIMIT_STORE: 'redis', REDIS_URL: 'redis://localhost:6379' })).toEqual(
      []
    );
    expect(issues({ ...without(COMPLETE, 'RATE_LIMIT_STORE'), REDIS_URL: 'redis://localhost:6379' })).toEqual(
      []
    );
  });

  it('refuses REDIS_URL alone when RATE_LIMIT_STORE says memory: memory wins, and counts per instance', () => {
    expect(
      issues({ ...COMPLETE, RATE_LIMIT_STORE: 'memory', REDIS_URL: 'redis://localhost:6379' }).map(
        (i) => i.key
      )
    ).toEqual(['RATE_LIMIT_STORE']);
  });

  it('every rule has its case here', () => {
    expect(BREAKS.map((b) => b.key).sort()).toEqual(FUNCTIONS_PROFILE_RULES.map((r) => r.key).sort());
  });

  for (const { key, env } of BREAKS) {
    it(`refuses a missing ${key}, by name, and nothing else`, () => {
      const rule = FUNCTIONS_PROFILE_RULES.find((r) => r.key === key)!;
      expect(issues(env)).toEqual([{ key, message: `DEPLOYMENT_PROFILE=functions: ${rule.message}` }]);
    });
  }

  it('names every gap at once', () => {
    const bare = { DATABASE_URL: COMPLETE.DATABASE_URL!, DEPLOYMENT_PROFILE: 'functions' };
    expect(
      issues(bare)
        .map((i) => i.key)
        .sort()
    ).toEqual(FUNCTIONS_PROFILE_RULES.map((r) => r.key).sort());
  });

  it('without the variable, none of the rules applies', () => {
    for (const { env } of BREAKS) {
      expect(issues(without(env, 'DEPLOYMENT_PROFILE'))).toEqual([]);
    }
    expect(issues({ DATABASE_URL: COMPLETE.DATABASE_URL! })).toEqual([]);
  });
});

describe('FILES_DIRECT_UPLOAD', () => {
  const base = { DATABASE_URL: COMPLETE.DATABASE_URL! };
  it('is refused without the S3 driver: a direct upload goes to a bucket', () => {
    expect(issues({ ...base, FILES_DIRECT_UPLOAD: 'true' })).toEqual([
      { key: 'FILES_DIRECT_UPLOAD', message: 'needs STORAGE_DRIVER=s3: a direct upload goes to a bucket' }
    ]);
    expect(
      issues({ ...base, FILES_DIRECT_UPLOAD: 'true', STORAGE_DRIVER: 'local' }).map((i) => i.key)
    ).toEqual(['FILES_DIRECT_UPLOAD']);
  });

  it('is accepted with the S3 driver', () => {
    expect(issues({ ...base, FILES_DIRECT_UPLOAD: 'true', STORAGE_DRIVER: 's3', S3_BUCKET: 'b' })).toEqual(
      []
    );
  });
});
