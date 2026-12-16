import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import type {
  ByteRange,
  ChecksumHead,
  DirectUploadStorage,
  HeadResult,
  PresignedPut,
  PresignPutOptions,
  PutOptions,
  StorageDriver
} from './driver.js';

/** The headers a direct upload's PUT signs, in the canonical (lowercase) spelling. */
const DIRECT_PUT_HEADERS = ['content-length', 'content-type', 'x-amz-checksum-sha256'] as const;

/** A missing object — the only S3 error head()/exists() treats as "absent". */
function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

export interface S3DriverConfig {
  bucket: string;
  region: string;
  endpoint?: string | undefined;
  accessKeyId: string;
  secretAccessKey: string;
  /** Required for MinIO and most S3-compatibles. */
  forcePathStyle: boolean;
}

/**
 * S3-compatible driver: MinIO self-hosted, AWS S3, Cloudflare R2 (and any
 * endpoint speaking the S3 API). Multi-replica safe — this is the Profile B
 * storage driver.
 */
export class S3StorageDriver implements StorageDriver, DirectUploadStorage {
  readonly name = 's3' as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3DriverConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
      }
    });
  }

  async put(key: string, data: Readable, opts: PutOptions): Promise<void> {
    // lib-storage handles multipart for large bodies and backpressure.
    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentType: opts.contentType,
        ContentLength: opts.sizeBytes
      }
    });
    await upload.done();
  }

  async getStream(key: string, range?: ByteRange): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {})
      })
    );
    if (!res.Body) throw new Error('empty S3 response body');
    return res.Body as Readable;
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async head(key: string): Promise<HeadResult | null> {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { sizeBytes: res.ContentLength ?? 0 };
    } catch (err) {
      // Only a genuine miss is `null`. A transport/permission error must
      // propagate — swallowing it made a broken bucket look like an empty one,
      // and exists() (upload dedup) would then re-put or 400 misleadingly.
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    // S3 DeleteObject is idempotent (no error on a missing key); a real
    // failure propagates and the caller decides whether it is fatal.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(token ? { ContinuationToken: token } : {})
        })
      );
      for (const object of res.Contents ?? []) {
        if (object.Key !== undefined) out.push(object.Key);
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out.sort();
  }

  /**
   * A presigned PUT that signs the type, the exact size and the SHA-256
   * checksum (PRDCT-6525): the store refuses a body of another size (the
   * signed `Content-Length`) or other bytes (the signed
   * `x-amz-checksum-sha256`, kept a HEADER, never hoisted into the query, so
   * the store checks it against the body). The answered headers are read back
   * from the URL's `X-Amz-SignedHeaders`: exactly what the signature covers.
   */
  async presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut> {
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: opts.contentType,
        ContentLength: opts.sizeBytes,
        ChecksumSHA256: opts.sha256Base64
      }),
      {
        expiresIn: opts.expiresInSeconds,
        signableHeaders: new Set(DIRECT_PUT_HEADERS),
        unhoistableHeaders: new Set(['x-amz-checksum-sha256'])
      }
    );
    const values: Record<string, string> = {
      'content-length': String(opts.sizeBytes),
      'content-type': opts.contentType,
      'x-amz-checksum-sha256': opts.sha256Base64
    };
    const signed = (new URL(url).searchParams.get('X-Amz-SignedHeaders') ?? '').split(';').filter(Boolean);
    const headers: Record<string, string> = {};
    for (const name of signed) {
      if (name === 'host') continue;
      const value = values[name];
      // A header the signature covers that this method did not set (an SDK
      // change adding one) would make every PUT fail: refuse loudly here.
      if (value === undefined) throw new Error(`presigned PUT signs an unexpected header: ${name}`);
      headers[name] = value;
    }
    for (const name of DIRECT_PUT_HEADERS) {
      if (!(name in headers)) throw new Error(`presigned PUT does not sign ${name}`);
    }
    return { url, headers };
  }

  async headChecksum(key: string): Promise<ChecksumHead | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key, ChecksumMode: 'ENABLED' })
      );
      // A composite checksum (a multipart object: `<b64>-<parts>`) is not the
      // SHA-256 of the bytes: read as "kept none", the caller re-hashes.
      const sum = res.ChecksumSHA256;
      const whole = sum && !sum.includes('-') && res.ChecksumType !== 'COMPOSITE' ? sum : null;
      return { sizeBytes: res.ContentLength ?? 0, sha256Base64: whole };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async copy(from: string, to: string, opts: { contentType?: string } = {}): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: to,
        CopySource: `${this.bucket}/${from.split('/').map(encodeURIComponent).join('/')}`,
        ...(opts.contentType ? { MetadataDirective: 'REPLACE', ContentType: opts.contentType } : {})
      })
    );
  }

  async healthcheck(): Promise<void> {
    const probe = `.healthcheck/${randomUUID()}`;
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: probe, Body: 'ok', ContentLength: 2 })
    );
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: probe }));
  }
}
