import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { OpenAPIHono } from '@hono/zod-openapi';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { defineChassisContract, type Principal } from '@antasphere/chassis-contract';
import { defineChassisRoutes } from '@antasphere/chassis-contract/routes';
import { registerFileRoutes } from '@antasphere/chassis-server/api';
import {
  createDirectUploadTokens,
  DirectUploadError,
  DirectUploadService,
  FileTooLargeError,
  type DirectUploadClaims,
  type DirectUploadCompletions,
  type FileService
} from '@antasphere/chassis-server/files';
import type { PlatformRegistry } from '@antasphere/chassis-server/platform';
import type { ChecksumHead, DirectUploadStorage, StorageDriver } from '@antasphere/chassis-server/storage';
import { THINGS_COPY, THINGS_IDENTITY, THINGS_ROUTES_COPY } from '../host/identity.js';

/**
 * PRDCT-6525, direct uploads: the stateless completion token, the start's
 * size cap, the completion's checks (token, person, workspace, object size,
 * checksum) with the staging object removed in every outcome after the HEAD,
 * and the routes answering 404 while the switch is off.
 */

const SECRET = 'unit-test-auth-secret-0123456789abcdef0123456789abcdef';
const WORKSPACE = '11111111-2222-3333-4444-555555555555';
const OTHER_WORKSPACE = '66666666-2222-3333-4444-555555555555';
const BYTES = Buffer.from('direct upload bytes');
const SHA = createHash('sha256').update(BYTES).digest('hex');
const SHA_B64 = Buffer.from(SHA, 'hex').toString('base64');
const silent = pino({ level: 'silent' });

function claims(over: Partial<DirectUploadClaims> = {}): DirectUploadClaims {
  return {
    workspaceId: WORKSPACE,
    userId: 'u1',
    stagingKey: `uploads/${WORKSPACE}/abc`,
    sha256: SHA,
    sizeBytes: BYTES.length,
    contentType: 'text/plain',
    originalName: 'a.txt',
    exp: 2_000_000,
    ...over
  };
}

describe('direct upload token', () => {
  const at = (ms: number) => createDirectUploadTokens(SECRET, () => ms);

  it('round-trips its claims', () => {
    const tokens = at(1_000_000);
    expect(tokens.verify(tokens.sign(claims()))).toEqual({ ok: true, claims: claims() });
  });

  it('refuses an expired token (at and after exp)', () => {
    const token = at(0).sign(claims({ exp: 2_000_000 }));
    expect(at(1_999_999).verify(token).ok).toBe(true);
    expect(at(2_000_000).verify(token)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a tampered payload, a tampered signature, and a token of another instance', () => {
    const tokens = at(1_000_000);
    const token = tokens.sign(claims());
    const [payload, mac] = token.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...claims(), sizeBytes: 1 })).toString('base64url');
    expect(tokens.verify(`${forged}.${mac}`)).toEqual({ ok: false, reason: 'signature' });
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
    expect(tokens.verify(`${payload}.${flipped}`)).toEqual({ ok: false, reason: 'signature' });
    const other = createDirectUploadTokens(
      'another-secret-0123456789abcdef0123456789abcdef',
      () => 1_000_000
    );
    expect(other.verify(token)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a malformed token', () => {
    const tokens = at(1_000_000);
    for (const bad of ['', 'abc', 'a.b.c', 'a+b.c', '.']) {
      expect(tokens.verify(bad)).toEqual({ ok: false, reason: 'malformed' });
    }
  });
});

interface FakeBucket {
  storage: StorageDriver & DirectUploadStorage;
  deleted: string[];
  setHead: (head: ChecksumHead | null) => void;
  setBytes: (bytes: Buffer) => void;
}

