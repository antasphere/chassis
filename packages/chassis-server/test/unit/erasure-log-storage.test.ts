import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  emailHash,
  ERASURE_OBJECT_PREFIX,
  erasureObjectKey,
  ErasureLog,
  StorageErasureLog
} from '@antasphere/chassis-server/accounts';
import { LocalStorageDriver } from '@antasphere/chassis-server/storage';

/**
 * PRDCT-6525: the erasure record on object storage (`ERASURE_LOG_STORE=storage`).
 * One object per tombstone under `_chassis/erasures/`, the same JSON fields
 * as a line of `erasures.jsonl`; the legacy file is still read, so an instance
 * that switches stores loses no tombstone. Driven here with the local driver.
 */
interface Recorded {
  level: 'warn' | 'error';
  obj: Record<string, unknown>;
  msg: string;
}
function recordingLogger(): {
  logger: ConstructorParameters<typeof StorageErasureLog>[2];
  lines: Recorded[];
} {
  const lines: Recorded[] = [];
  const logger = {
    warn: (obj: Record<string, unknown>, msg: string) => lines.push({ level: 'warn', obj, msg }),
    error: (obj: Record<string, unknown>, msg: string) => lines.push({ level: 'error', obj, msg }),
    info() {},
    debug() {}
  } as unknown as ConstructorParameters<typeof StorageErasureLog>[2];
  return { logger, lines };
}

const KEY = 'unit-test-auth-secret-0123456789abcdef0123456789abcdef';

describe('StorageErasureLog (ERASURE_LOG_STORE=storage)', () => {
  let dir: string;
  let storage: LocalStorageDriver;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'erasure-storage-'));
    storage = new LocalStorageDriver(join(dir, 'storage'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('append stores ONE object per tombstone under the prefix, with the keyed fingerprint and never the address', async () => {
    const { logger } = recordingLogger();
    const log = new StorageErasureLog(storage, dir, logger, KEY);
    await log.append({ id: 'u1', email: 'Alice@Example.com' });
    await log.append({ id: 'u2', email: 'bob@example.com' });

    const keys = await storage.list(ERASURE_OBJECT_PREFIX);
    expect(keys).toHaveLength(2);
    for (const key of keys)
      expect(key).toMatch(/^_chassis\/erasures\/\d{4}-\d{2}-\d{2}T[\d-]+\.\d{3}Z-u[12]\.json$/);
    const first = JSON.parse(
      readFileSync(
        join(
          dir,
          'storage',
          'blobs',
          keys.find((k) => k.endsWith('-u1.json'))!
        ),
        'utf8'
      )
    ) as Record<string, unknown>;
    expect(Object.keys(first).sort()).toEqual(['at', 'emailHash', 'userId']);
    expect(first.userId).toBe('u1');
    expect(first.emailHash).toBe(emailHash('alice@example.com', KEY));
    expect(JSON.stringify(first)).not.toContain('example.com');
    // Nothing went to the data directory's file.
    expect(() => readFileSync(join(dir, 'erasures.jsonl'))).toThrow();
  });

  it('read answers what append stored', async () => {
    const log = new StorageErasureLog(storage, dir, recordingLogger().logger, KEY);
    await log.append({ id: 'u1', email: 'a@example.com' });
    const read = await log.read();
    expect(read).toEqual([
      { userId: 'u1', emailHash: emailHash('a@example.com', KEY), at: expect.any(String) }
    ]);
  });

  it('read merges the legacy erasures.jsonl, so a switch of store loses no tombstone', async () => {
    const { logger } = recordingLogger();
    await new ErasureLog(dir, logger, KEY).append({ id: 'legacy', email: 'old@example.com' });
    const log = new StorageErasureLog(storage, dir, logger, KEY);
    await log.append({ id: 'fresh', email: 'new@example.com' });
    expect((await log.read()).map((t) => t.userId)).toEqual(['legacy', 'fresh']);
  });

  it('a malformed object is skipped, loudly, and the others are still read', async () => {
    const { logger, lines } = recordingLogger();
    const log = new StorageErasureLog(storage, dir, logger, KEY);
    await log.append({ id: 'ok', email: 'ok@example.com' });
    const bad = Buffer.from('{not json');
    await storage.put(`${ERASURE_OBJECT_PREFIX}0000-bad.json`, Readable.from([bad]), {
      contentType: 'application/json',
      sizeBytes: bad.length
    });
    expect((await log.read()).map((t) => t.userId)).toEqual(['ok']);
    expect(lines).toContainEqual({
      level: 'warn',
      obj: { key: `${ERASURE_OBJECT_PREFIX}0000-bad.json` },
      msg: 'erasure tombstone: skipping a malformed object'
    });
  });

  it('replay re-erases a present user, skips an absent one, and reports a refusal with its cause', async () => {
    const log = new StorageErasureLog(storage, dir, recordingLogger().logger, KEY);
    await log.append({ id: 'gone', email: 'gone@example.com' });
    await log.append({ id: 'owner', email: 'owner@example.com' });
    await log.append({ id: 'absent', email: 'absent@example.com' });
    const deleted: string[] = [];
    const boom = new Error('last owner');
    const result = await log.replay(
      async (id) => id !== 'absent',
      async (id) => {
        if (id === 'owner') throw boom;
        deleted.push(id);
      }
    );
    expect(deleted).toEqual(['gone']);
    expect(result.replayed).toEqual(['gone']);
    expect(result.refused).toEqual([{ userId: 'owner', erasedAt: expect.any(String), cause: boom }]);
  });

  it('append is best-effort: a store that refuses logs loudly and never throws', async () => {
    const { logger, lines } = recordingLogger();
    const refusing = {
      put: async () => {
        throw new Error('bucket gone');
      },
      list: async () => []
    } as unknown as LocalStorageDriver;
    const log = new StorageErasureLog(refusing, dir, logger, KEY);
    await expect(log.append({ id: 'u1', email: 'a@example.com' })).resolves.toBeUndefined();
    expect(lines.map((l) => [l.level, l.msg])).toEqual([
      ['error', 'erasure tombstone: could not store — a restore may resurrect this user']
    ]);
  });

  it('refuses at construction a storage driver that cannot list a prefix (a driver written before 2.2.0)', () => {
    const { logger } = recordingLogger();
    const unlisting = { put: async () => undefined } as unknown as LocalStorageDriver;
    expect(() => new StorageErasureLog(unlisting, dir, logger, KEY)).toThrow(
      'ERASURE_LOG_STORE=storage needs a storage driver that can list a prefix'
    );
  });

  it('the object key never collides with a content-addressed blob key and carries no path', () => {
    const key = erasureObjectKey({ userId: '../ws/x', at: '2026-12-16T10:11:12.345Z' });
    expect(key).toBe('_chassis/erasures/2026-12-16T10-11-12.345Z-..%2Fws%2Fx.json');
    expect(key.startsWith('ws/')).toBe(false);
  });
});

