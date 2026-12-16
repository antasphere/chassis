import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { createStorageDriver, supportsDirectUpload } from '@antasphere/chassis-server/storage';
import { createDirectUploadTokens } from '@antasphere/chassis-server/files';
import { Readable } from 'node:stream';
import {
  createDatabase,
  createTestApp,
  extractCookie,
  readJson,
  SETUP_TOKEN,
  startPostgres,
  type TestApp
} from '../integration/helpers.js';

/**
 * Direct uploads against a real S3 server (PRDCT-6525, `FILES_DIRECT_UPLOAD=true`).
 * Not part of the shared suite (`test/integration`, which every tool runs
 * against its own host): only this package needs a bucket to prove them.
 *
 * MinIO: the same pinned image as the suite's s3 driver case
 * (`test/integration/files.test.ts`), Bitnami's frozen legacy build, pinned on
 * its digest.
 */
const MINIO_IMAGE =
  'bitnamilegacy/minio:2025.7.23-debian-12-r5@sha256:6dabb4a2088c9a79908de3bc05f4586c23ad2182c8908e7e3acbf61c1467fb20';
const BUCKET = 'chassis-direct';
const OWNER = { email: 'owner@direct.test', name: 'Direct Owner', password: 'direct-owner-password-1' };

interface Started {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
  token: string;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let pg: StartedPostgreSqlContainer;
let minio: StartedTestContainer;
let app: TestApp;
let cookie: string;

const post = (path: string, body: unknown) =>
  app.app.request(`/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body)
  });

async function start(name: string, bytes: Buffer, contentType = 'text/plain'): Promise<Started> {
  const res = await post('/files/direct-uploads', {
    originalName: name,
    contentType,
    sizeBytes: bytes.length,
    sha256: sha256(bytes)
  });
  expect(res.status).toBe(201);
  return (await readJson(res)) as Started;
}

/** The PUT the client makes: to the bucket, with exactly the answered headers. */
const put = (started: Started, body: Buffer, headers: Record<string, string> = started.headers) =>
  fetch(started.url, { method: started.method, headers, body });

const complete = (token: string) => post('/files/direct-uploads/complete', { token });

/** Every staging object left in the bucket. */
const staging = () => createStorageDriver(app.env).list!('uploads/');

beforeAll(async () => {
  pg = await startPostgres();
  minio = await new GenericContainer(MINIO_IMAGE)
    .withEnvironment({ MINIO_ROOT_USER: 'minioadmin', MINIO_ROOT_PASSWORD: 'minioadmin' })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp('/minio/health/ready', 9000))
    .start();
  const endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
  await new S3Client({
    region: 'us-east-1',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' }
  }).send(new CreateBucketCommand({ Bucket: BUCKET }));

  app = await createTestApp(await createDatabase(pg, 'files_direct'), {
    STORAGE_DRIVER: 's3',
    S3_BUCKET: BUCKET,
    S3_REGION: 'us-east-1',
    S3_ENDPOINT: endpoint,
    S3_ACCESS_KEY_ID: 'minioadmin',
    S3_SECRET_ACCESS_KEY: 'minioadmin',
    S3_FORCE_PATH_STYLE: 'true',
    FILES_DIRECT_UPLOAD: 'true',
    MAX_FILE_SIZE_MB: '1'
  });
  const setup = await app.app.request('/api/v1/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ setupToken: SETUP_TOKEN, instanceName: 'Direct', owner: OWNER })
  });
  expect(setup.status).toBe(201);
  cookie = extractCookie(
    await app.app.request('/api/v1/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: OWNER.email, password: OWNER.password })
    })
  );
}, 240_000);

afterAll(async () => {
  await app?.stop();
  await minio?.stop();
  await pg?.stop();
});

describe('direct uploads through MinIO', () => {
  const BYTES = Buffer.from('Direct to the bucket: the server never sees these bytes.');

  it('the whole path: start, PUT with the signed headers, complete; the file is listed and served', async () => {
    const started = await start('direct.txt', BYTES);
    expect(started.method).toBe('PUT');
    // The signature covers the type, the size and the checksum, and the
    // client is handed exactly those headers.
    const signed = new URL(started.url).searchParams.get('X-Amz-SignedHeaders');
    expect(signed).toBe('content-length;content-type;host;x-amz-checksum-sha256');
    expect(started.headers).toEqual({
      'content-length': String(BYTES.length),
      'content-type': 'text/plain',
      'x-amz-checksum-sha256': Buffer.from(sha256(BYTES), 'hex').toString('base64')
    });
    expect(new URL(started.url).pathname).toMatch(
      /^\/chassis-direct\/uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/
    );
    expect(Date.parse(started.expiresAt) - Date.now()).toBeGreaterThan(14 * 60 * 1000);

    const sent = await put(started, BYTES);
    expect(sent.status).toBe(200);
    // MinIO keeps the SHA-256 the PUT carried: the completion compares it
    // (the re-hash path is the case below).
    const driver = createStorageDriver(app.env);
    if (!supportsDirectUpload(driver)) throw new Error('the s3 driver takes direct uploads');
    const stagingKey = decodeURIComponent(new URL(started.url).pathname).replace(`/${BUCKET}/`, '');
    expect(await driver.headChecksum(stagingKey)).toEqual({
      sizeBytes: BYTES.length,
      sha256Base64: started.headers['x-amz-checksum-sha256']
    });

    const done = await complete(started.token);
    expect(done.status).toBe(201);
    const { file, deduplicated } = (await readJson(done)) as {
      file: { id: string; sha256: string; sizeBytes: number; contentType: string; originalName: string };
      deduplicated: boolean;
    };
    expect(deduplicated).toBe(false);
    expect(file).toMatchObject({
      sha256: sha256(BYTES),
      sizeBytes: BYTES.length,
      contentType: 'text/plain',
      originalName: 'direct.txt'
    });

    const list = await app.app.request('/api/v1/files', { headers: { cookie } });
    expect(((await readJson(list)) as { files: Array<{ id: string }> }).files.map((f) => f.id)).toContain(
      file.id
    );
    const content = await app.app.request(`/api/v1/files/${file.id}/content`, { headers: { cookie } });
    expect(content.status).toBe(200);
    expect(Buffer.from(await content.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(content.headers.get('content-type')).toMatch(/^text\/plain/);

    // The streamed route's audit row, marked direct.
    const audit = await app.db.pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE action = 'file.upload' AND resource_id = $1`,
      [file.id]
    );
    expect(audit.rows).toEqual([
      { metadata: { name: 'direct.txt', sizeBytes: BYTES.length, deduplicated: false, direct: true } }
    ]);
    expect(await staging()).toEqual([]);
  });

  it('a PUT of other bytes of the same size is refused BY THE BUCKET (the checksum is signed)', async () => {
    const started = await start('other.txt', BYTES);
    const other = Buffer.alloc(BYTES.length, 0x41);
    const sent = await put(started, other);
    expect(sent.status).toBeGreaterThanOrEqual(400);
    // MinIO answers 400 XAmzContentChecksumMismatch.
    expect(await sent.text()).toMatch(/XAmzContentChecksumMismatch|BadDigest/);
    expect(await staging()).toEqual([]);
    const done = await complete(started.token);
    expect(done.status).toBe(400);
    expect(((await readJson(done)) as { error: { code: string } }).error.code).toBe('upload_incomplete');
  });

  it('a PUT of a different size is refused by the bucket (the size is signed)', async () => {
    const started = await start('short.txt', BYTES);
    const shorter = BYTES.subarray(0, BYTES.length - 1);
    // The client's own length for the body it really sends: the signed one no longer matches.
    const { 'content-length': _signed, ...rest } = started.headers;
    const sent = await put(started, shorter, rest);
    expect(sent.status).toBe(403);
    expect(await sent.text()).toMatch(/SignatureDoesNotMatch/);
    expect(await staging()).toEqual([]);
  });

  it('complete without a PUT answers upload_incomplete', async () => {
    const started = await start('never.txt', BYTES);
    const done = await complete(started.token);
    expect(done.status).toBe(400);
    expect(((await readJson(done)) as { error: { code: string } }).error.code).toBe('upload_incomplete');
  });

  it('a second upload of the same bytes answers deduplicated and leaves no staging object', async () => {
    const started = await start('again.txt', BYTES);
    expect((await put(started, BYTES)).status).toBe(200);
    expect(await staging()).toHaveLength(1);
    const done = await complete(started.token);
    expect(done.status).toBe(201);
    expect(((await readJson(done)) as { deduplicated: boolean }).deduplicated).toBe(true);
    expect(await staging()).toEqual([]);
  });

  it('a refusal after the object was found removes it too (a token of another workspace is refused before)', async () => {
    const started = await start('tampered.txt', BYTES);
    expect((await put(started, BYTES)).status).toBe(200);
    const [payload, mac] = started.token.split('.') as [string, string];
    const done = await complete(`${payload}.${mac.slice(0, -2)}AA`);
    expect(done.status).toBe(400);
    expect(((await readJson(done)) as { error: { code: string } }).error.code).toBe('invalid_token');
    // A refused token never reaches the object: it waits for the lifecycle rule
    // or for the right token, which still completes it.
    expect(await staging()).toHaveLength(1);
    expect((await complete(started.token)).status).toBe(201);
    expect(await staging()).toEqual([]);
  });

  it('an object the store kept no SHA-256 for is re-read and hashed: other bytes refused, the right ones recorded', async () => {
    // What a store that does not keep the checksum leaves: an object put
    // without one (the driver's own put sends none), under a staging key, and
    // a token the instance signed for it.
    const driver = createStorageDriver(app.env);
    if (!supportsDirectUpload(driver)) throw new Error('the s3 driver takes direct uploads');
    const tokens = createDirectUploadTokens(app.authSecret);
    const ws = await app.db.pool.query<{ id: string }>(`SELECT id FROM workspaces LIMIT 1`);
    const me = await app.db.pool.query<{ id: string }>(`SELECT id FROM "user" WHERE email = $1`, [
      OWNER.email
    ]);
    const tokenFor = async (key: string, stored: Buffer, announced: Buffer) => {
      await driver.put(key, Readable.from([stored]), { contentType: 'text/plain', sizeBytes: stored.length });
      expect((await driver.headChecksum(key))?.sha256Base64).toBeNull();
      return tokens.sign({
        workspaceId: ws.rows[0]!.id,
        userId: me.rows[0]!.id,
        stagingKey: key,
        sha256: sha256(announced),
        sizeBytes: announced.length,
        contentType: 'text/plain',
        originalName: 'rehash.txt',
        exp: Date.now() + 60_000
      });
    };
    const fresh = Buffer.from('bytes only a re-hash can check');
    const wrong = await tokenFor(
      `uploads/${ws.rows[0]!.id}/rehash-wrong`,
      Buffer.alloc(fresh.length, 0x42),
      fresh
    );
    const refused = await complete(wrong);
    expect(refused.status).toBe(400);
    expect(((await readJson(refused)) as { error: { code: string } }).error.code).toBe('upload_incomplete');
    expect(await staging()).toEqual([]);

    const right = await tokenFor(`uploads/${ws.rows[0]!.id}/rehash-right`, fresh, fresh);
    const done = await complete(right);
    expect(done.status).toBe(201);
    expect(((await readJson(done)) as { file: { sha256: string } }).file.sha256).toBe(sha256(fresh));
    expect(await staging()).toEqual([]);
  });

  it('the start refuses a size over MAX_FILE_SIZE_MB with 413 before anything is presigned', async () => {
    const res = await post('/files/direct-uploads', {
      originalName: 'big.bin',
      contentType: 'application/octet-stream',
      sizeBytes: 1024 * 1024 + 1,
      sha256: 'a'.repeat(64)
    });
    expect(res.status).toBe(413);
    // The streamed route's gate answers, judging the announced size as its
    // Content-Length: the plan limit is the upload's, whichever way it comes
    // (api/direct-upload-gates.ts). The handler's own cap would say
    // file_too_large.
    expect(((await readJson(res)) as { error: { code: string } }).error.code).toBe('entitlement_denied');
    expect(await staging()).toEqual([]);
  });

  it("discovery says the direct upload is on, and the dashboard may send to the bucket's origin alone", async () => {
    const info = (await readJson(await app.app.request('/api/v1/instance'))) as {
      features: Record<string, boolean>;
    };
    expect(info.features).toEqual({ mcp: true, oauth: true, files: true, directUpload: true });
    const csp = (await app.app.request('/')).headers.get('content-security-policy') ?? '';
    const endpoint = new URL(String(app.env.S3_ENDPOINT)).origin;
    expect(csp.split('; ').filter((d) => d.startsWith('connect-src'))).toEqual([
      `connect-src 'self' ${endpoint}`
    ]);
    // The origin a start answers is that one, exactly.
    const started = await start('origin.txt', Buffer.from('origin'));
    expect(new URL(started.url).origin).toBe(endpoint);
  });

  it('the two routes keep the 1 MiB JSON cap: a larger body is refused before any handler', async () => {
    // The streamed upload's own cap is MAX_FILE_SIZE_MB; these routes carry
    // a token or a name, never bytes.
    const huge = 'x'.repeat(1024 * 1024 + 1);
    for (const path of ['/files/direct-uploads', '/files/direct-uploads/complete']) {
      const res = await post(path, { originalName: huge, token: huge });
      expect(res.status).toBe(413);
      expect(((await readJson(res)) as { error: { code: string } }).error.code).toBe('payload_too_large');
    }
  });

  it('one token records one upload: a second PUT of the same bytes and a second completion are refused', async () => {
    const bytes = Buffer.from('One token, one recorded upload, however many PUTs.');
    const started = await start('once.txt', bytes);
    expect((await put(started, bytes)).status).toBe(200);
    const first = await complete(started.token);
    expect(first.status).toBe(201);
    const { file } = (await readJson(first)) as { file: { id: string } };

    // The presigned PUT stays good for its fifteen minutes.
    expect((await put(started, bytes)).status).toBe(200);
    const second = await complete(started.token);
    expect(second.status).toBe(400);
    expect(((await readJson(second)) as { error: { code: string } }).error.code).toBe('invalid_token');

    const audit = await app.db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'file.upload' AND resource_id = $1`,
      [file.id]
    );
    expect(audit.rows[0]!.n).toBe(1);
    // A refused replay leaves what the second PUT staged to the bucket's
    // lifecycle rule on uploads/: removing it here could pull the object from
    // under a first completion still running on another instance.
    const left = await staging();
    expect(left).toHaveLength(1);
    await createStorageDriver(app.env).delete(left[0]!);
  });
});

describe('the switch', () => {
  it('off on an S3 instance: both routes answer 404 direct_upload_unavailable', async () => {
    const off = await createTestApp(await createDatabase(pg, 'files_direct_off'), {
      ...Object.fromEntries(
        [
          'STORAGE_DRIVER',
          'S3_BUCKET',
          'S3_REGION',
          'S3_ENDPOINT',
          'S3_ACCESS_KEY_ID',
          'S3_SECRET_ACCESS_KEY',
          'S3_FORCE_PATH_STYLE'
        ].map((k) => [k, String(app.env[k as keyof typeof app.env])])
      ),
      MAX_FILE_SIZE_MB: '1'
    });
    try {
      const setup = await off.app.request('/api/v1/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ setupToken: SETUP_TOKEN, instanceName: 'Off', owner: OWNER })
      });
      expect(setup.status).toBe(201);
      const offCookie = extractCookie(
        await off.app.request('/api/v1/auth/sign-in/email', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: OWNER.email, password: OWNER.password })
        })
      );
      const call = (path: string, body: unknown) =>
        off.app.request(`/api/v1${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: offCookie },
          body: JSON.stringify(body)
        });
      // Discovery and the dashboard's policy are what they were before 2.2.0.
      const info = (await readJson(await off.app.request('/api/v1/instance'))) as {
        features: Record<string, boolean>;
      };
      expect(info.features).toEqual({ mcp: true, oauth: true, files: true });
      const offCsp = (await off.app.request('/')).headers.get('content-security-policy');
      const onCsp = (await app.app.request('/')).headers.get('content-security-policy');
      expect(offCsp).toContain("connect-src 'self';");
      expect(offCsp).toBe(onCsp!.replace(` ${new URL(String(app.env.S3_ENDPOINT)).origin}`, ''));
      const bytes = Buffer.from('switch off');
      for (const res of [
        await call('/files/direct-uploads', {
          originalName: 'off.txt',
          contentType: 'text/plain',
          sizeBytes: bytes.length,
          sha256: sha256(bytes)
        }),
        await call('/files/direct-uploads/complete', { token: 'x.y' })
      ]) {
        expect(res.status).toBe(404);
        expect(((await readJson(res)) as { error: { code: string } }).error.code).toBe(
          'direct_upload_unavailable'
        );
      }
    } finally {
      await off.stop();
    }
  });
});