function fakeBucket(): FakeBucket {
  let head: ChecksumHead | null = { sizeBytes: BYTES.length, sha256Base64: SHA_B64 };
  let bytes: Buffer = BYTES;
  const deleted: string[] = [];
  const storage = {
    name: 's3',
    presignPut: async (key: string) => ({
      url: `https://bucket.example/${key}?X-Amz-Signature=x`,
      headers: { 'content-type': 'text/plain' }
    }),
    headChecksum: async () => head,
    getStream: async () => Readable.from([bytes]),
    delete: async (key: string) => {
      deleted.push(key);
    },
    copy: async () => {}
  } as unknown as StorageDriver & DirectUploadStorage;
  return {
    storage,
    deleted,
    setHead: (h) => {
      head = h;
    },
    setBytes: (b) => {
      bytes = b;
    }
  };
}

/** The completions record in memory: the Postgres one's contract. */
function memoryCompletions(): DirectUploadCompletions & { held: Map<string, number> } {
  const held = new Map<string, number>();
  return {
    held,
    claim: async (key, exp) => {
      if (held.has(key)) return false;
      held.set(key, exp);
      return true;
    },
    release: async (key) => void held.delete(key)
  };
}

function service(bucket: FakeBucket, now = 1_000_000, record?: (opts: unknown) => Promise<unknown>) {
  const completions = memoryCompletions();
  const recorded: unknown[] = [];
  const files = {
    recordDirect:
      record ??
      (async (opts: unknown) => {
        recorded.push(opts);
        return { file: { id: 'f1' }, deduplicated: false };
      })
  } as unknown as FileService;
  const tokens = createDirectUploadTokens(SECRET, () => now);
  return {
    svc: new DirectUploadService(files, bucket.storage, tokens, completions, silent, () => now),
    tokens,
    completions,
    recorded
  };
}

const START = {
  workspaceId: WORKSPACE,
  userId: 'u1',
  originalName: 'a.txt',
  contentType: 'text/plain',
  sizeBytes: BYTES.length,
  sha256: SHA,
  maxBytes: 1024
};

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DirectUploadError) return e.code;
    throw e;
  }
  throw new Error('expected a refusal');
}

