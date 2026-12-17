import { createHmac } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { Logger } from '../logger.js';
import type { StorageDriver } from '../storage/driver.js';

/**
 * The append-only ERASURE TOMBSTONE (OPS-3, PRDCT-1357).
 *
 * A GDPR erasure that lives only in the database is undone by the next
 * restore from an older dump: the subject's row comes back, their password
 * works again, and the audit row saying they were erased is rolled back
 * with everything else. The tombstone lives OUTSIDE the dump — one JSON
 * line per erased user in `$DATA_DIR/erasures.jsonl` — so it survives the
 * database swap; restore.sh carries the live volume's file forward into
 * the restored tree, and boot REPLAYS it: any tombstoned user present in
 * the database is deleted again, with an audit row recording the replay.
 *
 * The line carries the user id (the replay key) and a KEYED fingerprint of
 * the lowercased email (a second correlation handle for operators, never
 * the address itself — the file is the one artifact that must outlive the
 * erasure it records). Keyed (PRDCT-1811): the file rides in the
 * UNENCRYPTED data tarball of every backup, and a plain hash of a
 * low-entropy value is a dictionary lookup away from the address — an
 * off-site backup would list who asked to be forgotten. HMAC-SHA256 under
 * the instance's auth secret (which travels only in the passphrase-
 * encrypted config archive) keeps the operator's correlation and denies it
 * to anyone holding the tarball alone. Rotating the auth secret changes
 * the fingerprints written from then on; old lines keep their old key.
 */
export const ERASURE_LOG_FILE = 'erasures.jsonl';

/** What a replay did: the ids re-erased, and the tombstones it could NOT apply. */
export interface ErasureReplay {
  replayed: string[];
  refused: Array<{ userId: string; erasedAt: string; cause: unknown }>;
}

export interface ErasureTombstone {
  userId: string;
  emailHash: string;
  at: string;
}

export function emailHash(email: string, key: string): string {
  return createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex');
}

/**
 * The three operations the boot and `AccountDeletionService` need of the
 * erasure record, whichever store keeps it (PRDCT-6525): the file in the data
 * volume (`ErasureLog`, the default) or the storage driver's bucket
 * (`StorageErasureLog`, `ERASURE_LOG_STORE=storage`).
 */
export interface ErasureRecord {
  /** Record one tombstone. Best-effort on I/O failure: loud, never blocking the erasure itself. */
  append(user: { id: string; email: string }): Promise<void>;
  /** Every tombstone kept (malformed entries skipped, loudly). */
  read(): Promise<ErasureTombstone[]>;
  /** Re-erase every tombstoned user still present; report the ones that could not be. */
  replay(
    exists: (userId: string) => Promise<boolean>,
    deleteUser: (userId: string) => Promise<void>
  ): Promise<ErasureReplay>;
}

/** One tombstone as a line of the file and as the body of an object: the same three fields. */
function tombstoneOf(user: { id: string; email: string }, fingerprintKey: string): ErasureTombstone {
  return {
    userId: user.id,
    emailHash: emailHash(user.email, fingerprintKey),
    at: new Date().toISOString()
  };
}

/** A parsed line or object, or null when it names no user. Throws on malformed JSON. */
function parseTombstone(raw: string): ErasureTombstone | null {
  const parsed = JSON.parse(raw) as Partial<ErasureTombstone>;
  if (typeof parsed.userId === 'string' && parsed.userId) {
    return {
      userId: parsed.userId,
      emailHash: String(parsed.emailHash ?? ''),
      at: String(parsed.at ?? '')
    };
  }
  return null;
}

/**
 * Replay: for every tombstoned user still (or again) present, delete them
 * through `deleteUser` (Better Auth's cascade, the same path every GDPR
 * surface uses) and count it. A tombstone whose delete FAILS is reported
 * as refused, never swallowed (PRDCT-1809): the caller decides what a
 * present-but-unerasable subject means for the boot (it refuses to serve).
 */
async function replayTombstones(
  tombstones: ErasureTombstone[],
  logger: Logger,
  exists: (userId: string) => Promise<boolean>,
  deleteUser: (userId: string) => Promise<void>
): Promise<ErasureReplay> {
  const replayed: string[] = [];
  const refused: ErasureReplay['refused'] = [];
  const seen = new Set<string>();
  for (const tomb of tombstones) {
    if (seen.has(tomb.userId)) continue;
    seen.add(tomb.userId);
    if (!(await exists(tomb.userId))) continue;
    try {
      await deleteUser(tomb.userId);
      replayed.push(tomb.userId);
      logger.warn(
        { userId: tomb.userId, erasedAt: tomb.at },
        'erasure tombstone replayed: a previously erased user was present again (restore from an older backup?) and has been re-erased'
      );
    } catch (err) {
      refused.push({ userId: tomb.userId, erasedAt: tomb.at, cause: err });
      logger.error(
        { err, userId: tomb.userId },
        'erasure tombstone: replay delete refused — the user is STILL PRESENT'
      );
    }
  }
  return { replayed, refused };
}

