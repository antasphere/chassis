import { defineConfig, mergeConfig } from 'vitest/config';
import base from '../../../vitest.config.js';

/** Runs `capture.ts` and nothing else: see its header. */
export default mergeConfig(
  base,
  defineConfig({ test: { include: ['test/fixtures/better-auth-1.6.22/capture.ts'] } })
);
