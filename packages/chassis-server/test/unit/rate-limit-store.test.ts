import { describe, expect, it, vi } from 'vitest';
import { createRateLimiters, rateLimitStoreOf } from '../../src/middleware/rate-limit.js';

/** A stand-in for ioredis: records the clients made and which were disconnected. */
const redis = vi.hoisted(() => ({ made: 0, disconnected: 0 }));
vi.mock('ioredis', () => ({
  Redis: class {
    constructor() {
      redis.made++;
    }
    on() {
      return this;
    }
    disconnect() {
      redis.disconnected++;
    }
  }
}));

const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;

describe('which store the rate limits count in', () => {
  it('RATE_LIMIT_STORE unset keeps 2.1: Redis when REDIS_URL is set, memory otherwise', () => {
    expect(rateLimitStoreOf({ REDIS_URL: 'redis://127.0.0.1:6379' })).toBe('redis');
    expect(rateLimitStoreOf({ REDIS_URL: undefined })).toBe('memory');
  });

  it('RATE_LIMIT_STORE wins over REDIS_URL', () => {
    expect(rateLimitStoreOf({ REDIS_URL: 'redis://127.0.0.1:6379', RATE_LIMIT_STORE: 'postgres' })).toBe(
      'postgres'
    );
    expect(rateLimitStoreOf({ REDIS_URL: 'redis://127.0.0.1:6379', RATE_LIMIT_STORE: 'memory' })).toBe(
      'memory'
    );
  });
});

describe('the Redis client is handed back to be closed (PRDCT-6532)', () => {
  it('a Redis store pushes one closer, and calling it disconnects the client', async () => {
    const opened: Array<() => unknown> = [];
    await createRateLimiters({ REDIS_URL: 'redis://127.0.0.1:6379' }, quiet, undefined, undefined, opened);
    expect(redis.made).toBe(1);
    expect(opened).toHaveLength(1);
    expect(redis.disconnected).toBe(0);
    opened[0]!();
    expect(redis.disconnected).toBe(1);
  });

  it('a memory store opens nothing and pushes nothing', async () => {
    const opened: Array<() => unknown> = [];
    await createRateLimiters({ REDIS_URL: undefined }, quiet, undefined, undefined, opened);
    expect(opened).toEqual([]);
  });
});
