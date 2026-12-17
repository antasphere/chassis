import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { buildEnvSchema, pinSslMode } from '../../src/env.js';

/**
 * pg 8 treats sslmode prefer, require and verify-ca as verify-full, and warns
 * about it at every process start (a function host logs it as an error at
 * every cold start). The chassis writes the address as what pg already does,
 * so the check is the same and the warning is gone.
 */
/** pg's own copy of the parser, the one every connection goes through. */
const fromPg = createRequire(createRequire(import.meta.url).resolve('pg'));
const { parse } = fromPg('pg-connection-string') as {
  parse: (url: string) => { ssl?: unknown };
};
const schema = buildEnvSchema({ version: '0.0.0-test' });
const BASE = 'postgres://u:p@db.example.test:5432/app';

describe('pinSslMode', () => {
  it('writes prefer, require and verify-ca as verify-full, wherever the parameter sits', () => {
    expect(pinSslMode(`${BASE}?sslmode=require`)).toBe(`${BASE}?sslmode=verify-full`);
    expect(pinSslMode(`${BASE}?sslmode=prefer&connect_timeout=5`)).toBe(
      `${BASE}?sslmode=verify-full&connect_timeout=5`
    );
    expect(pinSslMode(`${BASE}?channel_binding=require&sslmode=verify-ca`)).toBe(
      `${BASE}?channel_binding=require&sslmode=verify-full`
    );
  });

  it('leaves every other address as written: no mode, disable, no-verify, verify-full, and libpq semantics asked for', () => {
    for (const url of [
      BASE,
      `${BASE}?sslmode=disable`,
      `${BASE}?sslmode=no-verify`,
      `${BASE}?sslmode=verify-full`,
      `${BASE}?uselibpqcompat=true&sslmode=require`,
      `${BASE}?channel_binding=require`
    ]) {
      expect(pinSslMode(url)).toBe(url);
    }
  });

  it('pg reads the pinned address with the same TLS check it gave the original, and without the warning', async () => {
    const warnings: string[] = [];
    const listener = (w: Error) => warnings.push(w.message);
    process.on('warning', listener);
    try {
      const pinned = parse(pinSslMode(`${BASE}?sslmode=require`));
      // pg-connection-string 2.x: a verified connection is `ssl: {}` (rejectUnauthorized left to its default, true).
      expect(pinned.ssl).toEqual({});
      expect(pinned.ssl).toEqual(parse(`${BASE}?sslmode=verify-full`).ssl);
      // process.emitWarning delivers on a later tick.
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('warning', listener);
    }
    expect(warnings.filter((w) => w.includes('sslmode') || w.includes('SSL modes'))).toEqual([]);
  });
});

describe('the parsed environment', () => {
  it('carries both database addresses pinned', () => {
    const env = schema.parse({
      DATABASE_URL: `${BASE}?sslmode=require`,
      DATABASE_DIRECT_URL: `${BASE}?sslmode=require`
    });
    expect(env.DATABASE_URL).toBe(`${BASE}?sslmode=verify-full`);
    expect(env.DATABASE_DIRECT_URL).toBe(`${BASE}?sslmode=verify-full`);
  });

  it('leaves DATABASE_DIRECT_URL unset when it is unset or blank', () => {
    expect(schema.parse({ DATABASE_URL: BASE }).DATABASE_DIRECT_URL).toBeUndefined();
    expect(
      schema.parse({ DATABASE_URL: BASE, DATABASE_DIRECT_URL: '  ' }).DATABASE_DIRECT_URL
    ).toBeUndefined();
  });
});
