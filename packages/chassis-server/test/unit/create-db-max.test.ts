import { afterEach, describe, expect, it } from 'vitest';
import { createDb, schema, type DbHandle } from '@antasphere/chassis-db';

/**
 * `createDb`'s pool size (PRDCT-6525): `max` sizes the pool, and its absence
 * keeps 2.1's ten. The pool connects lazily, so nothing here reaches a server.
 */

const URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
const made: DbHandle[] = [];

afterEach(async () => {
  for (const handle of made.splice(0)) await handle.pool.end();
});

describe('createDb max', () => {
  it('defaults to ten', () => {
    const handle = createDb(URL, schema);
    made.push(handle);
    expect(handle.pool.options.max).toBe(10);
  });

  it('takes the size it is given', () => {
    const handle = createDb(URL, schema, { max: 4 });
    made.push(handle);
    expect(handle.pool.options.max).toBe(4);
  });
});
