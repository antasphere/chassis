import type { Readable } from 'node:stream';

/**
 * The storage seam. Postgres never holds file bytes; every write goes
 * through a driver. `local` (default) writes under DATA_DIR — valid for
 * single-replica deployments; `s3` covers MinIO self-hosted and AWS/R2/GCS
 * interop in cloud. Presigned-URL methods are deliberately reserved for a
 * later revision (through-app streaming is the v1 contract).
 */
export interface ByteRange {
  /** Inclusive start offset. */
  start: number;
  /** Inclusive end offset. */
  end: number;
}

export interface PutOptions {
  contentType: string;
  sizeBytes: number;
}

export interface HeadResult {
  sizeBytes: number;
}

export interface StorageDriver {
  readonly name: 'local' | 's3';
  put(key: string, data: Readable, opts: PutOptions): Promise<void>;
  getStream(key: string, range?: ByteRange): Promise<Readable>;
  exists(key: string): Promise<boolean>;
  head(key: string): Promise<HeadResult | null>;
  delete(key: string): Promise<void>;
  /**
   * Every key that starts with `prefix`, sorted (PRDCT-6525: the erasure
   * record kept as one object per tombstone). A prefix nothing is under
   * answers an empty list; a transport or permission error propagates.
   * Optional so a driver written before 2.2.0 still satisfies the seam; both
   * chassis drivers have it, and `ERASURE_LOG_STORE=storage` needs it.
   */
  list?(prefix: string): Promise<string[]>;
  /** Boot probe: throw when the backing store is not writable. */
  healthcheck(): Promise<void>;
}

/** What a presigned PUT signs (PRDCT-6525): the exact type, size and SHA-256 of the bytes it accepts. */
export interface PresignPutOptions {
  contentType: string;
  sizeBytes: number;
  /** The SHA-256 of the bytes, base64 (the form S3's `x-amz-checksum-sha256` header carries). */
  sha256Base64: string;
  expiresInSeconds: number;
}

export interface PresignedPut {
  url: string;
  /** Exactly the headers the signature covers (the host aside): the client sends these and no others. */
  headers: Record<string, string>;
}

export interface ChecksumHead {
  sizeBytes: number;
  /** The object's full SHA-256 as the store kept it (base64), or null when it kept none. */
  sha256Base64: string | null;
}

/**
 * The direct-upload capability (`FILES_DIRECT_UPLOAD=true`, PRDCT-6525): a
 * bucket the client can write to with a presigned PUT. The S3 driver has it;
 * the local driver does not (a direct upload needs a bucket).
 */
export interface DirectUploadStorage {
  presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut>;
  /** Size and stored SHA-256 of an object; null when it does not exist. */
  headChecksum(key: string): Promise<ChecksumHead | null>;
  /** Server-side copy; `contentType` replaces the copied object's type when given. */
  copy(from: string, to: string, opts?: { contentType?: string }): Promise<void>;
}

export function supportsDirectUpload(driver: StorageDriver): driver is StorageDriver & DirectUploadStorage {
  const d = driver as Partial<DirectUploadStorage>;
  return (
    typeof d.presignPut === 'function' && typeof d.headChecksum === 'function' && typeof d.copy === 'function'
  );
}

const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * Content-addressed key layout: `ws/<workspaceId>/<ab>/<sha256>`. The sha is
 * validated against a strict hex pattern, so a key can never smuggle path
 * traversal; the two-char shard keeps directories small at the 200GB target.
 */
export function blobKey(workspaceId: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new Error('invalid sha256');
  if (!/^[0-9a-f-]{36}$/.test(workspaceId)) throw new Error('invalid workspace id');
  return `ws/${workspaceId}/${sha256.slice(0, 2)}/${sha256}`;
}