export class ErasureLog implements ErasureRecord {
  private readonly path: string;

  constructor(
    dataDir: string,
    private readonly logger: Logger,
    /** The fingerprint key: the resolved auth secret (never stored beside the file). */
    private readonly fingerprintKey: string
  ) {
    this.path = join(dataDir, ERASURE_LOG_FILE);
  }

  /** Append one tombstone. Best-effort on I/O failure: loud, never blocking the erasure itself. */
  async append(user: { id: string; email: string }): Promise<void> {
    const line = tombstoneOf(user, this.fingerprintKey);
    try {
      await mkdir(join(this.path, '..'), { recursive: true });
      await appendFile(this.path, JSON.stringify(line) + '\n', { mode: 0o600 });
    } catch (err) {
      this.logger.error(
        { err, path: this.path },
        'erasure tombstone: could not append — a restore may resurrect this user'
      );
    }
  }

  /** Every tombstone on disk (malformed lines skipped, loudly). Empty when the file is absent. */
  async read(): Promise<ErasureTombstone[]> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch {
      return [];
    }
    const out: ErasureTombstone[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const tomb = parseTombstone(line);
        if (tomb) out.push(tomb);
      } catch {
        this.logger.warn({ path: this.path }, 'erasure tombstone: skipping a malformed line');
      }
    }
    return out;
  }

  /** Replay: see `replayTombstones` (PRDCT-1809). */
  async replay(
    exists: (userId: string) => Promise<boolean>,
    deleteUser: (userId: string) => Promise<void>
  ): Promise<ErasureReplay> {
    return replayTombstones(await this.read(), this.logger, exists, deleteUser);
  }
}

/** Where the storage form keeps its objects: never a content-addressed blob key (`ws/<uuid>/<ab>/<sha>`). */
export const ERASURE_OBJECT_PREFIX = '_chassis/erasures/';

/**
 * The object key of one tombstone: `_chassis/erasures/<at>-<userId>.json`,
 * the time made filename-safe (`:` → `-`) and the id percent-encoded (a key
 * segment can never carry a `/` or name a parent).
 */
export function erasureObjectKey(tomb: Pick<ErasureTombstone, 'userId' | 'at'>): string {
  return `${ERASURE_OBJECT_PREFIX}${tomb.at.replaceAll(':', '-')}-${encodeURIComponent(tomb.userId)}.json`;
}

/**
 * The erasure record on object storage (`ERASURE_LOG_STORE=storage`,
 * PRDCT-6525): for an instance whose disk does not last (a function host), the
 * record lives in the storage driver's bucket, which outlives the instance and
 * is kept out of the database dump like the file is. Object storage has no
 * append, so each tombstone is ONE object (`erasureObjectKey`) carrying the
 * same JSON fields as a line of the file. `read` lists the prefix AND reads
 * the legacy `DATA_DIR/erasures.jsonl` when one exists, so an instance that
 * switches stores keeps every tombstone the file held. `append` is
 * best-effort exactly as the file form's; a listing or a read the store
 * refuses propagates (the boot stops rather than skip a replay).
 */
export class StorageErasureLog implements ErasureRecord {
  private readonly legacy: ErasureLog;

  constructor(
    private readonly storage: StorageDriver,
    dataDir: string,
    private readonly logger: Logger,
    /** The fingerprint key: the resolved auth secret (never stored beside the record). */
    private readonly fingerprintKey: string
  ) {
    if (typeof storage.list !== 'function') {
      throw new Error('ERASURE_LOG_STORE=storage needs a storage driver that can list a prefix');
    }
    this.legacy = new ErasureLog(dataDir, logger, fingerprintKey);
  }

  async append(user: { id: string; email: string }): Promise<void> {
    const tomb = tombstoneOf(user, this.fingerprintKey);
    const key = erasureObjectKey(tomb);
    const body = Buffer.from(JSON.stringify(tomb), 'utf8');
    try {
      await this.storage.put(key, Readable.from([body]), {
        contentType: 'application/json',
        sizeBytes: body.length
      });
    } catch (err) {
      this.logger.error(
        { err, key },
        'erasure tombstone: could not store — a restore may resurrect this user'
      );
    }
  }

  async read(): Promise<ErasureTombstone[]> {
    const out: ErasureTombstone[] = await this.legacy.read();
    for (const key of await this.storage.list!(ERASURE_OBJECT_PREFIX)) {
      const raw = await streamToString(await this.storage.getStream(key));
      try {
        const tomb = parseTombstone(raw);
        if (tomb) out.push(tomb);
        else this.logger.warn({ key }, 'erasure tombstone: skipping an object that names no user');
      } catch {
        this.logger.warn({ key }, 'erasure tombstone: skipping a malformed object');
      }
    }
    return out;
  }

  async replay(
    exists: (userId: string) => Promise<boolean>,
    deleteUser: (userId: string) => Promise<void>
  ): Promise<ErasureReplay> {
    return replayTombstones(await this.read(), this.logger, exists, deleteUser);
  }
}

async function streamToString(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks).toString('utf8');
}