describe('DirectUploadService', () => {
  it('start refuses a size over the cap before presigning anything', async () => {
    const bucket = fakeBucket();
    const { svc } = service(bucket);
    await expect(svc.start({ ...START, sizeBytes: 1025 })).rejects.toBeInstanceOf(FileTooLargeError);
    await expect(svc.start({ ...START, sizeBytes: 1024 })).resolves.toMatchObject({ method: 'PUT' });
  });

  it('start answers the presigned PUT, a 15-minute expiry and a token naming a staging key of the workspace', async () => {
    const bucket = fakeBucket();
    const { svc, tokens } = service(bucket);
    const started = await svc.start(START);
    expect(started.expiresAt).toBe(new Date(1_000_000 + 15 * 60 * 1000).toISOString());
    const verdict = tokens.verify(started.token);
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.claims.stagingKey).toMatch(new RegExp(`^uploads/${WORKSPACE}/[0-9a-f-]{36}$`));
    expect(verdict.claims).toMatchObject({ userId: 'u1', sha256: SHA, sizeBytes: BYTES.length });
  });

  it('complete refuses another person, another workspace, and an expired token, touching nothing', async () => {
    const bucket = fakeBucket();
    const { svc } = service(bucket);
    const { token } = await svc.start(START);
    expect(await refusal(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u2' }))).toBe(
      'invalid_token'
    );
    expect(await refusal(svc.complete({ token, workspaceId: OTHER_WORKSPACE, userId: 'u1' }))).toBe(
      'invalid_token'
    );
    const later = service(bucket, 1_000_000 + 15 * 60 * 1000).svc;
    expect(await refusal(later.complete({ token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'invalid_token'
    );
    expect(bucket.deleted).toEqual([]);
  });

  it('complete answers upload_incomplete when nothing was put', async () => {
    const bucket = fakeBucket();
    bucket.setHead(null);
    const { svc, recorded } = service(bucket);
    const { token } = await svc.start(START);
    expect(await refusal(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'upload_incomplete'
    );
    expect(recorded).toEqual([]);
  });

  it('complete refuses a size or a stored checksum that does not match, and removes the staging object', async () => {
    const bucket = fakeBucket();
    const { svc, recorded } = service(bucket);
    const first = await svc.start(START);
    bucket.setHead({ sizeBytes: BYTES.length + 1, sha256Base64: SHA_B64 });
    expect(await refusal(svc.complete({ token: first.token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'upload_incomplete'
    );
    const second = await svc.start(START);
    bucket.setHead({ sizeBytes: BYTES.length, sha256Base64: Buffer.alloc(32).toString('base64') });
    expect(await refusal(svc.complete({ token: second.token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'upload_incomplete'
    );
    expect(recorded).toEqual([]);
    expect(bucket.deleted).toHaveLength(2);
  });

  it('with no stored checksum, complete re-reads and hashes the bytes: other bytes are refused, the right ones recorded', async () => {
    const bucket = fakeBucket();
    bucket.setHead({ sizeBytes: BYTES.length, sha256Base64: null });
    const { svc, recorded } = service(bucket);
    const bad = await svc.start(START);
    bucket.setBytes(Buffer.alloc(BYTES.length, 0x41));
    expect(await refusal(svc.complete({ token: bad.token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'upload_incomplete'
    );
    expect(recorded).toEqual([]);
    bucket.setBytes(Buffer.concat([BYTES, Buffer.from('x')]));
    const long = await svc.start(START);
    expect(await refusal(svc.complete({ token: long.token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'upload_incomplete'
    );
    bucket.setBytes(BYTES);
    const good = await svc.start(START);
    await svc.complete({ token: good.token, workspaceId: WORKSPACE, userId: 'u1' });
    expect(recorded).toHaveLength(1);
    expect(bucket.deleted).toHaveLength(3);
  });

  it('complete records the checked bytes through the streamed tail, then removes the staging object', async () => {
    const bucket = fakeBucket();
    const { svc, recorded, tokens } = service(bucket);
    const { token } = await svc.start(START);
    const stagingKey = (tokens.verify(token) as { ok: true; claims: DirectUploadClaims }).claims.stagingKey;
    const done = await svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' });
    expect(done).toMatchObject({ file: { id: 'f1' }, deduplicated: false });
    expect(recorded).toEqual([
      {
        workspaceId: WORKSPACE,
        createdBy: 'u1',
        originalName: 'a.txt',
        contentType: 'text/plain',
        sha256: SHA,
        sizeBytes: BYTES.length,
        stagingKey,
        direct: bucket.storage
      }
    ]);
    expect(bucket.deleted).toEqual([stagingKey]);
  });
});

describe('one recorded upload per token', () => {
  it('a second completion of a recorded upload is refused, even after a second PUT of the same bytes', async () => {
    const bucket = fakeBucket();
    const { svc, recorded } = service(bucket);
    const { token } = await svc.start(START);
    await svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' });
    // The presigned PUT is good for fifteen minutes: the object is back.
    bucket.setHead({ sizeBytes: BYTES.length, sha256Base64: SHA_B64 });
    expect(await refusal(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'invalid_token'
    );
    expect(recorded).toHaveLength(1);
  });

  it('a completion that recorded nothing gives the claim back: the client may PUT and complete again', async () => {
    const bucket = fakeBucket();
    bucket.setHead(null);
    const { svc, recorded, completions } = service(bucket);
    const { token } = await svc.start(START);
    expect(await refusal(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'upload_incomplete'
    );
    expect(completions.held.size).toBe(0);
    bucket.setHead({ sizeBytes: BYTES.length, sha256Base64: SHA_B64 });
    await svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' });
    expect(recorded).toHaveLength(1);
    expect(completions.held.size).toBe(1);
  });

  it('a record that failed half-way keeps the claim: a replay cannot record and meter it again', async () => {
    const bucket = fakeBucket();
    const { svc, completions } = service(bucket, 1_000_000, async () => {
      throw new Error('the record failed after its row');
    });
    const { token } = await svc.start(START);
    await expect(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' })).rejects.toThrow(/half|row/);
    expect(completions.held.size).toBe(1);
    expect(await refusal(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u1' }))).toBe(
      'invalid_token'
    );
  });

  it('a token refused before the claim (another person) claims nothing', async () => {
    const bucket = fakeBucket();
    const { svc, completions } = service(bucket);
    const { token } = await svc.start(START);
    expect(await refusal(svc.complete({ token, workspaceId: WORKSPACE, userId: 'u2' }))).toBe(
      'invalid_token'
    );
    expect(completions.held.size).toBe(0);
  });
});

describe('the direct-upload routes', () => {
  const { fileDeleteRoute } = defineChassisRoutes(
    defineChassisContract({ scopes: [THINGS_IDENTITY.scopes.read] }),
    THINGS_IDENTITY,
    THINGS_ROUTES_COPY
  );
  const principal = {
    userId: 'u1',
    workspaceId: WORKSPACE,
    role: 'owner',
    origin: 'member',
    via: 'session',
    scopes: null
  } as unknown as Principal;

  function app(directUploads?: DirectUploadService): OpenAPIHono {
    const api = new OpenAPIHono();
    api.use('*', async (c, next) => {
      c.set('principal', principal);
      return next();
    });
    registerFileRoutes(api, {
      service: {} as FileService,
      storage: fakeBucket().storage,
      registry: { events: { emit() {} } } as unknown as PlatformRegistry,
      env: { MAX_FILE_SIZE_MB: 1 },
      logger: silent,
      blobReadScope: () => undefined,
      blobInUse: async () => false,
      fileDeleteRoute,
      fileInUse: THINGS_COPY.fileInUse,
      ...(directUploads ? { directUploads } : {})
    });
    return api;
  }
  const post = (api: OpenAPIHono, path: string, body: unknown) =>
    api.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  const startBody = {
    originalName: 'a.txt',
    contentType: 'text/plain',
    sizeBytes: BYTES.length,
    sha256: SHA
  };

  it('answer 404 direct_upload_unavailable while the switch is off', async () => {
    const api = app();
    for (const [path, body] of [
      ['/files/direct-uploads', startBody],
      ['/files/direct-uploads/complete', { token: 'x.y' }]
    ] as const) {
      const res = await post(api, path, body);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'direct_upload_unavailable'
      );
    }
  });

  it('start answers 413 file_too_large over MAX_FILE_SIZE_MB, 201 at it', async () => {
    const api = app(service(fakeBucket()).svc);
    const over = await post(api, '/files/direct-uploads', { ...startBody, sizeBytes: 1024 * 1024 + 1 });
    expect(over.status).toBe(413);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe('file_too_large');
    const at = await post(api, '/files/direct-uploads', { ...startBody, sizeBytes: 1024 * 1024 });
    expect(at.status).toBe(201);
  });

  it('start validates its body: an upper-case or short sha256, a zero size, a type that is not a media type', async () => {
    const api = app(service(fakeBucket()).svc);
    for (const bad of [
      { ...startBody, sha256: SHA.toUpperCase() },
      { ...startBody, sha256: 'ab' },
      { ...startBody, sizeBytes: 0 },
      { ...startBody, contentType: 'not a type' }
    ]) {
      expect((await post(api, '/files/direct-uploads', bad)).status).toBe(400);
    }
  });

  it('complete maps a refusal to 400 with its code', async () => {
    const api = app(service(fakeBucket()).svc);
    const res = await post(api, '/files/direct-uploads/complete', { token: 'x.y' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_token');
  });
});
