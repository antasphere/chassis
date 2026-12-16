import { z } from 'zod';
import { isValidMediaType, plainText } from './common.js';

export const fileSchema = z.object({
  id: z.string(),
  sha256: z.string(),
  sizeBytes: z.number(),
  contentType: z.string(),
  originalName: z.string(),
  /** Null once the uploader's account was deleted (files are workspace data). */
  createdBy: z.string().nullable(),
  createdAt: z.string()
});
export type FileInfo = z.infer<typeof fileSchema>;

export const filesListSchema = z.object({
  files: z.array(fileSchema),
  nextCursor: z.string().nullable()
});

export const fileUploadedSchema = z.object({
  file: fileSchema,
  /** True when identical bytes already existed for this workspace. */
  deduplicated: z.boolean()
});

export const fileUploadQuerySchema = z.object({
  /** Original filename (the body is the raw bytes). */
  name: plainText(1, 255)
});

// ── Direct uploads (PRDCT-6525, `FILES_DIRECT_UPLOAD=true`) ──────────────────
// The client sends the bytes straight to the bucket with a presigned PUT, then
// asks the server to check and record them. Shapes: docs/functions-profile-contract.md §6.

/** The hex SHA-256 of the bytes, lowercase. */
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const directUploadInitSchema = z.object({
  /** Original filename, the same rule as the streamed upload's `name`. */
  originalName: plainText(1, 255),
  /** The bytes' media type: signed into the PUT, stored on the file, served back as its type. */
  contentType: z.string().refine(isValidMediaType, { message: 'must be a media type (type/subtype)' }),
  /** The exact size of the bytes: signed into the PUT, so the bucket refuses any other size. */
  sizeBytes: z.number().int().min(1),
  /** The lowercase hex SHA-256 of the bytes: signed into the PUT as its checksum. */
  sha256: z.string().regex(SHA256_HEX_RE, { message: 'must be 64 lowercase hex characters' })
});
export type DirectUploadInit = z.infer<typeof directUploadInitSchema>;

export const directUploadSchema = z.object({
  /** Where to send the bytes. */
  url: z.string(),
  method: z.literal('PUT'),
  /** Send EXACTLY these headers with the bytes: they are the ones the signature covers. */
  headers: z.record(z.string(), z.string()),
  /** The URL and the token stop working at this time (ISO 8601). */
  expiresAt: z.string(),
  /** Hand it back to `POST /files/direct-uploads/complete` once the bytes are sent. */
  token: z.string()
});
export type DirectUpload = z.infer<typeof directUploadSchema>;

export const directUploadCompleteSchema = z.object({
  token: z.string().min(1).max(4096)
});
export type DirectUploadComplete = z.infer<typeof directUploadCompleteSchema>;
