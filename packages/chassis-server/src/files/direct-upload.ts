import { createHash, randomUUID } from 'node:crypto';
import type { FileRow } from '@antasphere/chassis-db';
import type { Logger } from '../logger.js';
import type { DirectUploadStorage, StorageDriver } from '../storage/driver.js';
import type { DirectUploadClaims, DirectUploadTokens } from './direct-upload-token.js';
import type { FileService } from './service.js';
import { FileTooLargeError } from './spool.js';

/** How long the presigned PUT and its completion token live. */
export const DIRECT_UPLOAD_TTL_SECONDS = 15 * 60;

/** Where the bytes wait for the completion: never a content address (`ws/…`), and one lifecycle rule clears it. */
export const DIRECT_UPLOAD_STAGING_PREFIX = 'uploads/';

export type DirectUploadErrorCode = 'upload_incomplete' | 'invalid_token';

export class DirectUploadError extends Error {
  constructor(
    public readonly code: DirectUploadErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'DirectUploadError';
  }
}

export interface DirectUploadStarted {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
  token: string;
}

/**
 * Direct uploads (`FILES_DIRECT_UPLOAD=true`, PRDCT-6525): the client sends
 * the bytes straight to the bucket with a presigned PUT that signs their
 * type, exact size and SHA-256, then hands the token back; the server checks
 * the object and records it through the streamed upload's own tail
 * (`FileService.recordDirect`).
 *
 * What the streamed upload gives that this path cannot keep, on purpose:
 *  - the bytes reach the bucket BEFORE the dedupe, so a duplicate still
 *    costs its bandwidth (only the storage is saved: the staging copy goes);
 *  - the request body cap and the request rate wall never see the bytes: the
 *    signed size is what bounds them (the bucket refuses any other size);
 *  - a client that starts and never completes leaves its staging object
 *    behind: the bucket's lifecycle rule on `uploads/` removes it (the
 *    operator doc asks for one, expiring after a day).
 */
export class DirectUploadService {
  constructor(
    private readonly files: FileService,
    private readonly storage: StorageDriver & DirectUploadStorage,
    private readonly tokens: DirectUploadTokens,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now
  ) {}

  /** The size cap is the caller's `maxBytes` (the instance's `MAX_FILE_SIZE_MB`); over it throws `FileTooLargeError`. */
  async start(opts: {
    workspaceId: string;
    userId: string;
    originalName: string;
    contentType: string;
    sizeBytes: number;
    sha256: string;
    maxBytes: number;
  }): Promise<DirectUploadStarted> {
    if (opts.sizeBytes > opts.maxBytes) throw new FileTooLargeError(opts.maxBytes);
    const stagingKey = `${DIRECT_UPLOAD_STAGING_PREFIX}${opts.workspaceId}/${randomUUID()}`;
    const exp = this.now() + DIRECT_UPLOAD_TTL_SECONDS * 1000;
    const { url, headers } = await this.storage.presignPut(stagingKey, {
      contentType: opts.contentType,
      sizeBytes: opts.sizeBytes,
      sha256Base64: Buffer.from(opts.sha256, 'hex').toString('base64'),
      expiresInSeconds: DIRECT_UPLOAD_TTL_SECONDS
    });
    const token = this.tokens.sign({
      workspaceId: opts.workspaceId,
      userId: opts.userId,
      stagingKey,
      sha256: opts.sha256,
      sizeBytes: opts.sizeBytes,
      contentType: opts.contentType,
      originalName: opts.originalName,
      exp
    });
    return { url, method: 'PUT', headers, expiresAt: new Date(exp).toISOString(), token };
  }

  /**
   * Verify the token (signature, expiry, the same person in the same
   * workspace), then the object (size; the SHA-256 the store kept, or the
   * bytes re-read and hashed when it kept none), then record it. The staging
   * object is removed in every outcome once it was found.
   */
  async complete(opts: {
    token: string;
    workspaceId: string;
    userId: string;
  }): Promise<{ file: FileRow; deduplicated: boolean; claims: DirectUploadClaims }> {
    const verdict = this.tokens.verify(opts.token);
    if (!verdict.ok) {
      throw new DirectUploadError('invalid_token', `The upload token is not valid (${verdict.reason})`);
    }
    const { claims } = verdict;
    if (
      claims.userId !== opts.userId ||
      claims.workspaceId !== opts.workspaceId ||
      !claims.stagingKey.startsWith(`${DIRECT_UPLOAD_STAGING_PREFIX}${opts.workspaceId}/`)
    ) {
      throw new DirectUploadError(
        'invalid_token',
        'The upload token was not issued to you in this workspace'
      );
    }

    const head = await this.storage.headChecksum(claims.stagingKey);
    if (!head) {
      throw new DirectUploadError('upload_incomplete', 'Nothing was uploaded for this token');
    }
    try {
      if (head.sizeBytes !== claims.sizeBytes) {
        throw new DirectUploadError(
          'upload_incomplete',
          `The uploaded object is ${head.sizeBytes} bytes, ${claims.sizeBytes} were announced`
        );
      }
      const expected = Buffer.from(claims.sha256, 'hex').toString('base64');
      if (head.sha256Base64 !== null) {
        if (head.sha256Base64 !== expected) {
          throw new DirectUploadError(
            'upload_incomplete',
            'The uploaded bytes do not match the announced SHA-256'
          );
        }
      } else if ((await this.hashObject(claims.stagingKey, claims.sizeBytes)) !== claims.sha256) {
        // The store kept no checksum: the bytes are read back and hashed.
        throw new DirectUploadError(
          'upload_incomplete',
          'The uploaded bytes do not match the announced SHA-256'
        );
      }
      const { file, deduplicated } = await this.files.recordDirect({
        workspaceId: claims.workspaceId,
        createdBy: claims.userId,
        originalName: claims.originalName,
        contentType: claims.contentType,
        sha256: claims.sha256,
        sizeBytes: claims.sizeBytes,
        stagingKey: claims.stagingKey,
        direct: this.storage
      });
      return { file, deduplicated, claims };
    } finally {
      try {
        await this.storage.delete(claims.stagingKey);
      } catch (err) {
        // Best-effort: the lifecycle rule on `uploads/` is the net.
        this.logger.error(
          { err, key: claims.stagingKey },
          'direct upload: could not remove the staging object'
        );
      }
    }
  }

  /** The SHA-256 (hex) of an object, read whole; more bytes than `sizeBytes` is a refusal. */
  private async hashObject(key: string, sizeBytes: number): Promise<string> {
    const hash = createHash('sha256');
    let read = 0;
    const stream = await this.storage.getStream(key);
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      read += buf.length;
      if (read > sizeBytes) {
        stream.destroy();
        throw new DirectUploadError('upload_incomplete', 'The uploaded object is larger than announced');
      }
      hash.update(buf);
    }
    return hash.digest('hex');
  }
}