describe('LocalStorageDriver.list', () => {
  let dir: string;
  let storage: LocalStorageDriver;
  const put = (key: string) =>
    storage.put(key, Readable.from([Buffer.from('x')]), { contentType: 'text/plain', sizeBytes: 1 });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'storage-list-'));
    storage = new LocalStorageDriver(dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers every key under the prefix, sorted, string-prefix semantics, nothing outside it', async () => {
    await put('_chassis/erasures/b.json');
    await put('_chassis/erasures/a.json');
    await put('_chassis/erasures/deep/c.json');
    await put('_chassis/other.json');
    await put('ws/11111111-1111-1111-1111-111111111111/ab/abcd');
    expect(await storage.list('_chassis/erasures/')).toEqual([
      '_chassis/erasures/a.json',
      '_chassis/erasures/b.json',
      '_chassis/erasures/deep/c.json'
    ]);
    expect(await storage.list('_chassis/erasures/a')).toEqual(['_chassis/erasures/a.json']);
    expect(await storage.list('_chassis/')).toHaveLength(4);
  });

  it('answers an empty list for a prefix nothing is under', async () => {
    expect(await storage.list('_chassis/erasures/')).toEqual([]);
    writeFileSync(join(dir, 'stray'), '');
    expect(await storage.list('nothing/')).toEqual([]);
  });

  it('refuses a prefix that escapes the root', async () => {
    await expect(storage.list('../outside/')).rejects.toThrow('key escapes storage root');
  });
});
