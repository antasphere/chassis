import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db, FileRow } from '@antasphere/chassis-db';
import {
  DIRECT_UPLOAD_COMPLETIONS_DDL,
  DIRECT_UPLOAD_COMPLETIONS_TABLE,
  RUNTIME_SCHEMA,
  RUNTIME_TABLES_LOCK_KEY
} from '../jobs/run-due.js';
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

/**
 * The record that makes a completion token good for ONE recorded upload: the
 * presigned PUT stays usable for its fifteen minutes, so without it a second
 * PUT of the same bytes and a second completion would record (and meter) the
 * upload again. `claim` answers false when the upload was already claimed;
 * `release` gives the claim back after a completion that recorded nothing.
 */
export interface DirectUploadCompletions {
  claim(stagingKey: string, expiresAtMs: number): Promise<boolean>;
  release(stagingKey: string): Promise<void>;
}

export { DIRECT_UPLOAD_COMPLETIONS_TABLE };

/**
 * Create the completions' table when absent, for an instance no release ran
 * on (the release makes it with the other runtime tables). Read first (an app
 * role that may not create passes once the release made it), then created
 * under the runtime tables' lock.
 */
export async function ensureDirectUploadCompletionsTable(db: Db): Promise<void> {
  const present = await db.execute<{ present: boolean }>(
    sql.raw(
      `SELECT to_regclass('${RUNTIME_SCHEMA}.${DIRECT_UPLOAD_COMPLETIONS_TABLE}') IS NOT NULL AS present`
    )
  );
  if (present.rows[0]?.present) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SELECT pg_advisory_xact_lock(${RUNTIME_TABLES_LOCK_KEY})`));
    await tx.execute(sql.raw(`CREATE SCHEMA IF NOT EXISTS ${RUNTIME_SCHEMA}`));
    await tx.execute(sql.raw(DIRECT_UPLOAD_COMPLETIONS_DDL));
  });
}

/**
 * The completions on Postgres. A claim also removes the claims whose token
 * has expired: such a token is refused before it is claimed, so its row
 * guards nothing any more.
 */
export function pgDirectUploadCompletions(db: Db): DirectUploadCompletions {
  const table = sql.raw(`${RUNTIME_SCHEMA}.${DIRECT_UPLOAD_COMPLETIONS_TABLE}`);
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= ensureDirectUploadCompletionsTable(db).catch((err: unknown) => {
      ready = null;
      throw err;
    }));
  return {
    async claim(stagingKey, expiresAtMs) {
      await ensure();
      await db.execute(sql`DELETE FROM ${table} WHERE expires_at < now()`);
      const res = await db.execute(
        sql`INSERT INTO ${table} (staging_key, expires_at)
            VALUES (${stagingKey}, to_timestamp(${expiresAtMs}::double precision / 1000))
            ON CONFLICT (staging_key) DO NOTHING RETURNING staging_key`
      );
      return res.rows.length === 1;
    },
    async release(stagingKey) {
      await ensure();
      await db.execute(sql`DELETE FROM ${table} WHERE staging_key = ${stagingKey}`);
    }
  };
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
    private readonly completions: DirectUploadCompletions,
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
   * workspace), claim it (one recorded upload per token), then the object
   * (size; the SHA-256 the store kept, or the bytes re-read and hashed when
   * it kept none), then record it. The staging object is removed in every
   * outcome once it was found; the claim is given back when nothing was
   * recorded, so a client may PUT again and complete.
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

    if (!(await this.completions.claim(claims.stagingKey, claims.exp))) {
      throw new DirectUploadError('invalid_token', 'This upload was already completed');
    }
    // Given back only when the failure came before the record was attempted:
    // a record that failed half-way may have written its row, and a replay
    // must not record and meter the upload a second time (fails closed: the
    // client starts a new upload).
    const attempt = { recording: false };
    try {
      return await this.verifyAndRecord(claims, attempt);
    } finally {
      if (!attempt.recording) {
        await this.completions.release(claims.stagingKey).catch((err: unknown) => {
          // The claim stays: the token cannot be completed again (fails closed).
          this.logger.error({ err, key: claims.stagingKey }, 'direct upload: could not release the claim');
        });
      }
    }
  }

  private async verifyAndRecord(
    claims: DirectUploadClaims,
    attempt: { recording: boolean }
  ): Promise<{ file: FileRow; deduplicated: boolean; claims: DirectUploadClaims }> {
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
      attempt.recording = true;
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
