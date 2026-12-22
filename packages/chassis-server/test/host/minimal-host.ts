import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '@antasphere/chassis-server';
import type { ChassisTestHost } from '@antasphere/chassis-server/testing';
import { THINGS_IDENTITY } from './identity.js';
import {
  connectionDeliveriesSeen,
  connectionFieldsSeen,
  MIGRATIONS_FIXTURE,
  minimalTool,
  THINGS_ROUTE,
  THINGS_SCOPES,
  type MinimalBootOverrides,
  type MinimalBootResult
} from './minimal-tool.js';

/**
 * The chassis package's host of the suite (`test/integration`): the chassis
 * composition bound to the minimal test tool. `@chassis-test/host` resolves
 * here under this package's vitest config; the tool's app aliases the same
 * specifier to its own host, over its real composition.
 */
export type HostBootResult = MinimalBootResult;
export type HostBootOverrides = MinimalBootOverrides;

const here = dirname(fileURLToPath(import.meta.url));
const platform = createPlatform(minimalTool);

export const host: ChassisTestHost<HostBootResult, HostBootOverrides> = {
  boot: (source, overrides) => platform.boot(source, overrides),
  release: (source, overrides) => platform.release(source, overrides),
  migrationsDir: MIGRATIONS_FIXTURE,
  drLib: join(here, 'dr-lib.sh'),
  identity: THINGS_IDENTITY,
  hubClientId: 'tool-things-cloud',
  scopes: THINGS_SCOPES,
  probeRoute: THINGS_ROUTE,
  webhooks: true,
  siblings: true,
  hub: true,
  projects: true,
  connections: { seen: connectionDeliveriesSeen, fieldsSeen: connectionFieldsSeen }
};
